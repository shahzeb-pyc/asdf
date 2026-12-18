'use client';

/**
 * Publish Now page — full page, modelled on the old Direct Post
 * section (~/workspace/old-fbuploadpro, agency/facebook/direct-post),
 * adapted to the current app and to this flow's approved rules:
 *
 *   Wizard (centred, like old) — Step 1 Select Account card
 *     (search, account rows), then live discovery (spec 180):
 *     the selected accounts' pages are discovered live from
 *     Facebook each time — nothing is imported or saved, and a
 *     page already in Schedule is still selectable here. Step 2
 *     Select Page card (search, 2-column page grid, Back). OLD
 *     WAS SINGLE-SELECT — OURS STAYS MULTI: Step 1 uses
 *     checkboxes (expired accounts shown but NOT selectable, with
 *     Reconnect, and NEVER a "pages linked" count — accounts
 *     only); Step 2 shows the discovered pages for ALL selected
 *     accounts, grouped by account, with checkboxes, Select All /
 *     Deselect All, and pages-found count. No page is disabled
 *     upfront: a page that cannot publish is reported by the
 *     publish route per page, at publish time. A page under two
 *     accounts is de-duplicated to the first account.
 *   Active composer (like old) — sticky header (overlapping
 *     avatars, selected pages, "via" accounts, Selected badge,
 *     Change selection), then a 2-column grid: composer panel
 *     (1.5fr) + results panel (1fr). Change selection returns
 *     to the wizard WITHOUT clearing caption, media, or the
 *     first comment.
 *   Composer fields, in old order — Post Type buttons (Text /
 *     Image / Video, plus Reel, which old did not have but the
 *     current flow already supports), caption, media, First
 *     comment (optional), Publish Now. Switching type clears
 *     attached media, as old did. The picked type is the type
 *     published (replacing the old derived type): Reel goes
 *     through the reel path, Video through the video path.
 *   First comment — the SAME comment is posted to EVERY
 *     selected page, but ONLY after that page's own post
 *     succeeds (old mechanics: POST /{postId}/comments with the
 *     page token, trimmed message). A failed post gets no
 *     comment. A failed comment never fails the row — the post
 *     DID publish — it shows as a warning line with a
 *     "Retry comment" action (audit BG16): that action resends
 *     the run's idempotency key, and the server retries ONLY
 *     the comment against the stored post id, never
 *     re-publishing. "Retry failed only" never re-publishes
 *     a success.
 *   Results panel — old History panel in layout only: this run
 *     ONLY, never saved history. Per-page tick in a green
 *     circle / cross in a red circle (never status dots),
 *     failure reason + diagnostic line (code/subcode/step/
 *     trace), the account-restriction mapping, and the retry
 *     rules (retry only non-restricted failures, never
 *     successes; disabled when all failed are restricted).
 *
 * Nothing in this flow writes to the database except the
 * idempotency record itself (audit BG16, action `publish-now`):
 * no queue_items, destinations, publish_logs, media_items, or
 * history rows. Device uploads go to a TEMPORARY R2 prefix and
 * are deleted on Start over / replace / remove (kept alive
 * through the results panel so Retry can reuse them). The
 * picker's own Upload tab still goes through the normal library
 * import (known caveat, not fixed here). No token costs, no
 * "Cost: Free" badge — the current app has no token system.
 * Old media caps (10 MB image / 10 GB video) are NOT adopted:
 * the current 500 MB temp cap and image/video MIME allowlist
 * stay.
 */

import * as React from 'react';
import Image from 'next/image';
import Link from 'next/link';
import {
  ArrowLeftIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  GripVerticalIcon,
  Loader2,
  SearchIcon,
  SendIcon,
  TriangleAlertIcon,
  XIcon,
} from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import {
  CAROUSEL_MAX_PHOTOS,
  CAROUSEL_MIN_PHOTOS,
  composerTextLimitForType,
  deriveDefaultCaptionFromFilename,
  DiscoverPagesResponseSchema,
  IDEMPOTENCY_KEY_HEADER,
  isFacebookAccountRestricted,
  PublishNowResponseSchema,
  PublishNowCopyLibraryMediaResponseSchema,
  PublishNowTempMediaResponseSchema,
  type ComposerMedia,
} from '@fbuploadpro/contracts';
import { api, buildTenantApiPath, isApiError } from '@/lib/api';
import { ListFacebookAccountsResponseSchema } from '@/lib/api/schemas/accounts';
import { Button } from '@/components/shared/ui/button';
import { Checkbox } from '@/components/shared/ui/checkbox';
import { Switch } from '@/components/shared/ui/switch';
import { Input } from '@/components/shared/ui/input';
import { Textarea } from '@/components/shared/ui/textarea';
import { toast } from '@/components/shared/ui/toast';
import { getAccountHealth } from '@/components/accounts/account-health';
import type { FacebookAccountItem } from '@/components/accounts/account-card';
import { buildDirectConnectUrl } from '@/components/accounts/connect-account-modal';
import { getUserInitials } from '@/lib/user-initials';
import {
  buildAccountsHref,
} from '@/components/pages/add-page-helpers';
import { MediaLibraryPicker } from '@/components/pages/dedicated/create-posts/media-library-picker';
import { cn } from '@/lib/utils';
import type {
  PublishNowAttachedMedia,
  PublishNowDiscoveredGroup,
  PublishNowResultItem,
  PublishNowSelectedPage,
} from './types';

export type PublishNowView = 'accounts' | 'pages' | 'composer';
export type PublishNowPostType = 'text' | 'image' | 'video' | 'reel' | 'carousel';

const POST_TYPES: Array<{ id: PublishNowPostType; label: string }> = [
  { id: 'text', label: 'Text' },
  { id: 'image', label: 'Image' },
  { id: 'video', label: 'Video' },
  { id: 'reel', label: 'Reel' },
  { id: 'carousel', label: 'Carousel' },
];

/** Facebook's photo size limit; warned at pick time (spec 328). */
const PHOTO_MAX_SIZE_BYTES = 30_000_000;

/** One carousel photo: attached media plus a stable local identity
 * (duplicates of the same file are allowed, so keys cannot be). */
interface CarouselPhoto extends PublishNowAttachedMedia {
  localId: string;
}

const TEMP_MIME_TYPES = new Set([
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'image/jpeg',
  // Browser alias for JPEG, normalised to image/jpeg before the
  // temp-media request (the server accepts the same alias).
  'image/jpg',
  'image/png',
  'image/webp',
]);
const TEMP_MAX_FILE_SIZE_BYTES = 524288000;
/** First comment max, from the old schedule validations (8,000). */
const FIRST_COMMENT_MAX_LENGTH = 8000;

/**
 * Spec 346: there is no user-visible page cap. The publish route
 * accepts at most 50 targets per request (its contract), so a
 * larger selection is sent as sequential batches of this size —
 * an internal detail the user only sees as progress, never as a
 * limit. The accounts list route likewise clamps its page size
 * to 50, so loading every account pages through it.
 */
const PUBLISH_BATCH_SIZE = 50;
const ACCOUNTS_PAGE_SIZE = 50;
/** Accounts pages fetched at once after the first reveals the total. */
const ACCOUNTS_FETCH_PARALLELISM = 4;

/**
 * Merge one batch's results into the run's list: a page's new
 * result replaces its own row, a page with no row yet is
 * appended, and every other row — earlier successes above all —
 * is kept exactly as it was.
 */
function mergePublishResults(
  prev: PublishNowResultItem[],
  next: PublishNowResultItem[]
): PublishNowResultItem[] {
  const byKey = new Map(
    next.map((result) => [`${result.accountId}:${result.fbPageId}`, result])
  );
  const merged = prev.map(
    (result) => byKey.get(`${result.accountId}:${result.fbPageId}`) ?? result
  );
  for (const result of next) {
    const key = `${result.accountId}:${result.fbPageId}`;
    if (!prev.some((p) => `${p.accountId}:${p.fbPageId}` === key)) {
      merged.push(result);
    }
  }
  return merged;
}

/**
 * Plain words for a server validation body's fieldErrors, used only
 * when the server sent no human message at all (a legacy bare
 * "INVALID_REQUEST" body). The raw code is never shown to the user.
 */
function validationDetailsMessage(cause: unknown): string | null {
  if (cause === null || typeof cause !== 'object') return null;
  const details = (cause as Record<string, unknown>).details;
  if (details === null || typeof details !== 'object') return null;
  const fieldErrors = (details as Record<string, unknown>).fieldErrors;
  if (fieldErrors === null || typeof fieldErrors !== 'object') return null;
  const entries = Object.entries(fieldErrors as Record<string, unknown>);
  const first = entries.find(([, messages]) => Array.isArray(messages) && messages.length > 0);
  if (!first) return null;
  const [path, messages] = first as [string, string[]];
  const labelMap: Record<string, string> = {
    caption: 'Text',
    postType: 'Post type',
    firstComment: 'First comment',
    targets: 'Pages',
    media: 'Media',
    fileName: 'File name',
    fileSize: 'File size',
    mimeType: 'File type',
    key: 'File',
  };
  const lastSegment = path.split('.').pop() ?? path;
  const label = labelMap[lastSegment] ?? labelMap[path] ?? 'This request';
  const raw = messages[0] ?? '';
  if (/required/i.test(raw) || /at least 1/i.test(raw)) return `${label} is missing.`;
  if (/too long|at most|maximum/i.test(raw)) return `${label} is too long.`;
  if (/invalid/i.test(raw)) return `${label} is not valid.`;
  return `${label} is not valid.`;
}

function errorText(error: unknown, fallback: string): string {
  if (isApiError(error)) {
    // The server message is the display text. A bare code
    // ("INVALID_REQUEST") is never shown: fall back to the field
    // details the server sent, then to the generic fallback.
    if (error.message && error.message !== 'INVALID_REQUEST') {
      return error.message;
    }
    const fromDetails = validationDetailsMessage(error.cause);
    if (fromDetails) return fromDetails;
    return fallback;
  }
  if (error instanceof Error && error.message && error.message !== 'INVALID_REQUEST') {
    return error.message;
  }
  return fallback;
}

/**
 * Spec 226 — retry policy for the Publish Now discover call.
 * Mirrors ADU spec 222 (PR 313): a big select-all fires one live
 * Graph discover per account in parallel, and the tail of the burst
 * 429s on the route's 60/min per-workspace cap (or trips a Graph
 * timeout, which surfaces as a 5xx). Those failures are transient:
 * the account and its connection are fine, so the discover tries
 * again instead of failing the account at once. Auth-dead failures
 * (400/403, and the 401 that arrives as a session-expired error)
 * are never retried — retrying a dead token cannot help.
 *
 * Retryable: an HTTP 429 or 5xx, or a network failure (the request
 * never produced a response — offline, DNS, or a dropped
 * connection). Everything else fails at once, as before.
 */
const DISCOVER_MAX_ATTEMPTS = 3;
const DISCOVER_RETRY_BASE_DELAY_MS = 500;
const DISCOVER_MAX_RETRY_AFTER_SECONDS = 60;

function isRetryableDiscoverError(error: unknown): boolean {
  if (!isApiError(error)) return false;
  if (error.kind === 'network') return true;
  if (error.kind === 'http') {
    const status = error.status;
    return status === 429 || (typeof status === 'number' && status >= 500);
  }
  return false;
}

/**
 * The seconds the server says to wait before retrying a 429, read
 * off the error body's `retryAfterSeconds` (the typed client keeps
 * the parsed error body as the error's cause). Capped at the
 * limiter's 60s window; null when the value is absent or unusable,
 * in which case the caller falls back to exponential backoff.
 */
function discoverRetryAfterMs(error: unknown): number | null {
  if (!isApiError(error) || error.status !== 429) return null;
  const cause = (error as { cause?: unknown }).cause;
  if (cause !== null && typeof cause === 'object' && 'retryAfterSeconds' in cause) {
    const seconds = (cause as { retryAfterSeconds: unknown }).retryAfterSeconds;
    if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) {
      return Math.min(seconds, DISCOVER_MAX_RETRY_AFTER_SECONDS) * 1000;
    }
  }
  return null;
}

function discoverRetryDelayMs(error: unknown, attempt: number): number {
  const retryAfter = discoverRetryAfterMs(error);
  if (retryAfter !== null) return retryAfter;
  // 500ms, then 1s: transient Graph/DB failures clear fast, and a
  // longer wait would only stall the step for nothing.
  return DISCOVER_RETRY_BASE_DELAY_MS * 2 ** attempt;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Loads one account's pages live from Facebook (spec 180). Spec
 * 226: a transient failure is retried (with backoff) inside this
 * call, so the caller — `handleContinueFromAccounts`, which awaits
 * every account before the pages view renders — waits out the
 * retries too. Only the final failure is thrown: a transient that
 * recovers is not an error. The caller classifies the final error
 * (retryable → busy message, anything else → connection message).
 */
async function discoverAccountPages(subdomain: string, accountId: string) {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < DISCOVER_MAX_ATTEMPTS; attempt++) {
    try {
      return await api.get(
        buildTenantApiPath(subdomain, `/accounts/${accountId}/pages/discover`),
        { schema: DiscoverPagesResponseSchema }
      );
    } catch (error) {
      lastError = error;
      if (attempt + 1 < DISCOVER_MAX_ATTEMPTS && isRetryableDiscoverError(error)) {
        await sleep(discoverRetryDelayMs(error, attempt));
        continue;
      }
      break;
    }
  }
  throw lastError;
}

/**
 * A failed result is a Meta active account restriction. The restriction is
 * account-level and non-retryable while it stands, so such rows are
 * never re-attempted by "Retry failed only". Detection lives in contracts
 * (shared with Auto Repost); this keeps the failed-status gate and the
 * exact historical semantics (structured codes only) from the diagnostics
 * fields the route already returns — no schema change.
 */
function isRestrictedResult(result: PublishNowResultItem): boolean {
  return (
    result.status === 'failed' &&
    isFacebookAccountRestricted(
      { code: result.graphCode, subcode: result.graphSubcode },
      { messageFallback: false }
    )
  );
}

function Avatar({
  name,
  pictureUrl,
  size = 'md',
}: Readonly<{
  name: string;
  pictureUrl?: string | null | undefined;
  size?: 'md' | 'lg' | undefined;
}>) {
  const [failedUrl, setFailedUrl] = React.useState<string | null>(null);
  const showImg = Boolean(pictureUrl) && failedUrl !== pictureUrl;
  const initials = getUserInitials(name) || 'FB';
  const sizeClass = size === 'lg' ? 'size-12' : 'size-9';
  if (showImg) {
    return (
      <Image
        src={pictureUrl!}
        alt={name}
        width={size === 'lg' ? 48 : 36}
        height={size === 'lg' ? 48 : 36}
        onError={() => setFailedUrl(pictureUrl ?? '__error__')}
        className={cn(
          sizeClass,
          'shrink-0 rounded-full border border-line object-cover'
        )}
      />
    );
  }
  return (
    <div
      className={cn(
        sizeClass,
        'flex shrink-0 items-center justify-center rounded-full border border-line bg-subtle text-body font-bold text-ink'
      )}
    >
      {initials}
    </div>
  );
}

async function mediaDimensions(
  file: File,
  mediaType: 'image' | 'video'
): Promise<{ width: number | null; height: number | null }> {
  const url = URL.createObjectURL(file);
  try {
    if (mediaType === 'image') {
      return await new Promise((resolve) => {
        const img = new window.Image();
        img.onload = () =>
          resolve({ width: img.naturalWidth || null, height: img.naturalHeight || null });
        img.onerror = () => resolve({ width: null, height: null });
        img.src = url;
      });
    }
    return await new Promise((resolve) => {
      const video = document.createElement('video');
      video.preload = 'metadata';
      video.onloadedmetadata = () =>
        resolve({ width: video.videoWidth || null, height: video.videoHeight || null });
      video.onerror = () => resolve({ width: null, height: null });
      video.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function PublishNowPage({ subdomain }: Readonly<{ subdomain: string }>) {
  const [view, setView] = React.useState<PublishNowView>('accounts');
  const [selectedAccountIds, setSelectedAccountIds] = React.useState<string[]>([]);
  const [accountSearchQuery, setAccountSearchQuery] = React.useState('');
  const [groups, setGroups] = React.useState<PublishNowDiscoveredGroup[]>([]);
  const [selectedPageKeys, setSelectedPageKeys] = React.useState<string[]>([]);
  const [pageSearchQuery, setPageSearchQuery] = React.useState('');
  const [isDiscovering, setIsDiscovering] = React.useState(false);
  // Spec 346: the last discovery came back incomplete for at
  // least one account (truncated, partial, or pages dropped), so
  // the pages-found count must not present itself as the whole
  // truth. Reset whenever a new discovery starts, on Back, and
  // on Start over.
  const [discoveryIncomplete, setDiscoveryIncomplete] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [postType, setPostType] = React.useState<PublishNowPostType>('text');
  const [text, setText] = React.useState('');
  const [firstComment, setFirstComment] = React.useState('');
  const [attached, setAttached] = React.useState<PublishNowAttachedMedia | null>(null);
  const [carouselPhotos, setCarouselPhotos] = React.useState<CarouselPhoto[]>([]);
  const [aiGeneratedLabel, setAiGeneratedLabel] = React.useState(false);
  const [pickWarning, setPickWarning] = React.useState<string | null>(null);
  const [dragIndex, setDragIndex] = React.useState<number | null>(null);
  const [pickerOpen, setPickerOpen] = React.useState(false);
  const [pickerSession, setPickerSession] = React.useState(0);
  const [isUploadingTemp, setIsUploadingTemp] = React.useState(false);
  const [isPublishing, setIsPublishing] = React.useState(false);
  const [isRetrying, setIsRetrying] = React.useState(false);
  // Spec 346 batch progress, shown only while a multi-batch
  // publish/retry is running; null otherwise (a single batch
  // needs no progress line).
  const [publishProgress, setPublishProgress] = React.useState<{
    verb: 'Publishing' | 'Retrying';
    pageCount: number;
    currentBatch: number;
    totalBatches: number;
  } | null>(null);
  const [results, setResults] = React.useState<PublishNowResultItem[]>([]);
  const [hasRun, setHasRun] = React.useState(false);
  const [retryingCommentKey, setRetryingCommentKey] = React.useState<
    string | null
  >(null);
  // BG16: the idempotency key of the run that published each page,
  // so "Retry comment" can resend exactly that run's key and the
  // server retries only the comment, never re-publishing.
  const publishRunKeysRef = React.useRef<Map<string, string>>(new Map());
  const [expandedDetails, setExpandedDetails] = React.useState<Set<string>>(
    new Set()
  );
  const tempKeysRef = React.useRef<Set<string>>(new Set());
  /** Post-owned keys held for this run (staged uploads, library copies). */
  const postOwnedKeysRef = React.useRef<Set<string>>(new Set());
  const tempInputRef = React.useRef<HTMLInputElement | null>(null);

  const accountsQuery = useQuery({
    queryKey: ['publish-now', 'accounts', subdomain],
    // Spec 346: load EVERY account, not just the first page. The
    // route clamps limit to 50, so page through it until the
    // reported total is collected — the header counts and Select
    // All must cover accounts past the first 50. Any page failing,
    // or the pages together coming up short of the total, fails
    // the whole load (the error state) rather than presenting a
    // silently truncated list as complete. isPending covers the
    // whole fetch, so the loading state stays honest throughout.
    queryFn: async ({ signal }) => {
      const fetchAccountsPage = (page: number) =>
        api.get(buildTenantApiPath(subdomain, '/accounts'), {
          schema: ListFacebookAccountsResponseSchema,
          query: { page, limit: ACCOUNTS_PAGE_SIZE },
          signal,
        });
      const first = await fetchAccountsPage(1);
      if (first.accounts.length >= first.total) return first;
      const totalPages =
        first.totalPages ??
        Math.ceil(first.total / ACCOUNTS_PAGE_SIZE);
      const remainingPages = Array.from(
        { length: Math.max(0, totalPages - 1) },
        (_, index) => index + 2
      );
      const byId = new Map(first.accounts.map((account) => [account.id, account]));
      for (
        let start = 0;
        start < remainingPages.length;
        start += ACCOUNTS_FETCH_PARALLELISM
      ) {
        const chunk = remainingPages.slice(
          start,
          start + ACCOUNTS_FETCH_PARALLELISM
        );
        const responses = await Promise.all(chunk.map(fetchAccountsPage));
        for (const response of responses) {
          for (const account of response.accounts) {
            byId.set(account.id, account);
          }
        }
      }
      if (byId.size < first.total) {
        throw new Error(
          `Accounts list incomplete: collected ${byId.size} of ${first.total}.`
        );
      }
      return { ...first, accounts: [...byId.values()] };
    },
  });
  const accounts = React.useMemo<FacebookAccountItem[]>(
    () => (accountsQuery.data?.accounts ?? []) as FacebookAccountItem[],
    [accountsQuery.data]
  );
  const activeAccounts = React.useMemo(
    () => accounts.filter((acc) => getAccountHealth(acc) === 'connected'),
    [accounts]
  );
  const nonSelectableAccounts = React.useMemo(
    () =>
      accounts.filter((acc) => {
        const health = getAccountHealth(acc);
        return health === 'expired' || health === 'error';
      }),
    [accounts]
  );
  const filteredActiveAccounts = React.useMemo(() => {
    const query = accountSearchQuery.trim().toLowerCase();
    if (!query) return activeAccounts;
    return activeAccounts.filter((acc) =>
      acc.displayName.toLowerCase().includes(query)
    );
  }, [activeAccounts, accountSearchQuery]);

  const allPages = React.useMemo<PublishNowSelectedPage[]>(
    () => groups.flatMap((group) => group.pages),
    [groups]
  );
  const selectablePages = React.useMemo(
    () => allPages.filter((page) => !page.disabledReason),
    [allPages]
  );
  const selectedPages = React.useMemo(
    () =>
      allPages.filter((page) =>
        selectedPageKeys.includes(`${page.accountId}:${page.fbPageId}`)
      ),
    [allPages, selectedPageKeys]
  );

  /**
   * Deletes every run-scoped key still tracked for this run
   * (temp device uploads + post-owned staged/copied keys),
   * best-effort. The temp-media DELETE endpoint accepts all
   * run-scoped prefixes under the caller's own user prefix.
   */
  const deleteAllRunMedia = React.useCallback(async (): Promise<boolean> => {
    const keys = [...tempKeysRef.current, ...postOwnedKeysRef.current];
    if (keys.length === 0) return true;
    let allDeleted = true;
    await Promise.all(
      keys.map(async (key) => {
        try {
          const response = await fetch(
            buildTenantApiPath(subdomain, '/publishing/publish-now/temp-media'),
            {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ key }),
            }
          );
          if (response.ok) {
            tempKeysRef.current.delete(key);
            postOwnedKeysRef.current.delete(key);
          } else {
            allDeleted = false;
          }
        } catch {
          allDeleted = false;
        }
      })
    );
    return allDeleted;
  }, [subdomain]);

  const toggleAccount = React.useCallback((accountId: string) => {
    setSelectedAccountIds((prev) =>
      prev.includes(accountId)
        ? prev.filter((id) => id !== accountId)
        : [...prev, accountId]
    );
  }, []);

  const handleContinueFromAccounts = React.useCallback(async () => {
    const selectedAccounts = activeAccounts.filter((acc) =>
      selectedAccountIds.includes(acc.id)
    );
    if (selectedAccounts.length === 0) return;
    setIsDiscovering(true);
    setDiscoveryIncomplete(false);
    setErrorMessage(null);
    try {
      // Live discovery (spec 180): the selected accounts' pages
      // are discovered live from Facebook each time — nothing is
      // imported or saved. No `?section=` is passed and
      // `isImported` is ignored: a page already in Schedule is
      // still selectable here, because Publish Now holds no copies
      // of its own. One account failing never blocks the others.
      // Spec 226: the retries live inside
      // `discoverAccountPages`, so the wait covers them too — the
      // pages view renders only after every account has settled,
      // retries included.
      const settled = await Promise.allSettled(
        selectedAccounts.map((account) =>
          discoverAccountPages(subdomain, account.id)
        )
      );

      const seenPageIds = new Set<string>();
      const nextGroups: PublishNowDiscoveredGroup[] = [];
      // The banner is shared, so final failures are classified:
      // auth-dead wins (the connection message is the actionable
      // one); a never-clearing transient gets the busy message
      // instead, never the connection message; a transient that
      // recovered reports nothing.
      let hasAuthDeadFailure = false;
      let hasTransientFailure = false;
      // Spec 346 — an account whose discovery came back capped,
      // cut short, or with pages dropped makes the whole list
      // possibly incomplete — the pages step says so instead of
      // presenting the smaller count as complete.
      let hasIncompleteDiscovery = false;
      settled.forEach((result, index) => {
        const account = selectedAccounts[index];
        if (!account) return;
        if (result.status === 'rejected') {
          if (isRetryableDiscoverError(result.reason)) {
            hasTransientFailure = true;
          } else {
            hasAuthDeadFailure = true;
          }
          nextGroups.push({
            accountId: account.id,
            accountName: account.displayName,
            pages: [],
          });
          return;
        }
        if (
          result.value.truncated ||
          result.value.partial ||
          result.value.droppedCount > 0
        ) {
          hasIncompleteDiscovery = true;
        }
        const pages: PublishNowSelectedPage[] = [];
        for (const page of result.value.pages) {
          // One post per Facebook page per run, even if two
          // accounts expose the same page.
          if (seenPageIds.has(page.fbPageId)) continue;
          seenPageIds.add(page.fbPageId);
          pages.push({
            accountId: account.id,
            accountName: account.displayName,
            fbPageId: page.fbPageId,
            pageName: page.pageName,
            profilePictureUrl: page.profilePictureUrl,
            category: page.category,
            followers: page.currentFollowers,
            // Spec 180 decision (a): no disabled-with-reason
            // upfront. A page that cannot publish is reported by
            // the publish route per page, at publish time.
            disabledReason: null,
          });
        }
        nextGroups.push({
          accountId: account.id,
          accountName: account.displayName,
          pages,
        });
      });
      setGroups(nextGroups);
      setDiscoveryIncomplete(hasIncompleteDiscovery);
      setSelectedPageKeys([]);
      setPageSearchQuery('');
      if (hasAuthDeadFailure) {
        setErrorMessage(
          "Couldn't load pages from this Facebook account. Please check the account connection and try again."
        );
      } else if (hasTransientFailure) {
        setErrorMessage(
          "Facebook was busy and couldn't load this account's pages. Please try again."
        );
      }
      setView('pages');
    } catch (error) {
      setErrorMessage(
        errorText(
          error,
          'An error occurred while loading pages from Facebook. Please try again.'
        )
      );
    } finally {
      setIsDiscovering(false);
    }
  }, [activeAccounts, selectedAccountIds, subdomain]);

  const handleBackToAccounts = React.useCallback(() => {
    setView('accounts');
    setGroups([]);
    setDiscoveryIncomplete(false);
    setSelectedPageKeys([]);
    setPageSearchQuery('');
    setErrorMessage(null);
  }, []);

  const togglePage = React.useCallback((key: string) => {
    setSelectedPageKeys((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
    );
  }, []);

  const toggleSelectAllPages = React.useCallback(() => {
    const selectableKeys = selectablePages.map(
      (page) => `${page.accountId}:${page.fbPageId}`
    );
    const allSelected =
      selectableKeys.length > 0 &&
      selectableKeys.every((key) => selectedPageKeys.includes(key));
    setSelectedPageKeys(allSelected ? [] : selectableKeys);
  }, [selectablePages, selectedPageKeys]);

  // Accounts Select All mirrors the pages step: it selects ALL
  // selectable (connected) accounts, not only the search-filtered
  // ones, and never selects expired/disconnected accounts (they
  // are not in activeAccounts and stay non-selectable with
  // Reconnect).
  const toggleSelectAllAccounts = React.useCallback(() => {
    const allSelected =
      activeAccounts.length > 0 &&
      activeAccounts.every((account) =>
        selectedAccountIds.includes(account.id)
      );
    setSelectedAccountIds(
      allSelected ? [] : activeAccounts.map((account) => account.id)
    );
  }, [activeAccounts, selectedAccountIds]);

  const filteredGroups = React.useMemo(() => {
    const query = pageSearchQuery.trim().toLowerCase();
    if (!query) return groups;
    return groups
      .map((group) => ({
        ...group,
        pages: group.pages.filter(
          (page) =>
            page.pageName.toLowerCase().includes(query) ||
            Boolean(page.category?.toLowerCase().includes(query))
        ),
      }))
      .filter((group) => group.pages.length > 0);
  }, [groups, pageSearchQuery]);

  const limit = composerTextLimitForType(postType);
  const isOverLimit = text.length > limit;
  const isFirstCommentOverLimit = firstComment.length > FIRST_COMMENT_MAX_LENGTH;
  // Explicit type decides emptiness: text needs caption, every
  // other type needs media (media is cleared on type switch, so a
  // text post can never accidentally carry media).
  const isPostEmpty =
    postType === 'text'
      ? text.trim().length === 0
      : postType === 'carousel'
        ? carouselPhotos.length < CAROUSEL_MIN_PHOTOS
        : !attached;

  const removeAttachedMedia = React.useCallback(() => {
    if (attached?.tempKey) {
      const key = attached.tempKey;
      void fetch(
        buildTenantApiPath(subdomain, '/publishing/publish-now/temp-media'),
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key }),
        }
      ).then((response) => {
        if (response.ok) tempKeysRef.current.delete(key);
      });
    }
    if (attached?.postOwnedKey) {
      const key = attached.postOwnedKey;
      void fetch(
        buildTenantApiPath(subdomain, '/publishing/publish-now/temp-media'),
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key }),
        }
      ).then((response) => {
        if (response.ok) postOwnedKeysRef.current.delete(key);
      });
    }
    for (const photo of carouselPhotos) {
      const key = photo.tempKey ?? photo.postOwnedKey;
      if (!key) continue;
      void fetch(
        buildTenantApiPath(subdomain, '/publishing/publish-now/temp-media'),
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key }),
        }
      ).then((response) => {
        if (response.ok) {
          tempKeysRef.current.delete(key);
          postOwnedKeysRef.current.delete(key);
        }
      });
    }
    setAttached(null);
    setCarouselPhotos([]);
    setPickWarning(null);
  }, [attached, carouselPhotos, subdomain]);

  const handlePostTypeChange = React.useCallback(
    (nextType: PublishNowPostType) => {
      if (nextType === postType) return;
      // Old behaviour: switching type clears attached media, so a
      // post can never carry media of the wrong type.
      if (attached || carouselPhotos.length > 0) removeAttachedMedia();
      // The AI-generated label exists only on Image/Carousel.
      if (nextType !== 'image' && nextType !== 'carousel') {
        setAiGeneratedLabel(false);
      }
      setPostType(nextType);
      setErrorMessage(null);
    },
    [attached, carouselPhotos.length, postType, removeAttachedMedia]
  );

  /**
   * Attach carousel photos from the picker (multi mode, spec 328).
   * Library picks are copied to post-owned storage exactly like
   * the single attach; staged device uploads are adopted as-is.
   * Photos append in pick order (shown order is publish order),
   * duplicates are allowed, videos are refused with a message,
   * and anything past the 10-photo cap is refused, never silently
   * dropped. The first photo's saved caption prefills an empty
   * caption box.
   */
  const attachCarouselMedia = React.useCallback(
    async (mediaList: ComposerMedia[]) => {
      const images = mediaList.filter((media) => media.mediaType === 'image');
      const skippedVideos = mediaList.length - images.length;
      const slots = CAROUSEL_MAX_PHOTOS - carouselPhotos.length;
      const accepted = images.slice(0, Math.max(0, slots));
      const overflow = images.length - accepted.length;
      const settled = await Promise.allSettled(
        accepted.map(async (media): Promise<CarouselPhoto> => {
          if (media.source === 'staged' && media.storageKey) {
            postOwnedKeysRef.current.add(media.storageKey);
            return {
              localId: crypto.randomUUID(),
              name: media.name,
              mediaType: media.mediaType,
              aspectRatio: media.aspectRatio,
              thumbnailUrl: media.thumbnailUrl,
              url: media.url,
              width: media.width ?? null,
              height: media.height ?? null,
              captionText: media.captionText,
              origin: 'device',
              postOwnedKey: media.storageKey,
              tempKey: null,
              fileSize: media.fileSize ?? null,
            };
          }
          const copied = await api.post(
            buildTenantApiPath(
              subdomain,
              '/publishing/publish-now/copy-library-media'
            ),
            { mediaId: media.id },
            { schema: PublishNowCopyLibraryMediaResponseSchema }
          );
          postOwnedKeysRef.current.add(copied.storageKey);
          return {
            localId: crypto.randomUUID(),
            name: media.name,
            mediaType: media.mediaType,
            aspectRatio: media.aspectRatio,
            thumbnailUrl: copied.thumbnailUrl ?? media.thumbnailUrl,
            url: copied.url,
            width: media.width ?? null,
            height: media.height ?? null,
            captionText: media.captionText,
            origin: 'library',
            postOwnedKey: copied.storageKey,
            tempKey: null,
            fileSize: media.fileSize ?? null,
          };
        })
      );
      // Copy failures surface as a message below (copyFailures),
      // never silently: the photo simply is not added.
      const added = settled.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : []
      );
      const copyFailures = accepted.length - added.length;
      if (added.length > 0) {
        const wasEmpty = carouselPhotos.length === 0;
        setCarouselPhotos((prev) =>
          [...prev, ...added].slice(0, CAROUSEL_MAX_PHOTOS)
        );
        if (wasEmpty) {
          const firstCaption = added[0]?.captionText;
          setText((prev) =>
            prev.trim().length === 0 &&
            firstCaption &&
            firstCaption.trim().length > 0
              ? firstCaption
              : prev
          );
        }
        const oversize = added.filter(
          (photo) => (photo.fileSize ?? 0) > PHOTO_MAX_SIZE_BYTES
        );
        setPickWarning(
          oversize.length > 0
            ? `${oversize.length === 1 ? 'One photo is' : `${oversize.length} photos are`} over 30 MB and may not publish. Choose smaller photos for a full carousel.`
            : null
        );
      }
      const problems: string[] = [];
      if (skippedVideos > 0) {
        problems.push('A carousel can only carry photos, so videos were not added.');
      }
      if (overflow > 0) {
        problems.push(`A carousel holds at most ${CAROUSEL_MAX_PHOTOS} photos, so the extra photos were not added.`);
      }
      if (copyFailures > 0) {
        problems.push('Some photos could not be prepared for publishing. Please pick them again.');
      }
      setErrorMessage(problems.length > 0 ? problems.join(' ') : null);
      setPickerOpen(false);
    },
    [carouselPhotos.length, subdomain]
  );

  const removeCarouselPhoto = React.useCallback(
    (localId: string) => {
      setCarouselPhotos((prev) => {
        const photo = prev.find((item) => item.localId === localId);
        const key = photo?.tempKey ?? photo?.postOwnedKey;
        if (key) {
          void fetch(
            buildTenantApiPath(subdomain, '/publishing/publish-now/temp-media'),
            {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ key }),
            }
          ).then((response) => {
            if (response.ok) {
              tempKeysRef.current.delete(key);
              postOwnedKeysRef.current.delete(key);
            }
          });
        }
        return prev.filter((item) => item.localId !== localId);
      });
    },
    [subdomain]
  );

  const moveCarouselPhoto = React.useCallback(
    (fromIndex: number, toIndex: number) => {
      setCarouselPhotos((prev) => {
        if (
          fromIndex === toIndex ||
          fromIndex < 0 ||
          toIndex < 0 ||
          fromIndex >= prev.length ||
          toIndex >= prev.length
        ) {
          return prev;
        }
        const next = [...prev];
        const moved = next.splice(fromIndex, 1)[0] as CarouselPhoto;
        next.splice(toIndex, 0, moved);
        return next;
      });
    },
    []
  );

  /**
   * Attach picker media, always as post-owned bytes (media/posting
   * separation) — the publish path never reads a library row:
   * - Staged device uploads (picker device tab) arrive with a
   *   post-staging key and are adopted as-is.
   * - Library picks are copied to post-media storage at pick time
   *   via the copy endpoint, so a library file deleted after
   *   picking can never affect the post. The picker stays open
   *   while the server-side copy runs and closes on success; a
   *   copy failure shows an error and attaches nothing.
   * Replacing an attach drops the previous run-scoped bytes
   * (temp key and/or post-owned key) best-effort.
   */
  const attachLibraryMedia = React.useCallback(
    async (media: ComposerMedia) => {
      if (postType === 'carousel') {
        await attachCarouselMedia([media]);
        return;
      }
      const expectedMediaType = postType === 'image' ? 'image' : 'video';
      if (postType !== 'text' && media.mediaType !== expectedMediaType) {
        setErrorMessage(
          `This is a ${media.mediaType === 'image' ? 'photo' : 'video'}, but the post type is ${postType === 'image' ? 'Image' : postType === 'video' ? 'Video' : 'Reel'}. Switch the post type or pick matching media.`
        );
        setPickerOpen(false);
        return;
      }
      const dropPreviousRunMedia = () => {
        if (attached?.tempKey) {
          const key = attached.tempKey;
          void fetch(
            buildTenantApiPath(subdomain, '/publishing/publish-now/temp-media'),
            {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ key }),
            }
          ).then((response) => {
            if (response.ok) tempKeysRef.current.delete(key);
          });
        }
        if (attached?.postOwnedKey) {
          const key = attached.postOwnedKey;
          void fetch(
            buildTenantApiPath(subdomain, '/publishing/publish-now/temp-media'),
            {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ key }),
            }
          ).then((response) => {
            if (response.ok) postOwnedKeysRef.current.delete(key);
          });
        }
      };
      if (media.source === 'staged' && media.storageKey) {
        dropPreviousRunMedia();
        postOwnedKeysRef.current.add(media.storageKey);
        setAttached({
          name: media.name,
          mediaType: media.mediaType,
          aspectRatio: media.aspectRatio,
          thumbnailUrl: media.thumbnailUrl,
          url: media.url,
          width: media.width ?? null,
          height: media.height ?? null,
          captionText: media.captionText,
          origin: 'device',
          postOwnedKey: media.storageKey,
          tempKey: null,
          fileSize: media.fileSize ?? null,
        });
      } else {
        // Library pick: copy to post-owned storage first.
        let copied: {
          storageKey: string;
          url: string;
          thumbnailUrl: string | null;
        } | null = null;
        try {
          copied = await api.post(
            buildTenantApiPath(
              subdomain,
              '/publishing/publish-now/copy-library-media'
            ),
            { mediaId: media.id },
            { schema: PublishNowCopyLibraryMediaResponseSchema }
          );
        } catch {
          copied = null;
        }
        if (!copied) {
          setErrorMessage(
            'We could not prepare this file for publishing. Please pick it again.'
          );
          setPickerOpen(false);
          return;
        }
        dropPreviousRunMedia();
        postOwnedKeysRef.current.add(copied.storageKey);
        setAttached({
          name: media.name,
          mediaType: media.mediaType,
          aspectRatio: media.aspectRatio,
          thumbnailUrl: copied.thumbnailUrl ?? media.thumbnailUrl,
          url: copied.url,
          width: media.width ?? null,
          height: media.height ?? null,
          captionText: media.captionText,
          origin: 'library',
          postOwnedKey: copied.storageKey,
          tempKey: null,
          fileSize: media.fileSize ?? null,
        });
      }
      // Caption prefill: library caption fills an empty composer
      // text only — typed text is never overwritten, and editing
      // here never writes back to the library caption.
      setText((prev) => {
        if (
          prev.trim().length === 0 &&
          media.captionText !== null &&
          media.captionText.trim().length > 0
        ) {
          return media.captionText;
        }
        return prev;
      });
      setPickerOpen(false);
    },
    [attached, attachCarouselMedia, postType, subdomain]
  );

  /** Upload one device file to the temp prefix; returns its attach shape. */
  const uploadDeviceFile = React.useCallback(
    async (file: File): Promise<PublishNowAttachedMedia> => {
      const mediaType = file.type.startsWith('video/') ? 'video' : 'image';
      // Normalise the image/jpg browser alias so the presigned
      // upload's content type matches the temp-media request.
      const mimeType = file.type === 'image/jpg' ? 'image/jpeg' : file.type;
      const upload = await api.post(
        buildTenantApiPath(subdomain, '/publishing/publish-now/temp-media'),
        { fileName: file.name, fileSize: file.size, mimeType },
        { schema: PublishNowTempMediaResponseSchema }
      );
      const putResponse = await fetch(upload.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': mimeType },
        body: file,
      });
      if (!putResponse.ok) {
        throw new Error('The upload failed. Please try again.');
      }
      tempKeysRef.current.add(upload.key);
      const dimensions = await mediaDimensions(file, mediaType);
      const defaultCaption = deriveDefaultCaptionFromFilename(file.name);
      return {
        name: file.name,
        mediaType,
        aspectRatio: null,
        thumbnailUrl: null,
        url: upload.publicUrl,
        width: dimensions.width,
        height: dimensions.height,
        captionText: defaultCaption || null,
        origin: 'device',
        postOwnedKey: null,
        tempKey: upload.key,
        fileSize: file.size,
      };
    },
    [subdomain]
  );

  const handleTempFileSelect = React.useCallback(
    async (file: File) => {
      if (!TEMP_MIME_TYPES.has(file.type)) {
        setErrorMessage('This file type is not supported. Choose an image or video.');
        return;
      }
      const expectedKind = postType === 'image' ? 'image' : 'video';
      if (!file.type.startsWith(`${expectedKind}/`)) {
        setErrorMessage(
          `This is a ${file.type.startsWith('video/') ? 'video' : 'photo'}, but the post type is ${postType === 'image' ? 'Image' : postType === 'video' ? 'Video' : 'Reel'}. Switch the post type or pick matching media.`
        );
        return;
      }
      if (file.size > TEMP_MAX_FILE_SIZE_BYTES) {
        setErrorMessage('This file is over the 500 MB limit.');
        return;
      }
      setIsUploadingTemp(true);
      setErrorMessage(null);
      try {
        const uploaded = await uploadDeviceFile(file);
        if (attached?.tempKey) {
          const oldKey = attached.tempKey;
          void fetch(
            buildTenantApiPath(subdomain, '/publishing/publish-now/temp-media'),
            {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ key: oldKey }),
            }
          ).then((response) => {
            if (response.ok) tempKeysRef.current.delete(oldKey);
          });
        }
        if (attached?.postOwnedKey) {
          const oldKey = attached.postOwnedKey;
          void fetch(
            buildTenantApiPath(subdomain, '/publishing/publish-now/temp-media'),
            {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ key: oldKey }),
            }
          ).then((response) => {
            if (response.ok) postOwnedKeysRef.current.delete(oldKey);
          });
        }
        setAttached(uploaded);
        setPickWarning(
          uploaded.mediaType === 'image' &&
            (uploaded.fileSize ?? 0) > PHOTO_MAX_SIZE_BYTES
            ? 'This photo is over 30 MB and may not publish. Choose a smaller photo.'
            : null
        );
        setText((prev) =>
          prev.trim().length === 0 && uploaded.captionText
            ? uploaded.captionText
            : prev
        );
      } catch (error) {
        setErrorMessage(
          errorText(error, 'The upload failed. Please try again.')
        );
      } finally {
        setIsUploadingTemp(false);
      }
    },
    [attached, postType, subdomain, uploadDeviceFile]
  );

  /**
   * Carousel device photos (spec 328): several files at once,
   * appended in selection order up to the 10-photo cap. Mixing
   * with Media Library photos is expected — both land in the same
   * strip. Oversize photos warn at pick time; videos and extras
   * past the cap are refused with a message, never silently.
   */
  const handleCarouselDeviceFiles = React.useCallback(
    async (files: File[]) => {
      const images = files.filter(
        (file) => TEMP_MIME_TYPES.has(file.type) && file.type.startsWith('image/')
      );
      const skipped = files.length - images.length;
      const slots = CAROUSEL_MAX_PHOTOS - carouselPhotos.length;
      const accepted = images
        .filter((file) => file.size <= TEMP_MAX_FILE_SIZE_BYTES)
        .slice(0, Math.max(0, slots));
      const overflow = images.length - accepted.length;
      if (accepted.length === 0) {
        setErrorMessage(
          slots <= 0
            ? `A carousel holds at most ${CAROUSEL_MAX_PHOTOS} photos.`
            : 'Choose photo files (JPEG, PNG, or WebP) for a carousel.'
        );
        return;
      }
      setIsUploadingTemp(true);
      setErrorMessage(null);
      try {
        const added: CarouselPhoto[] = [];
        for (const file of accepted) {
          const uploaded = await uploadDeviceFile(file);
          added.push({ ...uploaded, localId: crypto.randomUUID() });
        }
        const wasEmpty = carouselPhotos.length === 0;
        setCarouselPhotos((prev) =>
          [...prev, ...added].slice(0, CAROUSEL_MAX_PHOTOS)
        );
        if (wasEmpty) {
          const firstCaption = added[0]?.captionText;
          setText((prev) =>
            prev.trim().length === 0 && firstCaption ? firstCaption : prev
          );
        }
        const oversize = added.filter(
          (photo) => (photo.fileSize ?? 0) > PHOTO_MAX_SIZE_BYTES
        );
        setPickWarning(
          oversize.length > 0
            ? `${oversize.length === 1 ? 'One photo is' : `${oversize.length} photos are`} over 30 MB and may not publish. Choose smaller photos for a full carousel.`
            : null
        );
        const problems: string[] = [];
        if (skipped > 0) {
          problems.push('A carousel can only carry photos, so other files were not added.');
        }
        if (overflow > 0) {
          problems.push(`A carousel holds at most ${CAROUSEL_MAX_PHOTOS} photos, so the extra photos were not added.`);
        }
        if (problems.length > 0) setErrorMessage(problems.join(' '));
      } catch (error) {
        setErrorMessage(
          errorText(error, 'The upload failed. Please try again.')
        );
      } finally {
        setIsUploadingTemp(false);
      }
    },
    [carouselPhotos.length, uploadDeviceFile]
  );

  const publishTargets = React.useCallback(
    async (
      targets: PublishNowSelectedPage[],
      idempotencyKey: string,
      // Spec 346: true for a non-final batch, and for the final
      // batch when an earlier batch in the run had a failed page
      // — the route then keeps the post-owned bytes later
      // batches (or a later Retry-failed) publish from instead
      // of deleting them on this batch's full success. Absent
      // otherwise (final/single batch with no earlier failure,
      // comment retry), so existing cleanup is unchanged there.
      keepMedia = false
    ) => {
      const toMediaPayload = (item: PublishNowAttachedMedia) => ({
        source: item.postOwnedKey ? ('post-owned' as const) : ('temp' as const),
        mediaId: null,
        tempKey: item.tempKey,
        postOwnedKey: item.postOwnedKey,
        url: item.url,
        mediaType: item.mediaType,
        aspectRatio: item.aspectRatio,
        width: item.width,
        height: item.height,
        name: item.name,
      });
      const mediaPayload =
        postType !== 'carousel' && attached ? toMediaPayload(attached) : null;
      const trimmedFirstComment = firstComment.trim();
      const response = await api.post(
        buildTenantApiPath(subdomain, '/publishing/publish-now'),
        {
          caption: text,
          postType,
          ...(trimmedFirstComment.length > 0
            ? { firstComment: trimmedFirstComment }
            : {}),
          ...(aiGeneratedLabel &&
          (postType === 'image' || postType === 'carousel')
            ? { aiGeneratedLabel: true }
            : {}),
          ...(keepMedia ? { keepMedia: true } : {}),
          ...(postType === 'carousel'
            ? { mediaList: carouselPhotos.map(toMediaPayload) }
            : {}),
          targets: targets.map((page) => ({
            accountId: page.accountId,
            fbPageId: page.fbPageId,
            pageName: page.pageName,
          })),
          media: mediaPayload,
        },
        {
          schema: PublishNowResponseSchema,
          // BG16: one stable key per run. A response-lost retry
          // resends the same key and the server replays the
          // stored results instead of re-publishing.
          headers: { [IDEMPOTENCY_KEY_HEADER]: idempotencyKey },
        }
      );
      const publishedResults = response.results as PublishNowResultItem[];
      for (const result of publishedResults) {
        if (result.status === 'published') {
          publishRunKeysRef.current.set(
            `${result.accountId}:${result.fbPageId}`,
            idempotencyKey
          );
        }
      }
      return publishedResults;
    },
    [aiGeneratedLabel, attached, carouselPhotos, firstComment, postType, subdomain, text]
  );

  /**
   * Spec 346: publish any number of pages as sequential batches
   * of at most PUBLISH_BATCH_SIZE (the route's per-request
   * contract), each batch under its own fresh idempotency key.
   * Results merge into the run's list after every batch, so the
   * panel fills in as batches land and earlier successes are
   * never re-published or lost. If a batch request itself fails,
   * no further batches are sent: that batch's pages and every
   * page still waiting become failed rows with a plain reason
   * (never silently dropped), earlier batches keep their real
   * results, and the error is returned for the banner. Returns
   * null when every batch completed.
   */
  const publishInBatches = React.useCallback(
    async (
      targets: PublishNowSelectedPage[],
      verb: 'Publishing' | 'Retrying'
    ): Promise<unknown> => {
      const batches: PublishNowSelectedPage[][] = [];
      for (let start = 0; start < targets.length; start += PUBLISH_BATCH_SIZE) {
        batches.push(targets.slice(start, start + PUBLISH_BATCH_SIZE));
      }
      // Spec 346 residual: if an earlier batch produced a failed
      // page but the final batch fully succeeds, the route's
      // full-success cleanup would delete the post-owned bytes
      // a later Retry-failed still needs (it would 400). So the
      // final batch also sends keepMedia when any earlier batch
      // in this run failed a page — restricted-only failures
      // included (simpler, harmless: the bytes are then cleaned
      // by the existing Done/Start-over/retention paths, same
      // as partial runs today). Applies to retry runs too via
      // this shared helper.
      let earlierBatchHadFailure = false;
      try {
        for (let index = 0; index < batches.length; index++) {
          if (batches.length > 1) {
            setPublishProgress({
              verb,
              pageCount: targets.length,
              currentBatch: index + 1,
              totalBatches: batches.length,
            });
            // Show the results panel filling in from the first
            // batch, not only once the whole run ends.
            setHasRun(true);
          }
          let batchResults: PublishNowResultItem[];
          try {
            batchResults = await publishTargets(
              batches[index] ?? [],
              crypto.randomUUID(),
              // Non-final batches keep the post-owned bytes for
              // the batches still to come (spec 346); the final
              // batch keeps them too when an earlier batch in
              // this run failed a page, so Retry-failed can
              // still publish from them. A final/single batch
              // with no earlier failure sends no flag, so the
              // route's full-success cleanup still runs.
              index < batches.length - 1 || earlierBatchHadFailure
            );
          } catch (error) {
            const notFinished = batches.slice(index).flat();
            const httpStatus =
              isApiError(error) && typeof error.status === 'number'
                ? error.status
                : null;
            setResults((prev) =>
              mergePublishResults(
                prev,
                notFinished.map((page) => ({
                  accountId: page.accountId,
                  fbPageId: page.fbPageId,
                  pageName: page.pageName,
                  status: 'failed' as const,
                  postId: null,
                  reason:
                    "Publishing didn't finish for this page. Please try again.",
                  httpStatus,
                }))
              )
            );
            setHasRun(true);
            return error;
          }
          if (batchResults.some((result) => result.status === 'failed')) {
            earlierBatchHadFailure = true;
          }
          setResults((prev) => mergePublishResults(prev, batchResults));
          setHasRun(true);
        }
        return null;
      } finally {
        setPublishProgress(null);
      }
    },
    [publishTargets]
  );

  /**
   * Pages already published in this run must never be published
   * again by a second Publish click: the composer is deliberately
   * kept after a run, so without this exclusion a second click
   * would re-publish the same post to every page that already
   * succeeded. Failed pages are NOT excluded — they are
   * re-attempted — and a newly selected page that has not
   * published in this run is published normally.
   */
  const alreadyPublishedSelectedPages = React.useMemo(
    () =>
      selectedPages.filter((page) =>
        results.some(
          (result) =>
            result.status === 'published' &&
            result.accountId === page.accountId &&
            result.fbPageId === page.fbPageId
        )
      ),
    [selectedPages, results]
  );
  const unpublishedSelectedPages = React.useMemo(
    () =>
      selectedPages.filter(
        (page) => !alreadyPublishedSelectedPages.includes(page)
      ),
    [selectedPages, alreadyPublishedSelectedPages]
  );
  const allSelectedAlreadyPublished =
    hasRun &&
    selectedPages.length > 0 &&
    unpublishedSelectedPages.length === 0;

  const handlePublish = React.useCallback(async () => {
    if (
      selectedPages.length === 0 ||
      unpublishedSelectedPages.length === 0 ||
      isPostEmpty ||
      isOverLimit ||
      isFirstCommentOverLimit ||
      isPublishing
    ) {
      return;
    }
    setIsPublishing(true);
    setErrorMessage(null);
    try {
      // Merge, never replace (inside publishInBatches, per
      // batch): run-1 successes must still show after run 2,
      // run-2 results update their own rows (a previously failed
      // page re-attempted here), and newly published pages are
      // appended.
      const error = await publishInBatches(
        unpublishedSelectedPages,
        'Publishing'
      );
      if (error !== null) {
        setErrorMessage(
          errorText(error, 'Publishing failed. Please try again.')
        );
      }
    } finally {
      setIsPublishing(false);
    }
  }, [
    selectedPages,
    unpublishedSelectedPages,
    isPostEmpty,
    isOverLimit,
    isFirstCommentOverLimit,
    isPublishing,
    publishInBatches,
  ]);

  const handleRetryFailedOnly = React.useCallback(async () => {
    // Restricted pages are never re-attempted: the restriction is
    // account-level and retrying cannot succeed until it is lifted.
    // Successes are never touched, so a retry can never re-publish
    // a page that already succeeded — which also means a failed
    // first comment on a published post is a warning only, never
    // a retry trigger.
    const failedPages = selectedPages.filter((page) =>
      results.some(
        (result) =>
          result.status === 'failed' &&
          !isRestrictedResult(result) &&
          result.accountId === page.accountId &&
          result.fbPageId === page.fbPageId
      )
    );
    if (failedPages.length === 0 || isRetrying) return;
    setIsRetrying(true);
    setErrorMessage(null);
    try {
      const error = await publishInBatches(failedPages, 'Retrying');
      if (error !== null) {
        setErrorMessage(
          errorText(
            error,
            'Retrying failed pages did not work. Please try again.'
          )
        );
      }
    } finally {
      setIsRetrying(false);
    }
  }, [selectedPages, results, isRetrying, publishInBatches]);

  /**
   * BG16 first-comment recovery: resend the run's key for just
   * this page. The server replays the stored publish and retries
   * only the comment — the post itself is never re-published.
   * The comment text comes from the composer's current first
   * comment box, so editing it before retrying posts the edited
   * text as the comment.
   */
  const handleRetryComment = React.useCallback(
    async (result: PublishNowResultItem) => {
      const key = `${result.accountId}:${result.fbPageId}`;
      const runKey = publishRunKeysRef.current.get(key);
      if (!runKey || retryingCommentKey !== null) return;
      const page = selectedPages.find(
        (candidate) =>
          candidate.accountId === result.accountId &&
          candidate.fbPageId === result.fbPageId
      );
      if (!page) return;
      setRetryingCommentKey(key);
      setErrorMessage(null);
      try {
        const retried = await publishTargets([page], runKey);
        setResults((prev) => {
          const byKey = new Map(
            retried.map((item) => [
              `${item.accountId}:${item.fbPageId}`,
              item,
            ])
          );
          return prev.map((item) => {
            const itemKey = `${item.accountId}:${item.fbPageId}`;
            return byKey.get(itemKey) ?? item;
          });
        });
      } catch (error) {
        setErrorMessage(
          errorText(error, 'Retrying the first comment did not work. Please try again.')
        );
      } finally {
        setRetryingCommentKey(null);
      }
    },
    [publishTargets, retryingCommentKey, selectedPages]
  );

  const handleStartOver = React.useCallback(() => {
    void deleteAllRunMedia().then((deleted) => {
      if (!deleted) {
        toast.error(
          "We couldn't remove the uploaded file. Please try again."
        );
      }
      setView('accounts');
      setSelectedAccountIds([]);
      setAccountSearchQuery('');
      setGroups([]);
      setDiscoveryIncomplete(false);
      setPublishProgress(null);
      setSelectedPageKeys([]);
      setPageSearchQuery('');
      setErrorMessage(null);
      setPostType('text');
      setText('');
      setFirstComment('');
      setAttached(null);
      setCarouselPhotos([]);
      setAiGeneratedLabel(false);
      setPickWarning(null);
      setPickerOpen(false);
      setPickerSession((prev) => prev + 1);
      setResults([]);
      setHasRun(false);
      publishRunKeysRef.current.clear();
    });
  }, [deleteAllRunMedia]);

  const publishedCount = results.filter(
    (result) => result.status === 'published'
  ).length;
  const failedResults = results.filter((result) => result.status === 'failed');
  const restrictedResults = results.filter((result) =>
    isRestrictedResult(result)
  );
  const retryableFailedCount = failedResults.filter(
    (result) => !isRestrictedResult(result)
  ).length;

  const selectedAccountNames = React.useMemo(
    () =>
      [...new Set(selectedPages.map((page) => page.accountName))],
    [selectedPages]
  );

  // Spec 346 incomplete-discovery note: amber (the link/gold
  // warning tint the other discover surfaces use), under the
  // pages-found count. No Retry — re-running discovery is Back
  // and Continue again, and the note must not promise more.
  const incompleteDiscoveryNote = discoveryIncomplete ? (
    <div
      data-testid="publish-now-discovery-incomplete"
      role="status"
      className="mb-4 flex items-start gap-2.5 rounded-sm border border-link/35 bg-link/10 px-3 py-2 text-body leading-body text-ink"
    >
      <TriangleAlertIcon
        className="mt-0.5 size-4 shrink-0 text-link"
        aria-hidden
      />
      <span>
        Some pages couldn&apos;t be loaded from Facebook — the list may be
        incomplete.
      </span>
    </div>
  ) : null;

  const errorBanner = errorMessage ? (
    <div
      data-testid="publish-now-error"
      className="mb-4 rounded-sm border border-signal-critical/25 bg-signal-critical/10 px-3 py-2 text-body text-signal-critical-on-tint"
    >
      {errorMessage}
    </div>
  ) : null;

  return (
    <div className="mx-auto w-full max-w-300 px-4 py-6 pb-32 sm:px-6">
      {view !== 'composer' && (
        <div className="mx-auto flex w-full max-w-2xl flex-col items-center py-6 sm:py-10">
          <div className="w-full space-y-8">
            <div className="space-y-3 text-center">
              <div className="mx-auto mb-6 flex size-16 items-center justify-center rounded-2xl bg-link/10 text-link ring-1 ring-link/20">
                <SendIcon size={32} aria-hidden />
              </div>
              <h1 className="text-3xl font-bold tracking-tight text-ink sm:text-4xl">
                Publish Now
              </h1>
              <p className="text-base text-ink-sub sm:text-lg">
                {view === 'accounts'
                  ? 'Choose the Facebook accounts and pages you want to publish to.'
                  : 'Choose the pages you want this post to go to.'}
              </p>
              <p className="mx-auto max-w-160 text-body leading-body text-ink-sub">
                Publish one post directly to several Facebook pages at
                once.
              </p>
            </div>

            {errorBanner}

            {view === 'accounts' && (
              <div className="rounded-2xl border border-line bg-subtle p-4 sm:p-6">
                <div className="mb-6 flex items-center gap-3">
                  <h2 className="text-xl font-semibold text-ink">Select accounts</h2>
                </div>

                {accountsQuery.isPending && (
                  <div className="p-6 text-center text-body text-ink-sub">
                    Loading connected Facebook accounts...
                  </div>
                )}

                {accountsQuery.isError && (
                  <div className="p-6 text-center text-body text-ink-sub">
                    Couldn&apos;t load your Facebook accounts. Please try again.
                  </div>
                )}

                {!accountsQuery.isPending &&
                  !accountsQuery.isError &&
                  activeAccounts.length === 0 &&
                  nonSelectableAccounts.length === 0 && (
                    <div className="flex flex-col items-center p-6 text-center">
                      <div className="mb-1 text-body font-semibold text-ink">
                        No Facebook accounts connected
                      </div>
                      <p className="mb-4 max-w-80 text-body leading-body text-ink-sub">
                        Connect a Facebook account before publishing direct posts.
                      </p>
                      <Button asChild>
                        <Link href={buildAccountsHref(subdomain)}>
                          Go to Facebook Accounts
                        </Link>
                      </Button>
                    </div>
                  )}

                {!accountsQuery.isPending && activeAccounts.length > 0 && (
                  <>
                    <div className="relative mb-4">
                      <SearchIcon
                        className="pointer-events-none absolute left-4 top-3.5 size-4 text-ink-dim"
                        aria-hidden
                      />
                      <Input
                        type="text"
                        value={accountSearchQuery}
                        onChange={(event) =>
                          setAccountSearchQuery(event.target.value)
                        }
                        placeholder="Search accounts..."
                        aria-label="Search accounts"
                        className="border-line bg-canvas pl-11 shadow-none"
                      />
                    </div>
                    <div className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                      <span className="text-metadata text-ink-sub">
                        {accounts.length}{' '}
                        {accounts.length === 1 ? 'account' : 'accounts'} ·{' '}
                        {selectedAccountIds.length} of{' '}
                        {activeAccounts.length} accounts selected
                      </span>
                      <button
                        type="button"
                        aria-pressed={activeAccounts.every((account) =>
                          selectedAccountIds.includes(account.id)
                        )}
                        onClick={toggleSelectAllAccounts}
                        className="inline-flex min-h-11 items-center px-2 text-metadata font-semibold text-link outline-none focus-visible:outline-2 focus-visible:outline-link"
                      >
                        {activeAccounts.every((account) =>
                          selectedAccountIds.includes(account.id)
                        )
                          ? 'Deselect All'
                          : 'Select All'}
                      </button>
                    </div>
                    <div className="flex max-h-75 flex-col gap-1 overflow-y-auto pr-2">
                      {filteredActiveAccounts.length === 0 && (
                        <div className="p-8 text-center text-ink-sub">
                          No accounts match your search
                        </div>
                      )}
                      {filteredActiveAccounts.map((account) => {
                        const checked = selectedAccountIds.includes(account.id);
                        return (
                          <label
                            key={account.id}
                            className={cn(
                              'flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-sm px-row py-row outline-none transition-colors hover:bg-hover sm:gap-4',
                              checked && 'bg-hover'
                            )}
                          >
                            <Checkbox
                              checked={checked}
                              onCheckedChange={() => toggleAccount(account.id)}
                            />
                            <Avatar
                              name={account.displayName}
                              pictureUrl={account.profilePictureUrl}
                              size="lg"
                            />
                            <span className="min-w-0 truncate text-lg font-semibold text-ink">
                              {account.displayName}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </>
                )}

                {!accountsQuery.isPending && nonSelectableAccounts.length > 0 && (
                  <div
                    className={cn(
                      'flex flex-col gap-1',
                      activeAccounts.length > 0 && 'mt-4'
                    )}
                  >
                    {nonSelectableAccounts.map((account) => {
                      const expired = getAccountHealth(account) === 'expired';
                      return (
                        <div
                          key={account.id}
                          className="flex items-center justify-between gap-3 rounded-sm px-row py-row opacity-55 sm:gap-4"
                        >
                          <div className="flex min-w-0 items-center gap-4">
                            <Avatar
                              name={account.displayName}
                              pictureUrl={account.profilePictureUrl}
                              size="lg"
                            />
                            <div className="min-w-0">
                              <div className="truncate text-body font-semibold text-ink">
                                {account.displayName}
                              </div>
                              <div className="mt-0.5 text-metadata text-ink-sub">
                                {expired ? 'Session expired' : 'Disconnected'}
                              </div>
                            </div>
                          </div>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="shrink-0 border-signal-critical/35 font-semibold text-signal-critical hover:bg-signal-critical/10 hover:text-signal-critical-on-tint"
                            onClick={() => {
                              window.location.href = buildDirectConnectUrl({
                                id: account.id,
                                fbAccountId: account.fbAccountId,
                                displayName: account.displayName,
                                status: account.status,
                                updatedAt: account.updatedAt,
                              });
                            }}
                          >
                            Reconnect
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="mt-6 sm:text-right">
                  <Button
                    type="button"
                    disabled={selectedAccountIds.length === 0 || isDiscovering}
                    onClick={() => void handleContinueFromAccounts()}
                    className="w-full sm:w-auto"
                  >
                    {isDiscovering
                      ? 'Finding pages...'
                      : selectedAccountIds.length === 0
                        ? 'Continue'
                        : `Continue (${selectedAccountIds.length} ${selectedAccountIds.length === 1 ? 'account' : 'accounts'})`}
                  </Button>
                </div>
              </div>
            )}

            {view === 'pages' && (
              <div className="rounded-2xl border border-line bg-subtle p-4 sm:p-6">
                <div className="mb-6 flex items-center justify-between">
                  <h2 className="text-xl font-semibold text-ink">Select pages</h2>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={handleBackToAccounts}
                    className="text-ink-sub hover:text-ink"
                  >
                    <ArrowLeftIcon className="mr-1 size-4" aria-hidden /> Back
                  </Button>
                </div>

                {isDiscovering && (
                  <div className="p-6 text-center text-body text-ink-sub">
                    Finding Facebook Pages...
                  </div>
                )}
                {!isDiscovering && allPages.length === 0 && (
                  <>
                    {incompleteDiscoveryNote}
                    <div className="p-6 text-center text-body text-ink-sub">
                      No Facebook Pages were found on the selected accounts.
                    </div>
                  </>
                )}
                {!isDiscovering && allPages.length > 0 && (
                  <>
                    <div className="relative mb-6">
                      <SearchIcon
                        className="pointer-events-none absolute left-4 top-3.5 size-4 text-ink-dim"
                        aria-hidden
                      />
                      <Input
                        type="text"
                        value={pageSearchQuery}
                        onChange={(event) =>
                          setPageSearchQuery(event.target.value)
                        }
                        placeholder="Filter pages..."
                        aria-label="Filter pages"
                        className="border-line bg-canvas pl-11 shadow-none"
                      />
                    </div>
                    <div className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                      <span className="text-metadata text-ink-sub">
                        {allPages.length}{' '}
                        {allPages.length === 1 ? 'page found' : 'pages found'}{' '}
                        · {selectedPages.length} of {allPages.length} pages
                        selected
                      </span>
                      {selectablePages.length > 0 && (
                        <button
                          type="button"
                          aria-pressed={selectablePages.every((page) =>
                            selectedPageKeys.includes(
                              `${page.accountId}:${page.fbPageId}`
                            )
                          )}
                          onClick={toggleSelectAllPages}
                          className="inline-flex min-h-11 items-center px-2 text-metadata font-semibold text-link outline-none focus-visible:outline-2 focus-visible:outline-link"
                        >
                          {selectablePages.every((page) =>
                            selectedPageKeys.includes(
                              `${page.accountId}:${page.fbPageId}`
                            )
                          )
                            ? 'Deselect All'
                            : 'Select All'}
                        </button>
                      )}
                    </div>
                    {incompleteDiscoveryNote}
                    <div className="max-h-100 overflow-y-auto pr-2">
                      {filteredGroups.map((group) => (
                        <div key={group.accountId} className="mb-4">
                          <div className="mb-2 px-1 text-metadata font-semibold tracking-body text-ink-sub">
                            {group.accountName}
                          </div>
                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            {group.pages.map((page) => {
                              const key = `${page.accountId}:${page.fbPageId}`;
                              const checked = selectedPageKeys.includes(key);
                              const disabled = Boolean(page.disabledReason);
                              return (
                                <label
                                  key={key}
                                  className={cn(
                                    'flex items-start gap-3 rounded-xl border border-line bg-canvas p-3 transition-colors sm:p-4',
                                    checked && disabled === false && 'border-link/50 bg-link/10',
                                    disabled
                                      ? 'cursor-default opacity-60'
                                      : 'cursor-pointer hover:bg-hover'
                                  )}
                                >
                                  <Checkbox
                                    checked={checked}
                                    disabled={disabled}
                                    onCheckedChange={() => {
                                      if (!disabled) togglePage(key);
                                    }}
                                  />
                                  <Avatar
                                    name={page.pageName}
                                    pictureUrl={page.profilePictureUrl}
                                  />
                                  <div className="min-w-0 flex-1">
                                    <div className="truncate text-body font-semibold text-ink">
                                      {page.pageName}
                                    </div>
                                    <div className="mt-0.5 text-metadata text-ink-sub">
                                      {page.category || 'Facebook Page'}
                                      {page.followers !== null && (
                                        <>
                                          {' • '}
                                          {page.followers.toLocaleString(
                                            'en-US'
                                          )}{' '}
                                          followers
                                        </>
                                      )}
                                    </div>
                                    {disabled && page.disabledReason && (
                                      <div className="mt-1 text-metadata font-medium text-ink-dim">
                                        {page.disabledReason}
                                      </div>
                                    )}
                                  </div>
                                </label>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                    <div className="mt-6 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                      <Button
                        type="button"
                        variant="outline"
                        onClick={handleBackToAccounts}
                        className="w-full sm:w-auto"
                      >
                        Back
                      </Button>
                      <Button
                        type="button"
                        disabled={selectedPages.length === 0}
                        onClick={() => setView('composer')}
                        className="w-full sm:w-auto"
                      >
                        {selectedPages.length === 0
                          ? 'Continue'
                          : `Continue (${selectedPages.length} ${selectedPages.length === 1 ? 'page' : 'pages'})`}
                      </Button>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {view === 'composer' && (
        <div className="flex flex-col gap-8">
          {/* Active connection header, like old's sticky header. */}
          <div className="sticky top-0 z-40 -mx-4 border-b border-line bg-canvas/80 px-4 pb-3 pt-4 shadow-sm backdrop-blur-xl sm:-mx-6 sm:px-6 sm:pb-4 sm:pt-6">
            <div className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center sm:gap-0">
              <div className="flex min-w-0 items-center gap-4">
                <div className="flex shrink-0 items-center">
                  {selectedPages.slice(0, 3).map((page, index) => (
                    <div
                      key={`${page.accountId}:${page.fbPageId}`}
                      className={cn(index > 0 && '-ml-3')}
                    >
                      <Avatar
                        name={page.pageName}
                        pictureUrl={page.profilePictureUrl}
                      />
                    </div>
                  ))}
                  {selectedPages.length > 3 && (
                    <div className="-ml-3 flex size-9 shrink-0 items-center justify-center rounded-full border border-line bg-subtle text-metadata font-bold text-ink">
                      +{selectedPages.length - 3}
                    </div>
                  )}
                </div>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="truncate text-lg font-semibold leading-tight text-ink">
                      {selectedPages[0]?.pageName}
                      {selectedPages.length > 1 &&
                        ` + ${selectedPages.length - 1} more`}
                    </h2>
                    <span className="shrink-0 rounded-full border border-link/35 px-2 py-0.5 text-metadata font-semibold uppercase tracking-body text-link">
                      Selected
                    </span>
                  </div>
                  <p className="mt-0.5 truncate text-sm leading-tight text-ink-sub">
                    via {selectedAccountNames[0]}
                    {selectedAccountNames.length > 1 &&
                      ` + ${selectedAccountNames.length - 1} more`}
                  </p>
                </div>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isPublishing || isRetrying}
                onClick={() => setView('pages')}
                className="w-full shrink-0 rounded-full sm:w-auto"
              >
                Change selection
              </Button>
            </div>
          </div>

          {errorBanner}

          <div className="grid items-start gap-6 sm:gap-8 lg:grid-cols-3">
            {/* Composer panel */}
            <section className="rounded-3xl border border-line bg-subtle p-4 sm:p-8 lg:col-span-2">
              <div className="mb-6 flex items-center justify-between">
                <h2 className="text-xl font-semibold text-ink">Composer</h2>
              </div>

              <div className="space-y-6">
                <div className="space-y-3">
                  <p className="text-body font-medium text-ink">Post Type</p>
                  <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
                    {POST_TYPES.map((type) => {
                      const isActive = postType === type.id;
                      return (
                        <Button
                          key={type.id}
                          type="button"
                          variant="outline"
                          disabled={isPublishing || isUploadingTemp}
                          className={cn(
                            'h-11 min-w-0 flex-1',
                            isActive &&
                              'border-link/50 bg-link/10 text-link hover:bg-link/10 hover:text-link'
                          )}
                          onClick={() => handlePostTypeChange(type.id)}
                        >
                          {type.label}
                        </Button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <p className="text-body font-medium text-ink">Caption</p>
                    <span
                      className={cn(
                        'text-xs',
                        isOverLimit ? 'text-signal-critical' : 'text-ink-sub'
                      )}
                    >
                      {text.length.toLocaleString()} /{' '}
                      {limit.toLocaleString()}
                    </span>
                  </div>
                  <Textarea
                    value={text}
                    onChange={(event) => setText(event.target.value)}
                    rows={5}
                    disabled={isPublishing || isUploadingTemp}
                    className="resize-none rounded-xl bg-canvas"
                    placeholder="What's on your mind?"
                  />
                  {isOverLimit && (
                    <p className="text-metadata text-signal-critical">
                      Caption is over the {limit.toLocaleString()}-character
                      limit for {postType === 'reel' ? 'reels' : 'posts'}.
                    </p>
                  )}
                </div>

                {postType === 'carousel' && (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-body font-medium text-ink">
                        Photos{' '}
                        <span className="text-ink-sub">
                          · {carouselPhotos.length} / {CAROUSEL_MAX_PHOTOS}
                        </span>
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={
                            isUploadingTemp ||
                            isPublishing ||
                            carouselPhotos.length >= CAROUSEL_MAX_PHOTOS
                          }
                          onClick={() => setPickerOpen(true)}
                        >
                          Attach from Media Library
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={
                            isUploadingTemp ||
                            isPublishing ||
                            carouselPhotos.length >= CAROUSEL_MAX_PHOTOS
                          }
                          onClick={() => tempInputRef.current?.click()}
                        >
                          Upload from device
                        </Button>
                        <input
                          ref={tempInputRef}
                          type="file"
                          multiple
                          aria-label="Upload photos from device"
                          accept="image/jpeg,image/png,image/webp"
                          className="hidden"
                          onChange={(event) => {
                            const files = [...(event.target.files ?? [])];
                            event.target.value = '';
                            if (files.length > 0) {
                              void handleCarouselDeviceFiles(files);
                            }
                          }}
                        />
                      </div>
                    </div>
                    {carouselPhotos.length > 0 && (
                      <div
                        data-testid="carousel-photo-strip"
                        className="flex gap-2 overflow-x-auto pb-1"
                      >
                        {carouselPhotos.map((photo, index) => (
                          <div
                            key={photo.localId}
                            draggable={!isPublishing && !isUploadingTemp}
                            onDragStart={() => setDragIndex(index)}
                            onDragOver={(event) => event.preventDefault()}
                            onDrop={(event) => {
                              event.preventDefault();
                              if (dragIndex !== null) {
                                moveCarouselPhoto(dragIndex, index);
                              }
                              setDragIndex(null);
                            }}
                            onDragEnd={() => setDragIndex(null)}
                            className={cn(
                              'relative w-24 shrink-0 rounded-xl border border-line bg-canvas p-1.5',
                              dragIndex === index && 'opacity-50'
                            )}
                          >
                            <div className="relative h-20 w-full overflow-hidden rounded-lg border border-line">
                              <Image
                                src={photo.thumbnailUrl ?? photo.url}
                                alt={photo.name}
                                fill
                                className="object-cover"
                                unoptimized
                              />
                            </div>
                            <p className="mt-1 truncate text-metadata text-ink">
                              {photo.name}
                            </p>
                            <p className="text-metadata text-ink-sub">
                              {index + 1} ·{' '}
                              {photo.origin === 'library'
                                ? 'Media Library'
                                : 'Device'}
                              {(photo.fileSize ?? 0) > PHOTO_MAX_SIZE_BYTES
                                ? ' · over 30 MB'
                                : ''}
                            </p>
                            <div className="mt-1 flex items-center justify-between">
                              <span
                                aria-hidden
                                className="cursor-grab text-ink-dim"
                                title="Drag to reorder"
                              >
                                <GripVerticalIcon className="size-4" />
                              </span>
                              <span className="flex items-center">
                                <button
                                  type="button"
                                  aria-label={`Move ${photo.name} earlier`}
                                  disabled={index === 0 || isPublishing}
                                  onClick={() =>
                                    moveCarouselPhoto(index, index - 1)
                                  }
                                  className="rounded-sm p-1 text-ink-sub outline-none hover:text-ink focus-visible:outline-2 focus-visible:outline-link disabled:opacity-40"
                                >
                                  <ChevronLeftIcon className="size-4" aria-hidden />
                                </button>
                                <button
                                  type="button"
                                  aria-label={`Move ${photo.name} later`}
                                  disabled={
                                    index === carouselPhotos.length - 1 ||
                                    isPublishing
                                  }
                                  onClick={() =>
                                    moveCarouselPhoto(index, index + 1)
                                  }
                                  className="rounded-sm p-1 text-ink-sub outline-none hover:text-ink focus-visible:outline-2 focus-visible:outline-link disabled:opacity-40"
                                >
                                  <ChevronRightIcon className="size-4" aria-hidden />
                                </button>
                                <button
                                  type="button"
                                  aria-label={`Remove ${photo.name}`}
                                  disabled={isPublishing || isUploadingTemp}
                                  onClick={() =>
                                    removeCarouselPhoto(photo.localId)
                                  }
                                  className="rounded-sm p-1 text-ink-sub outline-none hover:text-signal-critical-on-tint focus-visible:outline-2 focus-visible:outline-link disabled:opacity-40"
                                >
                                  <XIcon className="size-4" aria-hidden />
                                </button>
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                    <p className="text-metadata leading-body text-ink-sub">
                      Drag photos to change the order — they publish in the
                      order shown. Add {CAROUSEL_MIN_PHOTOS} to{' '}
                      {CAROUSEL_MAX_PHOTOS} photos.
                    </p>
                    {carouselPhotos.length < CAROUSEL_MIN_PHOTOS && (
                      <p className="text-metadata leading-body text-ink-sub">
                        Add at least {CAROUSEL_MIN_PHOTOS} photos to publish
                        a carousel.
                      </p>
                    )}
                    {isUploadingTemp && (
                      <p className="text-body text-ink-sub">
                        Uploading photos...
                      </p>
                    )}
                  </div>
                )}

                {postType !== 'text' && postType !== 'carousel' && (
                  <div className="space-y-2">
                    <p className="text-body font-medium text-ink">Media File</p>
                    {!attached ? (
                      <div className="flex flex-col gap-2">
                        <div className="flex flex-wrap gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={isUploadingTemp || isPublishing}
                            onClick={() => setPickerOpen(true)}
                          >
                            Attach from Media Library
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={isUploadingTemp || isPublishing}
                            onClick={() => tempInputRef.current?.click()}
                          >
                            Upload from device
                          </Button>
                          <input
                            ref={tempInputRef}
                            type="file"
                            aria-label="Upload file from device"
                            accept={
                              postType === 'image'
                                ? 'image/jpeg,image/png,image/webp'
                                : 'video/mp4,video/quicktime,video/webm'
                            }
                            className="hidden"
                            onChange={(event) => {
                              const file = event.target.files?.[0];
                              event.target.value = '';
                              if (file) void handleTempFileSelect(file);
                            }}
                          />
                        </div>
                        {isUploadingTemp && (
                          <p className="text-body text-ink-sub">
                            Uploading file...
                          </p>
                        )}
                      </div>
                    ) : (
                      <div className="flex items-center gap-3 rounded-2xl border border-line bg-canvas p-3 sm:gap-4 sm:p-4">
                        {attached.mediaType === 'image' &&
                        (attached.thumbnailUrl || attached.url) ? (
                          <div className="relative h-14 w-14 shrink-0 overflow-hidden rounded-lg border border-line sm:h-16 sm:w-16">
                            <Image
                              src={attached.thumbnailUrl ?? attached.url}
                              alt={attached.name}
                              fill
                              className="object-cover"
                              unoptimized
                            />
                          </div>
                        ) : (
                          <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-lg border border-line bg-subtle text-metadata text-ink-sub sm:h-16 sm:w-16">
                            Video
                          </div>
                        )}
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-medium text-ink">
                            {attached.name}
                          </p>
                          <p className="text-xs text-ink-sub">
                            {attached.mediaType === 'image' ? 'Image' : 'Video'}
                            {attached.origin === 'library'
                              ? ' · from Media Library'
                              : ' · from your device'}
                          </p>
                          {isUploadingTemp && (
                            <p className="mt-1 text-xs text-ink-sub">
                              Uploading...
                            </p>
                          )}
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={isPublishing || isUploadingTemp}
                          onClick={removeAttachedMedia}
                          className="shrink-0 text-ink-sub hover:text-signal-critical-on-tint"
                        >
                          Remove
                        </Button>
                      </div>
                    )}
                  </div>
                )}

                {pickWarning &&
                  (postType === 'image' || postType === 'carousel') && (
                    <p
                      data-testid="publish-now-pick-warning"
                      className="rounded-sm border border-signal-critical/25 bg-signal-critical/10 px-3 py-2 text-body leading-body text-ink"
                    >
                      {pickWarning}
                    </p>
                  )}

                {(postType === 'image' || postType === 'carousel') && (
                  <div className="flex items-center justify-between gap-3">
                    <p className="text-body font-medium text-ink">
                      Label as AI-generated content
                    </p>
                    <Switch
                      checked={aiGeneratedLabel}
                      onCheckedChange={setAiGeneratedLabel}
                      disabled={isPublishing || isUploadingTemp}
                      aria-label="Label as AI-generated content"
                    />
                  </div>
                )}

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <p className="text-body font-medium text-ink">
                      First comment (optional)
                    </p>
                    <span
                      className={cn(
                        'text-xs',
                        isFirstCommentOverLimit
                          ? 'text-signal-critical'
                          : 'text-ink-sub'
                      )}
                    >
                      {firstComment.length.toLocaleString()} /{' '}
                      {FIRST_COMMENT_MAX_LENGTH.toLocaleString()}
                    </span>
                  </div>
                  <Input
                    value={firstComment}
                    onChange={(event) => setFirstComment(event.target.value)}
                    disabled={isPublishing || isUploadingTemp}
                    className="h-11 rounded-xl bg-canvas"
                    placeholder="Write a comment..."
                    aria-label="First comment (optional)"
                  />
                  <p className="text-metadata leading-body text-ink-sub">
                    The same comment will appear on every page this post
                    publishes to.
                  </p>
                </div>

                {alreadyPublishedSelectedPages.length > 0 && (
                  <p
                    data-testid="publish-now-already-published-note"
                    className="text-metadata leading-body text-ink-sub"
                  >
                    {alreadyPublishedSelectedPages.length === 1
                      ? 'Page already published in this run will not be published again.'
                      : 'Pages already published in this run will not be published again.'}
                  </p>
                )}
                <Button
                  type="button"
                  className="h-12 w-full rounded-xl text-base font-semibold"
                  disabled={
                    isPostEmpty ||
                    isOverLimit ||
                    isFirstCommentOverLimit ||
                    isPublishing ||
                    isUploadingTemp ||
                    allSelectedAlreadyPublished
                  }
                  onClick={() => void handlePublish()}
                >
                  {isPublishing ? (
                    <>
                      <Loader2 className="mr-2 size-5 animate-spin" aria-hidden />
                      Publishing...
                    </>
                  ) : (
                    <>
                      <SendIcon className="mr-2 size-5" aria-hidden />
                      Publish Now
                    </>
                  )}
                </Button>
              </div>
            </section>

            {/* Results panel */}
            <section className="flex max-h-200 flex-col overflow-hidden rounded-3xl border border-line bg-subtle lg:col-span-1">
              <div className="border-b border-line p-4 sm:p-5">
                <h2 className="text-lg font-semibold text-ink">
                  Publish results
                </h2>
                {hasRun && results.length > 0 && (
                  <p className="mt-1 text-metadata text-ink-sub">
                    {publishedCount} of {results.length}{' '}
                    {results.length === 1 ? 'page' : 'pages'} published
                  </p>
                )}
                {publishProgress && (
                  <p
                    data-testid="publish-now-batch-progress"
                    role="status"
                    className="mt-1 flex flex-wrap items-center gap-2 text-metadata leading-body text-ink-sub"
                  >
                    <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden />
                    <span>
                      {publishProgress.verb === 'Publishing'
                        ? 'Publishing to'
                        : 'Retrying'}{' '}
                      {publishProgress.pageCount}{' '}
                      {publishProgress.pageCount === 1 ? 'page' : 'pages'} —
                      batch {publishProgress.currentBatch} of{' '}
                      {publishProgress.totalBatches}
                    </span>
                  </p>
                )}
              </div>

              <div className="flex-1 overflow-y-auto p-3">
                {!hasRun && !publishProgress && (
                  <div className="flex h-40 flex-col items-center justify-center text-center">
                    <SendIcon
                      className="mb-2 size-8 text-ink-dim"
                      aria-hidden
                    />
                    <p className="text-sm text-ink-sub">
                      No results yet — publish to see per-page results here.
                    </p>
                  </div>
                )}

                {hasRun && (
                  <div className="space-y-3">
                    <p className="px-1 text-metadata leading-body text-ink-sub">
                      Starting over clears this result list.
                    </p>
                    {restrictedResults.length > 0 && (
                      <div className="rounded-sm border border-signal-critical/25 bg-signal-critical/10 px-3 py-2 text-body leading-body text-ink">
                        One or more accounts are restricted by Facebook.
                        Those pages cannot be published to until the
                        restriction is lifted in Facebook Account Status.
                        {retryableFailedCount === 0 &&
                          ' Retry is disabled — retrying will not work until the restriction is lifted.'}
                      </div>
                    )}
                    {results.map((result) => {
                      const published = result.status === 'published';
                      const restricted = isRestrictedResult(result);
                      const diagnosticParts: string[] = [];
                      if (!published) {
                        if (typeof result.graphCode === 'number') {
                          diagnosticParts.push(
                            `Facebook error #${result.graphCode}`
                          );
                        }
                        if (typeof result.graphSubcode === 'number') {
                          diagnosticParts.push(
                            `subcode ${result.graphSubcode}`
                          );
                        }
                        if (
                          typeof result.step === 'string' &&
                          result.step.length > 0
                        ) {
                          diagnosticParts.push(`step: ${result.step}`);
                        }
                        if (typeof result.httpStatus === 'number') {
                          diagnosticParts.push(`HTTP ${result.httpStatus}`);
                        }
                        if (
                          typeof result.fbtraceId === 'string' &&
                          result.fbtraceId.length > 0
                        ) {
                          diagnosticParts.push(`trace: ${result.fbtraceId}`);
                        }
                      }
                      return (
                        <div
                          key={`${result.accountId}:${result.fbPageId}`}
                          className="rounded-xl border border-line bg-canvas p-3 sm:p-4"
                        >
                          <div className="flex items-start gap-3 sm:gap-4">
                            <span
                              aria-hidden
                              className={cn(
                                'flex size-6 shrink-0 items-center justify-center rounded-full text-body font-bold text-neutral-white',
                                published
                                  ? 'bg-brand-emerald'
                                  : 'bg-brand-rose'
                              )}
                            >
                              {published ? '✓' : '×'}
                            </span>
                            {postType === 'carousel' &&
                              carouselPhotos[0] && (
                                <span className="relative block h-12 w-12 shrink-0 overflow-hidden rounded-lg border border-line">
                                  <Image
                                    src={
                                      carouselPhotos[0].thumbnailUrl ??
                                      carouselPhotos[0].url
                                    }
                                    alt={carouselPhotos[0].name}
                                    fill
                                    className="object-cover"
                                    unoptimized
                                  />
                                  <span className="absolute bottom-0.5 right-0.5 rounded-sm bg-canvas/90 px-1 text-metadata font-bold text-ink">
                                    ×
                                    {published &&
                                    typeof result.publishedPhotoCount ===
                                      'number'
                                      ? result.publishedPhotoCount
                                      : (result.requestedPhotoCount ??
                                        carouselPhotos.length)}
                                  </span>
                                </span>
                              )}
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-body font-semibold text-ink">
                                {result.pageName}
                              </div>
                              <div
                                className={cn(
                                  'mt-0.5',
                                  published
                                    ? 'text-metadata text-brand-emerald'
                                    : restricted
                                      ? 'text-body font-semibold text-signal-critical'
                                      : 'text-metadata text-signal-critical'
                                )}
                              >
                                {published
                                  ? 'Published'
                                  : (result.reason ?? 'Publishing failed.')}
                              </div>
                              {published &&
                                typeof result.publishedPhotoCount ===
                                  'number' &&
                                typeof result.requestedPhotoCount ===
                                  'number' &&
                                result.publishedPhotoCount <
                                  result.requestedPhotoCount && (
                                  <div className="mt-0.5 text-metadata leading-body text-signal-critical">
                                    Published with{' '}
                                    {result.publishedPhotoCount} of{' '}
                                    {result.requestedPhotoCount} photos
                                  </div>
                                )}
                              {published && result.aiLabelFailed && (
                                <div className="mt-0.5 text-metadata leading-body text-signal-critical">
                                  The AI-generated label could not be
                                  applied
                                  {result.aiLabelReason
                                    ? `: ${result.aiLabelReason}`
                                    : '.'}{' '}
                                  The post was published.
                                </div>
                              )}
                              {diagnosticParts.length > 0 && (
                                <div className="mt-0.5">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const key = `${result.accountId}:${result.fbPageId}`;
                                      setExpandedDetails((prev) => {
                                        const next = new Set(prev);
                                        if (next.has(key)) {
                                          next.delete(key);
                                        } else {
                                          next.add(key);
                                        }
                                        return next;
                                      });
                                    }}
                                    className="text-metadata font-semibold text-link outline-none focus-visible:outline-2 focus-visible:outline-link"
                                  >
                                    {expandedDetails.has(
                                      `${result.accountId}:${result.fbPageId}`
                                    )
                                      ? 'Hide details'
                                      : 'View details'}
                                  </button>
                                  {expandedDetails.has(
                                    `${result.accountId}:${result.fbPageId}`
                                  ) && (
                                    <div className="mt-0.5 break-all text-metadata text-ink-sub">
                                      {diagnosticParts.join(' · ')}
                                    </div>
                                  )}
                                </div>
                              )}
                              {published && result.firstCommentFailed && (
                                <div className="mt-1 text-metadata leading-body text-signal-critical">
                                  First comment could not be posted
                                  {result.firstCommentReason
                                    ? `: ${result.firstCommentReason}`
                                    : '.'}{' '}
                                  The post was published.{' '}
                                  <button
                                    type="button"
                                    disabled={retryingCommentKey !== null}
                                    onClick={() => void handleRetryComment(result)}
                                    className="font-semibold text-link outline-none focus-visible:outline-2 focus-visible:outline-brand-gold disabled:opacity-50"
                                  >
                                    {retryingCommentKey ===
                                    `${result.accountId}:${result.fbPageId}`
                                      ? 'Retrying comment…'
                                      : 'Retry comment'}
                                  </button>
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {hasRun && (
                <div className="flex flex-col gap-2 border-t border-line bg-canvas p-3">
                  {failedResults.length > 0 && (
                    <Button
                      type="button"
                      disabled={
                        isRetrying || isPublishing || retryableFailedCount === 0
                      }
                      onClick={() => void handleRetryFailedOnly()}
                    >
                      {isRetrying
                        ? 'Retrying...'
                        : retryableFailedCount > 0 &&
                            restrictedResults.length > 0
                          ? 'Retry non-restricted failures'
                          : 'Retry failed only'}
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="outline"
                    disabled={isPublishing || isRetrying}
                    onClick={handleStartOver}
                  >
                    Start over
                  </Button>
                </div>
              )}
            </section>
          </div>
        </div>
      )}

      <MediaLibraryPicker
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        subdomain={subdomain}
        pageName="Publish Now"
        mode={postType === 'carousel' ? 'multi' : 'single'}
        deviceUploads="staged"
        onSingleAttach={attachLibraryMedia}
        onMultiAttach={(media) => void attachCarouselMedia(media)}
        sessionKey={pickerSession}
      />
    </div>
  );
}
