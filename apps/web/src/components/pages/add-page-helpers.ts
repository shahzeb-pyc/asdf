/**
 * Add Page flow — pure helpers (spec 131 PR-131-2, spec §8.4
 * decomposition). Extracted verbatim from the former 1,233-line
 * add-page modal: the href builders, the account/page selection
 * computations, and the header/button copy computations. Names and
 * behaviour are preserved exactly — the parity suites
 * (tests/ui/inapp-schedule.test.tsx) import them (re-exported from
 * `add-page-modal.tsx`), and the flow components consume the same
 * functions.
 */
import { getAccountHealth } from '@/components/accounts/account-health';
import type { FacebookAccountItem } from '@/components/accounts/account-card';
import { ALL_POST_FORMATS } from './dedicated/posting-times/posting-time-utils';

export interface DiscoveredPageItem {
  fbPageId: string;
  pageName: string;
  profilePictureUrl?: string | null | undefined;
  category?: string | null | undefined;
  // Spec 346: null = unknown (Graph omitted followers_count).
  currentFollowers?: number | null | undefined;
  followersCount?: number | null | undefined;
  tasks?: string[] | undefined;
  isImported: boolean;
}

export type AddPageStep =
  | 'select-account'
  | 'select-pages'
  | 'select-timezone'
  | 'select-posting-times'
  | 'result';

/**
 * One posting time in the Add Page flow (steps 3–4). The shape mirrors
 * the server's ImportPostingTime: an HH:MM time plus the post types
 * that may go out at it. The same time + formats are applied to
 * every newly selected page — there is no per-page variant.
 */
export interface AddPagePostingTime {
  slotTime: string;
  allowedFormats: string[];
}

/**
 * Post-type ids, derived from the dedicated Posting Times canonical
 * list — never a second hand-maintained copy of it.
 */
export const ADD_PAGE_POST_FORMAT_IDS: readonly string[] =
  ALL_POST_FORMATS.map((format) => format.id);

/** At most one posting time per hour of the day, server and client. */
export const MAX_ADD_PAGE_POSTING_TIMES = 24;

const ADD_PAGE_DEFAULT_TIMES = [
  '09:00',
  '12:00',
  '17:30',
  '20:00',
] as const;

/** A fresh posting time with every post type selected, as approved. */
export function createAddPagePostingTime(
  slotTime = '09:00'
): AddPagePostingTime {
  return {
    slotTime,
    allowedFormats: [...ADD_PAGE_POST_FORMAT_IDS],
  };
}

/**
 * Post-type ids re-sorted into the canonical
 * Reels/Photos/Videos/Stories/Text order, so deselecting then
 * reselecting a type never scrambles the stored order. Unknown ids
 * (none are produced by the UI) keep their relative order at the end.
 */
export function sortAddPageFormats(formats: string[]): string[] {
  const order = new Map(
    ALL_POST_FORMATS.map((format, index) => [format.id, index])
  );
  const orderOf = (id: string) => order.get(id) ?? ALL_POST_FORMATS.length;
  const seen = new Set<string>();
  const unique = formats.filter((format) => {
    if (seen.has(format)) return false;
    seen.add(format);
    return true;
  });
  return unique.sort((a, b) => orderOf(a) - orderOf(b));
}

/** HH:MM, 24-hour clock — shared by validation and free-time search. */
const ADD_PAGE_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * The next genuinely free time for a new row, or null when none of
 * the candidate slots is free. Candidates, in order: the four
 * defaults, then hourly steps forward from the latest used time
 * (wrapping past midnight, same minutes), then half-hour steps, then
 * every remaining :00/:30 slot of the day. A fresh row must never
 * start as a duplicate — duplicates are rejected by the import
 * boundary and would leave Add disabled.
 */
export function findFreeAddPagePostingTime(
  existing: AddPagePostingTime[]
): AddPagePostingTime | null {
  // Only well-formed times count: a cleared or malformed row must
  // never steer the candidate arithmetic into an invalid time.
  const validTimes = existing
    .map((time) => time.slotTime)
    .filter((slotTime) => ADD_PAGE_TIME_PATTERN.test(slotTime));
  const used = new Set(validTimes);
  const candidates: string[] = [...ADD_PAGE_DEFAULT_TIMES];
  // Latest used time of day: validTimes are all HH:MM, so the
  // lexicographic maximum is the latest time. '09:00' is the
  // fallback when nothing valid is set yet, so latestHour and
  // latestMinute below are always well-formed.
  let latest = '09:00';
  for (const slotTime of validTimes) {
    if (slotTime > latest) latest = slotTime;
  }
  const latestHour = Number.parseInt(latest.slice(0, 2), 10);
  const latestMinute = latest.slice(3, 5);
  const pad = (n: number) => String(n).padStart(2, '0');
  for (let step = 1; step <= 24; step += 1) {
    candidates.push(`${pad((latestHour + step) % 24)}:${latestMinute}`);
  }
  for (let step = 1; step <= 24; step += 1) {
    const minute = latestMinute === '30' ? '00' : '30';
    candidates.push(`${pad((latestHour + step) % 24)}:${minute}`);
  }
  for (let hour = 0; hour < 24; hour += 1) {
    candidates.push(`${pad(hour)}:00`, `${pad(hour)}:30`);
  }
  for (const candidate of candidates) {
    if (!used.has(candidate)) {
      return createAddPagePostingTime(candidate);
    }
  }
  return null;
}

/**
 * The default time for a newly added row: the first free candidate
 * from findFreeAddPagePostingTime. Callers that gate the button
 * should use canAddAnotherPostingTime instead; this fallback only
 * exists for callers that must produce a row unconditionally, and
 * the Add gate will still block a duplicate row from being sent.
 */
export function nextAddPagePostingTime(
  existing: AddPagePostingTime[]
): AddPagePostingTime {
  return findFreeAddPagePostingTime(existing) ?? createAddPagePostingTime();
}

/** Whether another row can be added: under the cap and a free slot. */
export function canAddAnotherPostingTime(
  existing: AddPagePostingTime[]
): boolean {
  return (
    existing.length < MAX_ADD_PAGE_POSTING_TIMES &&
    findFreeAddPagePostingTime(existing) !== null
  );
}

export function isValidAddPagePostingTime(
  postingTime: AddPagePostingTime
): boolean {
  return (
    ADD_PAGE_TIME_PATTERN.test(postingTime.slotTime) &&
    postingTime.allowedFormats.length > 0
  );
}

/**
 * The Step 4 Add gate: a timezone must be picked, at least one
 * posting time must exist, every time must be valid, and no two
 * times may share the same clock time.
 */
export function isAddPageScheduleValid(
  timezone: string | null,
  postingTimes: AddPagePostingTime[]
): boolean {
  if (
    !timezone ||
    postingTimes.length === 0 ||
    postingTimes.length > MAX_ADD_PAGE_POSTING_TIMES
  ) {
    return false;
  }
  if (!postingTimes.every(isValidAddPagePostingTime)) {
    return false;
  }
  const times = postingTimes.map((time) => time.slotTime);
  return new Set(times).size === times.length;
}

export function buildAccountsHref(subdomain: string): string {
  return `/tenant/${subdomain}/accounts`;
}

export function buildSettingsFacebookHref(subdomain: string): string {
  return `/tenant/${subdomain}/settings?tab=byoc`;
}

export function getActiveAccounts(
  accounts: FacebookAccountItem[]
): FacebookAccountItem[] {
  return accounts.filter((acc) => getAccountHealth(acc) === 'connected');
}

export function getExpiredAccounts(
  accounts: FacebookAccountItem[]
): FacebookAccountItem[] {
  return accounts.filter((acc) => getAccountHealth(acc) === 'expired');
}

/**
 * K9: error-health accounts (wire disconnected — neither connected
 * nor expired) used to vanish from Add Page entirely, because only
 * the connected and expired lists were rendered. They are listed
 * separately with the same reconnect recovery as expired accounts.
 */
/* ------------------------------------------------------------------ */
/* Bulk flow (spec 342)                                                */
/* ------------------------------------------------------------------ */

/** One discovered page row in the combined step-2 list. */
export interface BulkDiscoveredPageRow {
  key: string;
  accountId: string;
  accountName: string;
  fbPageId: string;
  pageName: string;
  profilePictureUrl: string | null;
  category: string | null;
  // Spec 347: null = unknown (Graph omitted followers_count);
  // never coerced to 0. Real 0 stays 0.
  followers: number | null;
  isImported: boolean;
}

export type AddPagePageSort = 'Default order' | 'Highest first' | 'Lowest first';

export const ADD_PAGE_PAGE_SORT_OPTIONS: readonly AddPagePageSort[] = [
  'Default order',
  'Highest first',
  'Lowest first',
];

export function bulkPageKey(accountId: string, fbPageId: string): string {
  return `${accountId}:${fbPageId}`;
}

export function toBulkRows(
  account: FacebookAccountItem,
  pages: DiscoveredPageItem[]
): BulkDiscoveredPageRow[] {
  return pages.map((page) => ({
    key: bulkPageKey(account.id, page.fbPageId),
    accountId: account.id,
    accountName: account.displayName,
    fbPageId: page.fbPageId,
    pageName: page.pageName,
    profilePictureUrl: page.profilePictureUrl ?? null,
    category: page.category ?? null,
    followers: page.currentFollowers ?? page.followersCount ?? null,
    isImported: page.isImported,
  }));
}

export function filterBulkRows(
  rows: BulkDiscoveredPageRow[],
  query: string
): BulkDiscoveredPageRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter(
    (row) =>
      row.pageName.toLowerCase().includes(q) ||
      row.accountName.toLowerCase().includes(q) ||
      Boolean(row.category?.toLowerCase().includes(q))
  );
}

export function sortBulkRows(
  rows: BulkDiscoveredPageRow[],
  sort: AddPagePageSort
): BulkDiscoveredPageRow[] {
  if (sort === 'Default order') return rows;
  const direction = sort === 'Highest first' ? -1 : 1;
  // Spec 347: unknown followers sort last in both directions —
  // unknown is neither 0 nor infinity. Known values order among
  // themselves; original position breaks ties (stable).
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      const af = a.row.followers;
      const bf = b.row.followers;
      if (af === null && bf === null) return a.index - b.index;
      if (af === null) return 1;
      if (bf === null) return -1;
      const byFollowers = direction * (af - bf);
      return byFollowers !== 0 ? byFollowers : a.index - b.index;
    })
    .map(({ row }) => row);
}

export function getSelectableBulkKeys(
  rows: BulkDiscoveredPageRow[]
): string[] {
  return rows.filter((row) => !row.isImported).map((row) => row.key);
}

export function toggleSelectAllBulkKeys(
  rows: BulkDiscoveredPageRow[],
  currentSelectedKeys: string[]
): string[] {
  const selectable = getSelectableBulkKeys(rows);
  if (selectable.length === 0) return [];
  const current = new Set(currentSelectedKeys);
  return selectable.every((key) => current.has(key)) ? [] : selectable;
}

export interface AddPageCapState {
  selected: number;
  remaining: number | null;
  overBy: number;
  overCap: boolean;
}

export function addPageCapState(
  selected: number,
  remaining: number | null
): AddPageCapState {
  const overBy = remaining === null ? 0 : Math.max(0, selected - remaining);
  return { selected, remaining, overBy, overCap: overBy > 0 };
}

export interface AddPageImportGroup {
  accountId: string;
  accountName: string;
  fbPageIds: string[];
  pageKeys: string[];
  postingTimes: AddPagePostingTime[];
}

/**
 * Groups selected rows into import calls: one call per
 * (account, identical schedule). Shared mode is one schedule for
 * every row, so it is one call per account; per-page rows with the
 * same times on the same account still share a call.
 */
export function groupAddPageImports(
  selectedRows: BulkDiscoveredPageRow[],
  scheduleForKey: (key: string) => AddPagePostingTime[]
): AddPageImportGroup[] {
  const groups = new Map<string, AddPageImportGroup>();
  for (const row of selectedRows) {
    const postingTimes = scheduleForKey(row.key);
    const groupKey = `${row.accountId}|${JSON.stringify(postingTimes)}`;
    const existing = groups.get(groupKey);
    if (existing) {
      existing.fbPageIds.push(row.fbPageId);
      existing.pageKeys.push(row.key);
    } else {
      groups.set(groupKey, {
        accountId: row.accountId,
        accountName: row.accountName,
        fbPageIds: [row.fbPageId],
        pageKeys: [row.key],
        postingTimes,
      });
    }
  }
  return [...groups.values()];
}

/** Runs tasks with bounded concurrency, preserving input order. */
export async function runBounded<T, R>(
  items: T[],
  concurrency: number,
  task: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(concurrency, items.length)) },
    async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await task(items[index]!, index);
      }
    }
  );
  await Promise.all(workers);
  return results;
}

export function filterDiscoveredPages(
  pages: DiscoveredPageItem[],
  query: string
): DiscoveredPageItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return pages;
  return pages.filter(
    (p) =>
      p.pageName.toLowerCase().includes(q) ||
      Boolean(p.category?.toLowerCase().includes(q))
  );
}
