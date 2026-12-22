import { z } from 'zod';

/**
 * Auto Download/Upload (ADU) — contracts first.
 *
 * Faithful to the old fbuploadpro ADU surface (list / detail / Add Page /
 * reels queue / failed posts / settings), adapted to the new app:
 * - The ADU unit is NOT a parallel `pages` table. An ADU config links to
 *   one existing unified `destinations` row (a Facebook Page) and adds
 *   source + schedule + sync state on top of it. No destination data is
 *   duplicated into the ADU tables.
 * - There is NO token gate: the old `tokens_balance >= 60` rule and the
 *   global posting-pause switch do not exist in the new app and are not
 *   carried over. There is NO old App ID/Secret + debug_token handling:
 *   publishing uses BYOC credentials + the destination token, exactly
 *   like every other Facebook publish in the new app.
 * - Posting times are stored as HH:mm in the config's own timezone
 *   (the old app stored UTC and converted on read; the user-visible
 *   result is identical and the worker can compare local time directly).
 * - Discovery and download do NOT live in the web app or the worker:
 *   they are the VPS services apps/adu-scraper (yt-dlp + Puppeteer)
 *   and apps/adu-downloader (yt-dlp + aria2 + R2 buffer), exactly
 *   like the old fbuploadpro. The downloader copies each reel to the
 *   R2 buffer (media_object_key, size, content type, SHA-256) and
 *   records the public media_url the Facebook publisher fetches.
 *   No third-party download API is used anywhere in ADU.
 */

export const AduSourcePlatformSchema = z.enum([
  'instagram',
  'youtube',
  'tiktok',
  'facebook',
]);
export type AduSourcePlatform = z.infer<typeof AduSourcePlatformSchema>;

export const ADU_SOURCE_PLATFORMS: AduSourcePlatform[] = [
  'instagram',
  'youtube',
  'tiktok',
  'facebook',
];

export const AduConfigStatusSchema = z.enum([
  'active',
  'paused',
  'completed',
  'fb_verification_required',
  'invalid_token',
  'fb_rate_limited',
  'page_not_accessible',
  'invalid_username',
  'creator_suspended',
  '2fa_required_on_BM',
  'check_developer_app',
  // Spec 356: page temporarily restricted (368/1404112).
  // `account_suspended` is legacy-only; no producer writes it.
  'page_restricted',
  'account_suspended',
  'missing_page_access',
  'missing_permission',
]);
export type AduConfigStatus = z.infer<typeof AduConfigStatusSchema>;

export const AduSyncStatusSchema = z.enum([
  'pending',
  'browser_pending',
  'processing',
  'synced',
  'error',
  'quota_parked',
]);
export type AduSyncStatus = z.infer<typeof AduSyncStatusSchema>;

export const AduReelStatusSchema = z.enum([
  'pending',
  'processing',
  'downloaded',
  'download_failed',
  'posted',
  'skipped',
  'failed',
]);
export type AduReelStatus = z.infer<typeof AduReelStatusSchema>;

export const AduJobStatusSchema = z.enum([
  'pending_publish',
  'publishing',
  'published',
  'failed_to_publish',
  'publish_error',
  'integrity_error',
]);
export type AduJobStatus = z.infer<typeof AduJobStatusSchema>;

/** Old status-filter list, in old order, for the hub filter. */
export const ADU_STATUS_FILTER_OPTIONS = [
  'All Statuses',
  'Active',
  'Paused',
  'Verification Req.',
  'Rate Limited',
  'Page Not Accessible',
  'Invalid Token',
  'Invalid Username',
  'Creator Suspended',
  'Completed',
  '2FA Req. on BM',
  'Check Dev App',
  'Page Restricted',
  'Missing Page Access',
  'Missing Permission',
] as const;

/** Display badge for a page status, once sync is done. */
export const ADU_PAGE_STATUS_LABELS: Record<AduConfigStatus, string> = {
  active: 'Active posting',
  paused: 'Paused',
  completed: 'All reels posted',
  fb_verification_required: 'Verification required',
  invalid_token: 'Invalid token',
  fb_rate_limited: 'Rate limited',
  page_not_accessible: 'Page not accessible',
  invalid_username: 'Source disabled',
  creator_suspended: 'Creator suspended',
  '2fa_required_on_BM': 'BM 2FA required',
  check_developer_app: 'Check developer app',
  page_restricted: 'Page restricted',
  // Legacy rows render with the corrected label (spec 356).
  account_suspended: 'Page restricted',
  missing_page_access: 'Missing page access',
  missing_permission: 'Missing permission',
};

export const ADU_SYNC_STATUS_LABELS: Record<AduSyncStatus, string> = {
  pending: 'Scrape pending',
  browser_pending: 'Scrape pending',
  processing: 'Scraping reels',
  synced: 'Synced',
  error: 'Source not found',
  quota_parked: 'Waiting for YouTube limit reset',
};

/**
 * The config statuses that are themselves error states — the same 11
 * the hub RPCs count as the 'Error' group. Anything outside this set
 * ('active', 'paused', 'completed') is a healthy-or-neutral state.
 */
export const ADU_ERROR_CONFIG_STATUSES: AduConfigStatus[] = [
  'fb_verification_required',
  'fb_rate_limited',
  'page_not_accessible',
  'invalid_token',
  'invalid_username',
  'creator_suspended',
  '2fa_required_on_BM',
  'check_developer_app',
  'page_restricted',
  'account_suspended',
  'missing_page_access',
  'missing_permission',
];

/**
 * Hub/detail badge (spec 201, owner rule 2026-11-17): the setup
 * (source) status shows ONLY when the source failed to scrape
 * (`sync_status === 'error'`); otherwise the card shows the page
 * (destination) status directly. This replaces the old app's
 * precedence — a sync state overriding the page status until the
 * source synced. A page in error must never read as `Active posting`
 * because its config is still active (verified live 2026-11-17:
 * beekainternational destinations in `error` since the 9 Nov
 * identity checkpoint, configs still `active` after reactivation).
 *
 * The destination is the `destinations` row the config points at:
 * `status` is its coarse status (`active` / `error` /
 * `rate_limited` / `disconnected`), `fbStatus` is its
 * `metadata.fb_status` detail marker (spec 155; spec 204 added the
 * write for publish failures, spec 294 for expiry flips). An active
 * destination falls through to the config status, which carries the
 * states the destination cannot express (`paused`, `completed`).
 * Unknown or missing destination data never reads as healthy.
 *
 * Spec 294 fallback (owner rule 2026-12-08: never bare "Error",
 * always the specific reason): a destination in error with no
 * marker falls back to the config-status label — but ONLY when the
 * config is itself in an error state. A healthy config label
 * ('Active posting', 'Paused', 'All reels posted') on a broken page
 * would read as healthy, the spec-201 regression, so an active /
 * paused / completed config with no marker keeps generic 'Error'.
 * That state is unreachable after the spec-294 backfill + writer
 * fixes (every error flip stamps a marker; the backfill marked the
 * unrecoverable remainder active) — the fallback is belt-and-braces,
 * and the data invariant, not the fallback, is what guarantees the
 * card always shows a reason.
 */
export function aduDisplayStatus(
  status: AduConfigStatus,
  syncStatus: AduSyncStatus,
  destination?: { status: string; fbStatus?: string | null } | null,
): string {
  if (syncStatus === 'error') return 'Source not found';
  if (!destination || destination.status === 'active') {
    return ADU_PAGE_STATUS_LABELS[status];
  }
  if (destination.status === 'rate_limited') {
    // Spec 356/360: page-restricted and deactivated-page destinations
    // ride the coarse rate_limited status; the marker distinguishes
    // the label.
    if (destination.fbStatus === 'page_restricted') {
      return ADU_PAGE_STATUS_LABELS.page_restricted;
    }
    if (destination.fbStatus === 'page_not_accessible') {
      return ADU_PAGE_STATUS_LABELS.page_not_accessible;
    }
    return ADU_PAGE_STATUS_LABELS.fb_rate_limited;
  }
  if (destination.status === 'disconnected') return 'Disconnected';
  if (destination.status === 'error') {
    const pageStatus = destinationFbStatusToAduStatus(destination.fbStatus);
    if (pageStatus) return ADU_PAGE_STATUS_LABELS[pageStatus];
    return ADU_ERROR_CONFIG_STATUSES.includes(status)
      ? ADU_PAGE_STATUS_LABELS[status]
      : 'Error';
  }
  return 'Error';
}

/**
 * A destination `metadata.fb_status` marker (spec 155 spellings) to
 * the ADU config status whose label it displays as. `checkpoint`
 * is the stored spelling of the ADU `fb_verification_required`.
 * Unknown markers (including `paused`, which only ever rides a
 * `disconnected` row) map to null: the caller reads generic `Error`
 * rather than asserting a cause the record does not state.
 * Also used by the ADU detail page (spec 204) to derive the alert
 * key from the destination's reason.
 */
export function destinationFbStatusToAduStatus(
  fbStatus: string | null | undefined,
): AduConfigStatus | null {
  switch (fbStatus) {
    case 'checkpoint':
      return 'fb_verification_required';
    case 'invalid_token':
    case 'page_not_accessible':
    case 'missing_page_access':
    case 'missing_permission':
    case 'check_developer_app':
    case 'page_restricted':
    case 'account_suspended':
    case '2fa_required_on_BM':
      return fbStatus;
    default:
      return null;
  }
}

/** Plain-language alert per status, in the old wording. No alert when active. */
export function aduStatusAlert(
  status: AduConfigStatus,
  syncStatus: AduSyncStatus
): string | null {
  if (syncStatus === 'error')
    return 'The source could not be found. Check the source username in Settings, then try again.';
  if (syncStatus === 'quota_parked')
    return "YouTube's daily limit is reached. Discovery will resume automatically.";
  if (status === 'active') return null;
  switch (status) {
    case 'paused':
      return 'Posting is paused. Turn automation on to resume.';
    case 'fb_verification_required':
      return 'Facebook verification is required. Complete verification in the Meta app — do not reconnect the account.';
    case 'fb_rate_limited':
      return 'Automation is paused for about 3 days because of a Facebook rate limit. It resumes automatically.';
    case 'invalid_token':
      return 'The Facebook token is invalid. Reconnect the account in Facebook Accounts.';
    case 'page_not_accessible':
      return 'This page is not accessible. Check the page permissions and reconnect if needed.';
    case 'invalid_username':
      return 'The source is disabled. Change the source in Settings to continue.';
    case 'creator_suspended':
      return 'This source is unavailable after more than 50 failed downloads. Turn automation on to check whether the creator is available again.';
    case 'completed':
      return 'All reels have been posted. Update the source in Settings to continue.';
    case '2fa_required_on_BM':
      return 'Two-factor authentication is required on the Business Manager. Complete it, then reactivate.';
    case 'check_developer_app':
      return 'Check the developer app settings for this page, then reactivate.';
    // Legacy account_suspended rows carry the same meaning (spec 356).
    case 'page_restricted':
    case 'account_suspended':
      return "Facebook has temporarily limited this page's access for security reasons. Automation resumes on its own once the restriction lifts, usually within a few days.";
    case 'missing_page_access':
      return 'Your account no longer has a role on this page, so posting is paused. Ask an admin to restore your role in Business Manager, then turn automation back on.';
    case 'missing_permission':
      return 'A permission this page needs is missing, so posting is paused. Ask an admin to grant the permission, then turn automation back on.';
    default:
      return null;
  }
}

/**
 * Instagram Auto Download/Upload alert, same status enum, Instagram wording.
 * The Facebook alerts above are NOT reused: they name Facebook, Business
 * Manager and Facebook Accounts, none of which apply to an Instagram
 * destination. Facebook-only statuses map to the closest Instagram action
 * instead of leaking Facebook copy into the Instagram section.
 */
export function instagramAduStatusAlert(
  status: AduConfigStatus,
  syncStatus: AduSyncStatus
): string | null {
  if (syncStatus === 'error')
    return 'The source could not be found. Check the source username in Settings, then try again.';
  if (status === 'active') return null;
  switch (status) {
    case 'paused':
      return 'Posting is paused. Turn automation on to resume.';
    case 'fb_verification_required':
      return 'Instagram verification is required. Complete verification in the Instagram app — do not reconnect the account.';
    case 'fb_rate_limited':
      return 'Automation is paused for about 3 days because of an Instagram rate limit. It resumes automatically.';
    case 'invalid_token':
      return 'The Instagram connection is invalid. Reconnect the account in Instagram Accounts.';
    case 'page_not_accessible':
      return 'This Instagram account is not accessible. Check the account permissions and reconnect if needed.';
    case 'invalid_username':
      return 'The source is disabled. Change the source in Settings to continue.';
    case 'creator_suspended':
      return 'This source is unavailable after more than 50 failed downloads. Turn automation on to check whether the creator is available again.';
    case 'completed':
      return 'All reels have been posted. Update the source in Settings to continue.';
    case '2fa_required_on_BM':
      return 'Two-factor authentication is required on the account. Complete it, then turn automation back on.';
    case 'check_developer_app':
      return 'Access is blocked for this account. Fix the problem in your developer app, then turn automation back on.';
    case 'account_suspended':
      return 'The Instagram account is suspended. Once Instagram clears the restriction, turn automation back on.';
    case 'missing_page_access':
      return 'Your account no longer has access to this Instagram account, so posting is paused. Ask an admin to restore your access, then turn automation back on.';
    case 'missing_permission':
      return 'A permission this Instagram account needs is missing, so posting is paused. Ask an admin to grant the permission, then turn automation back on.';
    default:
      return null;
  }
}

/**
 * Threads Auto Download/Upload alert, same status enum, Threads wording.
 * The Facebook alerts above are NOT reused: they name Facebook, Business
 * Manager 2FA and Facebook Accounts, none of which apply to a Threads
 * destination. Facebook-only statuses map to the closest Threads action
 * instead of leaking Facebook copy into the Threads section.
 */
export function threadsAduStatusAlert(
  status: AduConfigStatus,
  syncStatus: AduSyncStatus
): string | null {
  if (syncStatus === 'error')
    return 'The source could not be found. Check the source username in Settings, then try again.';
  if (status === 'active') return null;
  switch (status) {
    case 'paused':
      return 'Posting is paused. Turn automation on to resume.';
    case 'fb_verification_required':
      return 'Threads verification is required. Complete verification in the Threads app — do not reconnect the account.';
    case 'fb_rate_limited':
      return 'Automation is paused because of a Threads rate limit. It resumes automatically.';
    case 'invalid_token':
      return 'The Threads connection is invalid. Reconnect the account in Threads Accounts.';
    case 'page_not_accessible':
      return 'This Threads account is not accessible. Check the account permissions and reconnect if needed.';
    case 'invalid_username':
      return 'The source is disabled. Change the source in Settings to continue.';
    case 'creator_suspended':
      return 'This source is unavailable after more than 50 failed downloads. Turn automation on to check whether the creator is available again.';
    case 'completed':
      return 'All videos have been posted. Update the source in Settings to continue.';
    case '2fa_required_on_BM':
      return 'Two-factor authentication is required on the account. Complete it, then reactivate.';
    case 'check_developer_app':
      return 'Check the developer app settings for this account, then reactivate.';
    case 'account_suspended':
      return 'The Threads account is suspended. Resolve it in Threads, then reactivate.';
    case 'missing_page_access':
      return 'Your account no longer has access to this Threads account, so posting is paused. Ask an admin to restore your access, then turn automation back on.';
    case 'missing_permission':
      return 'A permission this Threads account needs is missing, so posting is paused. Ask an admin to grant the permission, then turn automation back on.';
    default:
      return null;
  }
}

export function aduSourceLink(
  platform: AduSourcePlatform,
  username: string
): string {
  switch (platform) {
    case 'instagram':
      return `https://www.instagram.com/${username}`;
    case 'youtube':
      return `https://www.youtube.com/@${username}`;
    case 'tiktok':
      return `https://www.tiktok.com/@${username}`;
    case 'facebook':
      return `https://www.facebook.com/${username}`;
  }
}

export function aduSourceIdentity(
  platform: AduSourcePlatform,
  username: string
): string {
  return platform === 'facebook' ? username : `@${username}`;
}

/**
 * Old source-identity sanitisation: strip a leading @ / whitespace, and
 * resolve a full URL to its first path segment. Facebook wins on the
 * `?id=` parameter; people/pages/groups/profile and c/channel/user
 * prefixes are stripped.
 */
export function sanitizeSourceIdentity(
  platform: AduSourcePlatform,
  raw: string
): string {
  let value = raw.trim().replace(/^@+/, '');
  if (!value) return '';
  try {
    if (/^https?:\/\//i.test(value)) {
      const url = new URL(value);
      if (platform === 'facebook') {
        const id = url.searchParams.get('id');
        if (id) return id;
      }
      const segments = url.pathname.split('/').filter(Boolean);
      // A prefix segment (channel/, c/, people/, …) is not the identity:
      // the identity is the segment after it.
      const prefixes = ['people', 'pages', 'groups', 'profile', 'c', 'channel', 'user'];
      value =
        segments[0] && prefixes.includes(segments[0].toLowerCase())
          ? (segments[1] ?? '')
          : (segments[0] ?? '');
    }
  } catch {
    // Not a URL — keep the trimmed value below.
  }
  value = value.replace(/^@+/, '');
  for (const prefix of ['people/', 'pages/', 'groups/', 'profile/', 'c/', 'channel/', 'user/']) {
    if (value.toLowerCase().startsWith(prefix)) {
      value = value.slice(prefix.length);
      break;
    }
  }
  return value.replace(/^@+/, '').trim();
}

const PLATFORM_ALIASES: Record<string, AduSourcePlatform> = {
  ig: 'instagram',
  insta: 'instagram',
  instagram: 'instagram',
  yt: 'youtube',
  youtube: 'youtube',
  tt: 'tiktok',
  tiktok: 'tiktok',
  fb: 'facebook',
  facebook: 'facebook',
};

export function resolveAduPlatformAlias(raw: string): AduSourcePlatform | null {
  return PLATFORM_ALIASES[raw.trim().toLowerCase()] ?? null;
}

export interface AduParsedSource {
  platform: AduSourcePlatform;
  username: string;
}

export interface AduBulkPasteResult {
  sources: AduParsedSource[];
  errors: string[];
  warnings: string[];
}

/**
 * Bulk paste, old rules: one source per line, `platform|username`
 * (also `,` or `:` separators; a plain username uses the default
 * platform). Blank and `#`-comment lines are skipped. Over 1,000 lines
 * rejects the whole paste. Invalid platform / empty username is a
 * per-line error; duplicate lines are a warning and are ignored.
 * Assignment to pages (random, empty slots only) is the caller's job.
 */
export function parseAduBulkPaste(
  text: string,
  defaultPlatform: AduSourcePlatform
): AduBulkPasteResult {
  const lines = text.split(/\r?\n/);
  const nonEmpty = lines.filter((line) => {
    const trimmed = line.trim();
    return trimmed !== '' && !trimmed.startsWith('#');
  });
  if (nonEmpty.length > 1000) {
    return {
      sources: [],
      errors: ['Paste is limited to 1,000 lines. The whole paste was rejected.'],
      warnings: [],
    };
  }
  const sources: AduParsedSource[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const line of nonEmpty) {
    const trimmed = line.trim();
    const separator = trimmed.includes('|')
      ? '|'
      : trimmed.includes(',')
        ? ','
        : trimmed.includes(':')
          ? ':'
          : null;
    let platform = defaultPlatform;
    let usernameRaw = trimmed;
    if (separator) {
      const [platformRaw, ...rest] = trimmed.split(separator);
      const resolved = resolveAduPlatformAlias(platformRaw ?? '');
      if (!resolved) {
        errors.push(`Invalid platform in line: ${trimmed}`);
        continue;
      }
      platform = resolved;
      usernameRaw = rest.join(separator);
    }
    const username = sanitizeSourceIdentity(platform, usernameRaw);
    if (!username) {
      errors.push(`Empty username in line: ${trimmed}`);
      continue;
    }
    const key = `${platform}|${username.toLowerCase()}`;
    if (seen.has(key)) {
      warnings.push(`Duplicate source ignored: ${platform}|${username}`);
      continue;
    }
    seen.add(key);
    sources.push({ platform, username });
  }
  return { sources, errors, warnings };
}

export interface AduCsvRow {
  pageName: string;
  platform: AduSourcePlatform;
  username: string;
}

export interface AduCsvResult {
  rows: AduCsvRow[];
  warnings: string[];
}

/** CSV, old rules: max 1,000 rows, headers page_name/source_platform/source_username. */
export function parseAduCsv(text: string): AduCsvResult {
  const rawLines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (rawLines.length === 0) return { rows: [], warnings: ['The CSV file is empty.'] };
  const delimiter = rawLines[0]?.includes(';')
    ? ';'
    : rawLines[0]?.includes('\t')
      ? '\t'
      : ',';
  const header = (rawLines[0] ?? '').split(delimiter).map((h) =>
    h.trim().toLowerCase().replace(/^"|"$/g, '')
  );
  const pageIdx = header.findIndex((h) => h === 'page_name' || h === 'page');
  const platformIdx = header.findIndex((h) => h === 'source_platform' || h === 'platform');
  const sourceIdx = header.findIndex((h) => h === 'source_username' || h === 'source');
  if (pageIdx < 0 || platformIdx < 0 || sourceIdx < 0) {
    return {
      rows: [],
      warnings: ['CSV must have page_name, source_platform and source_username headers.'],
    };
  }
  const dataLines = rawLines.slice(1);
  const warnings: string[] = [];
  if (dataLines.length > 1000) {
    warnings.push('CSV is limited to 1,000 rows. Only the first 1,000 rows were read.');
  }
  const rows: AduCsvRow[] = [];
  const seenPages = new Set<string>();
  for (const line of dataLines.slice(0, 1000)) {
    const cells = line.split(delimiter).map((c) => c.trim().replace(/^"|"$/g, ''));
    const pageName = (cells[pageIdx] ?? '').trim().replace(/\s+/g, ' ');
    const platform = resolveAduPlatformAlias(cells[platformIdx] ?? '');
    const username = platform
      ? sanitizeSourceIdentity(platform, cells[sourceIdx] ?? '')
      : '';
    if (!pageName || !platform || !username) {
      warnings.push(`Row skipped (invalid platform or empty source): ${line}`);
      continue;
    }
    const key = pageName.toLowerCase();
    if (seenPages.has(key)) {
      warnings.push(`Duplicate page ignored after the first row: ${pageName}`);
      continue;
    }
    seenPages.add(key);
    rows.push({ pageName, platform, username });
  }
  return { rows, warnings };
}

/** True when the value is a real IANA timezone name. Intl is the single
 * source of truth here — display names like 'new york' or 'india' throw
 * RangeError in every runtime that implements ECMA-402. */
export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * A real IANA timezone name. Ten ADU configs once stored display names
 * ('new york', 'india', …); localTimeInTimezone then silently returned
 * '00:00' for them, so worker intake never minted a job and the configs
 * sat active + synced for days, invisible. The write path rejects
 * non-IANA names now; intake logs loudly for any pre-existing bad row.
 */
export const AduTimezoneSchema = z
  .string()
  .min(1)
  .max(100)
  .refine(isValidTimezone, {
    message: 'Timezone must be a valid IANA timezone name (e.g. Asia/Karachi).',
  });

/** HH:mm in 24-hour form. */
export const AduTimeOfDaySchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Time must be HH:mm');

export const AduCreateConfigSchema = z
  .object({
    destinationId: z.string().uuid(),
    sourcePlatform: AduSourcePlatformSchema,
    sourceUsername: z.string().min(1).max(255),
    timezone: AduTimezoneSchema.default('Asia/Karachi'),
    postsPerDay: z.number().int().min(1).max(12),
    scheduleType: z.enum(['dailyrandom', 'fixed']).default('dailyrandom'),
    postingTimes: z.array(AduTimeOfDaySchema).optional(),
    displayName: z.string().min(1).max(255).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.scheduleType === 'fixed') {
      if (
        !value.postingTimes ||
        value.postingTimes.length !== value.postsPerDay
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Fixed posting requires ${value.postsPerDay} posting times.`,
          path: ['postingTimes'],
        });
      }
    }
  });
export type AduCreateConfig = z.infer<typeof AduCreateConfigSchema>;

export const AduUpdateConfigSchema = z.object({
  status: AduConfigStatusSchema.optional(),
  timezone: AduTimezoneSchema.optional(),
  postsPerDay: z.number().int().min(0).max(12).optional(),
  scheduleType: z.enum(['dailyrandom', 'fixed']).optional(),
  postingTimes: z.array(AduTimeOfDaySchema).optional(),
  sourcePlatform: AduSourcePlatformSchema.optional(),
  sourceUsername: z.string().min(1).max(255).optional(),
  displayName: z.string().min(1).max(255).optional(),
});
export type AduUpdateConfig = z.infer<typeof AduUpdateConfigSchema>;

/**
 * Bulk / multi-account create: one schedule per config when the
 * caller sets it ("Set separately", old bulkTimingScope ===
 * 'separate'); a per-item schedule takes precedence over the shared
 * fields, exactly like the old bulk validation. Kept in contracts so
 * the route and the tests share one definition of precedence and of
 * the fixed-times error wording.
 */
export const AduBulkItemScheduleSchema = z.object({
  timezone: AduTimezoneSchema,
  postsPerDay: z.number().int().min(1).max(12),
  postingTimes: z.array(z.string()).optional(),
});
export type AduBulkItemSchedule = z.infer<typeof AduBulkItemScheduleSchema>;

export const AduBulkItemSchema = z.object({
  destinationId: z.string().uuid(),
  sourcePlatform: AduSourcePlatformSchema,
  sourceUsername: z.string().min(1).max(255),
  schedule: AduBulkItemScheduleSchema.optional(),
});
export type AduBulkItem = z.infer<typeof AduBulkItemSchema>;

export const AduBulkCreateSchema = z.object({
  items: z.array(AduBulkItemSchema).min(1).max(1000),
  timezone: AduTimezoneSchema.default('Asia/Karachi'),
  postsPerDay: z.number().int().min(1).max(12),
  scheduleType: z.enum(['dailyrandom', 'fixed']).default('dailyrandom'),
  postingTimes: z.array(z.string()).optional(),
});
export type AduBulkCreate = z.infer<typeof AduBulkCreateSchema>;

/**
 * Instagram/Threads ADU create (spec 174 2A): the import sources the
 * CONNECTED ACCOUNT, never a destinations row — connect creates no
 * rows anymore, so the Add dialog posts the account id and the route
 * creates the adu copy from the account. Facebook keeps the
 * destination-based schemas above (its Add dialog picks real pages
 * live from Graph, so it still posts a destination id).
 */
export const AduAccountCreateConfigSchema = z
  .object({
    accountId: z.string().uuid(),
    sourcePlatform: AduSourcePlatformSchema,
    sourceUsername: z.string().min(1).max(255),
    timezone: AduTimezoneSchema.default('Asia/Karachi'),
    postsPerDay: z.number().int().min(1).max(12),
    scheduleType: z.enum(['dailyrandom', 'fixed']).default('dailyrandom'),
    postingTimes: z.array(AduTimeOfDaySchema).optional(),
    displayName: z.string().min(1).max(255).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.scheduleType === 'fixed') {
      if (
        !value.postingTimes ||
        value.postingTimes.length !== value.postsPerDay
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Fixed posting requires ${value.postsPerDay} posting times.`,
          path: ['postingTimes'],
        });
      }
    }
  });
export type AduAccountCreateConfig = z.infer<typeof AduAccountCreateConfigSchema>;

export const AduAccountBulkItemSchema = z.object({
  accountId: z.string().uuid(),
  sourcePlatform: AduSourcePlatformSchema,
  sourceUsername: z.string().min(1).max(255),
  schedule: AduBulkItemScheduleSchema.optional(),
});
export type AduAccountBulkItem = z.infer<typeof AduAccountBulkItemSchema>;

export const AduAccountBulkCreateSchema = z.object({
  items: z.array(AduAccountBulkItemSchema).min(1).max(1000),
  timezone: AduTimezoneSchema.default('Asia/Karachi'),
  postsPerDay: z.number().int().min(1).max(12),
  scheduleType: z.enum(['dailyrandom', 'fixed']).default('dailyrandom'),
  postingTimes: z.array(z.string()).optional(),
});
export type AduAccountBulkCreate = z.infer<typeof AduAccountBulkCreateSchema>;

export function resolveAduBulkItemSchedule(
  item: AduBulkItem | AduAccountBulkItem,
  shared: { timezone: string; postsPerDay: number; postingTimes?: string[] | undefined },
): { timezone: string; postsPerDay: number; postingTimes: string[] | undefined } {
  return {
    timezone: item.schedule?.timezone ?? shared.timezone,
    postsPerDay: item.schedule?.postsPerDay ?? shared.postsPerDay,
    postingTimes: item.schedule?.postingTimes ?? shared.postingTimes,
  };
}

/** Fixed-times validation for a bulk create, in route order: the
 * shared schedule first, then each per-item schedule. Returns the
 * old error wording, or null when the request is valid. */
export function validateAduBulkFixedTimes(data: AduBulkCreate | AduAccountBulkCreate): string | null {
  if (data.scheduleType !== 'fixed') return null;
  if (!data.postingTimes || data.postingTimes.length !== data.postsPerDay) {
    return `Fixed posting requires ${data.postsPerDay} posting times.`;
  }
  for (const item of data.items) {
    if (!item.schedule) continue;
    if (
      !item.schedule.postingTimes ||
      item.schedule.postingTimes.length !== item.schedule.postsPerDay ||
      item.schedule.postingTimes.some((t) => !String(t ?? '').trim())
    ) {
      return `Fixed posting requires ${item.schedule.postsPerDay} posting times.`;
    }
  }
  return null;
}

/**
 * Daily-random times: balanced across the day. The old note promises a
 * minimum 5-hour gap; that is only possible for up to 4 posts a day,
 * so above 4 the gap is the largest even spread the day allows.
 * Times are sorted, unique, and returned as HH:mm.
 */
export function generateDailyRandomTimes(postsPerDay: number): string[] {
  if (postsPerDay <= 0) return [];
  const gapHours = postsPerDay <= 4 ? 5 : 24 / postsPerDay;
  const startHour = Math.floor(Math.random() * 4);
  const times: string[] = [];
  for (let i = 0; i < postsPerDay; i++) {
    const totalMinutes = Math.round(
      (startHour + i * gapHours) * 60 + Math.random() * 30
    );
    const minutes = ((totalMinutes % 1440) + 1440) % 1440;
    const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
    const mm = String(minutes % 60).padStart(2, '0');
    times.push(`${hh}:${mm}`);
  }
  // localeCompare sort (Sonar S2871): every time here is a zero-padded
  // HH:mm string, so the first differing character between any two
  // distinct times is always a digit, and digit order is the same in
  // every locale — the comparison is deterministic, not locale art.
  return [...new Set(times)].sort((a, b) => a.localeCompare(b));
}

/** Local HH:mm for a timezone, used by schedule intake. */
export function localTimeInTimezone(date: Date, timezone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: timezone,
    }).formatToParts(date);
    const hour = parts.find((p) => p.type === 'hour')?.value ?? '00';
    const minute = parts.find((p) => p.type === 'minute')?.value ?? '00';
    // Intl can report 24 for midnight in some runtimes.
    return `${hour === '24' ? '00' : hour}:${minute}`;
  } catch {
    return '00:00';
  }
}

export const AduConfigRowSchema = z
  .object({
    id: z.string().uuid(),
    workspace_id: z.string().uuid(),
    destination_id: z.string().uuid(),
    source_platform: AduSourcePlatformSchema,
    source_username: z.string(),
    timezone: z.string(),
    posts_per_day: z.number().int(),
    schedule_type: z.enum(['dailyrandom', 'fixed']),
    posting_times: z.array(z.string()),
    status: AduConfigStatusSchema,
    sync_status: AduSyncStatusSchema,
    // Spec 162: the old names lied — followers_count was the STARTING
    // total and followers_gained the CURRENT total. Renamed to say so;
    // followers_updated_at is the last successful follower check
    // (daily worker or ADU creation), never a failed one.
    // Spec 347: null = unknown (Facebook gave no count), never 0 —
    // a real 0 stays 0, and the first real reading becomes the
    // baseline so gained is honest.
    starting_followers: z.number().int().nonnegative().nullable(),
    current_followers: z.number().int().nonnegative().nullable(),
    followers_updated_at: z.string().nullable(),
    display_name: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .passthrough();
export type AduConfigRow = z.infer<typeof AduConfigRowSchema>;

/**
 * One row of `adu_config_counts` (ADU optimization F1): the six grouped
 * counts for one config. Validated at the RPC boundary in
 * `loadAduConfigCounts` before any consumer reads a number — a shape
 * change must fail loud, never render as wrong counts.
 */
export const AduConfigCountsSchema = z.object({
  // Non-empty string, not .uuid(): the column type already guarantees
  // a uuid in production, and the fakes in the view/route tests use
  // short ids — the schema's job here is catching a missing or
  // wrong-typed field, not re-proving the column type.
  config_id: z.string().min(1),
  in_pipeline: z.number().int().nonnegative(),
  published: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  failed_in_pipeline: z.number().int().nonnegative(),
  published_today: z.number().int().nonnegative(),
  failed_today: z.number().int().nonnegative(),
});
export type AduConfigCounts = z.infer<typeof AduConfigCountsSchema>;

/**
 * One row of the unified `adu_hub_list` (ADU optimization F21): the
 * Facebook superset shape — every platform's hub list returns it,
 * Threads callers ignore the extra followers_updated_at column.
 * Validated at the RPC boundary in the three hub list routes before
 * any consumer reads a row — a shape change must fail loud, never
 * render as a wrong hub. Ids are non-empty strings, not .uuid(),
 * for the same reason as AduConfigCountsSchema (the fakes use short
 * ids); total_count is the window count over the filtered set.
 */
export const AduHubListRowSchema = z
  .object({
    id: z.string().min(1),
    workspace_id: z.string().min(1),
    destination_id: z.string().min(1),
    source_platform: AduSourcePlatformSchema,
    source_username: z.string(),
    timezone: z.string(),
    posts_per_day: z.number().int(),
    schedule_type: z.enum(['dailyrandom', 'fixed']),
    posting_times: z.array(z.string()),
    status: AduConfigStatusSchema,
    sync_status: AduSyncStatusSchema,
    // Spec 347: null = unknown, never 0 (see AduConfigRowSchema).
    starting_followers: z.number().int().nonnegative().nullable(),
    current_followers: z.number().int().nonnegative().nullable(),
    followers_updated_at: z.string().nullable(),
    display_name: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
    total_count: z.number().int().nonnegative(),
  })
  .passthrough();
export type AduHubListRow = z.infer<typeof AduHubListRowSchema>;

/**
 * The one row of the unified `adu_hub_stats` (F21): total_count is
 * the filtered config count, total_followers_sum the sum of
 * current_followers, net_gained_sum the sum of net growth floored
 * at 0 per config. Spec 283 adds active_pages (configs with status
 * 'active' inside the same filtered set) and error_pages (configs
 * in an error state — one of the 11 error statuses, or sync_status
 * 'error' — inside the search set IGNORING the status filter, so
 * the Error tab count stays meaningful while a status is selected).
 * Validated at the RPC boundary alongside the list rows; a malformed
 * stats row reads as a stats failure (logged and zeroed on the
 * default path, loud on stats=only), never as wrong numbers.
 */
export const AduHubStatsRowSchema = z.object({
  total_count: z.number().int().nonnegative(),
  total_followers_sum: z.number().int().nonnegative(),
  net_gained_sum: z.number().int().nonnegative(),
  active_pages: z.number().int().nonnegative(),
  error_pages: z.number().int().nonnegative(),
});
export type AduHubStatsRow = z.infer<typeof AduHubStatsRowSchema>;

export const AduReelRowSchema = z
  .object({
    id: z.string().uuid(),
    config_id: z.string().uuid(),
    source_reel_id: z.string(),
    caption: z.string().nullable(),
    media_url: z.string().nullable(),
    media_object_key: z.string().nullable(),
    media_size_bytes: z.number().int().nullable().optional(),
    media_content_type: z.string().nullable().optional(),
    media_sha256: z.string().nullable(),
    status: AduReelStatusSchema,
    download_retries: z.number().int(),
    downloaded_at: z.string().nullable(),
    created_at: z.string(),
  })
  .passthrough();
export type AduReelRow = z.infer<typeof AduReelRowSchema>;

export const AduJobRowSchema = z
  .object({
    id: z.string().uuid(),
    config_id: z.string().uuid(),
    reel_id: z.string().uuid(),
    schedule_slot_at: z.string().nullable(),
    status: AduJobStatusSchema,
    publish_retries: z.number().int(),
    graph_post_id: z.string().nullable(),
    last_error_code: z.string().nullable(),
    last_error_message: z.string().nullable(),
    published_at: z.string().nullable(),
    created_at: z.string(),
  })
  .passthrough();
export type AduJobRow = z.infer<typeof AduJobRowSchema>;

/** Pipeline constants, old values. */
export const ADU_BUFFER_DAYS = 1;
export const ADU_MAX_DOWNLOAD_RETRIES = 3;
export const ADU_MAX_PUBLISH_RETRIES = 5;
export const ADU_SKIP_FAILED_24H = 10;
export const ADU_SUSPEND_FAILED_ALL_TIME = 50;
export const ADU_STALE_PUBLISHING_SECONDS = 300;
