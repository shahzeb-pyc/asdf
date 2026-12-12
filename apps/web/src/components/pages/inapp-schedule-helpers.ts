/**
 * In-App Schedule list — pure helpers (spec 131 PR-131-2, spec §8.4 decomposition).
 *
 * Extracted verbatim from the former 844-line in-app-schedule route: the
 * attention-first sorting and the search/status/account filtering.
 * Names and behaviour are
 * preserved exactly — the parity suites (tests/ui/inapp-schedule.test.tsx)
 * import them from here, and the In-App Schedule shell consumes the same
 * functions, so ordering and filtering can never
 * drift between the route and its tests.
 */
import {
  isPageNeedsAttention,
  type FacebookPageItem,
} from '@/components/pages/page-card';

export type PageStatusFilter = 'all' | 'active' | 'needs_attention' | 'paused';

/**
 * Spec 321: hub sort — the ADU sort dropdown's options, with
 * Schedule's attention-first order as the default. The VALUE is the
 * wire slug the server validates (unknown slugs fail closed to
 * 'attention' in pages.ts); the LABEL is what the user reads. The
 * default is listed first so a user can always return to it — the
 * four ADU options alone would make attention-first a one-way door
 * once another sort is picked.
 */
export type PageSort =
  | 'attention'
  | 'newest'
  | 'most_followers'
  | 'most_gained'
  | 'least_followers';

export const PAGE_SORT_OPTIONS: Array<{ value: PageSort; label: string }> = [
  { value: 'attention', label: 'Attention First' },
  { value: 'newest', label: 'Newest First' },
  { value: 'most_followers', label: 'Most Followers' },
  { value: 'most_gained', label: 'Most Followers Gained' },
  { value: 'least_followers', label: 'Least Followers' },
];

function getStatusSortRank(status: FacebookPageItem['status']): number {
  if (isPageNeedsAttention(status)) return 0;
  if (status === 'paused') return 1;
  if (status === 'active') return 2;
  return 3;
}

export function sortPagesAttentionFirst(
  items: FacebookPageItem[]
): FacebookPageItem[] {
  return [...items].sort((a, b) => {
    const rankDiff = getStatusSortRank(a.status) - getStatusSortRank(b.status);
    if (rankDiff !== 0) {
      return rankDiff;
    }
    const aTime = Date.parse(a.createdAt) || 0;
    const bTime = Date.parse(b.createdAt) || 0;
    return bTime - aTime;
  });
}

export function filterPagesList(
  items: FacebookPageItem[],
  searchQuery: string,
  statusFilter: PageStatusFilter = 'all',
  accountFilter = 'all',
  // Spec 155: exact wire-status narrowing from the status-detail
  // Select. Combined with (never instead of) the tab filter.
  statusDetail: string | null = null
): FacebookPageItem[] {
  const normalizedQuery = searchQuery.trim().toLowerCase();
  return items.filter((page) => {
    const matchesSearch =
      normalizedQuery.length === 0 ||
      page.pageName.toLowerCase().includes(normalizedQuery) ||
      (page.category ?? '').toLowerCase().includes(normalizedQuery);

    let matchesStatus = true;
    if (statusFilter === 'active') {
      matchesStatus = page.status === 'active';
    } else if (statusFilter === 'needs_attention') {
      matchesStatus = isPageNeedsAttention(page.status);
    } else if (statusFilter === 'paused') {
      matchesStatus = page.status === 'paused';
    }
    if (statusDetail) {
      matchesStatus = matchesStatus && page.status === statusDetail;
    }

    const matchesAccount =
      !accountFilter ||
      accountFilter === 'all' ||
      page.accountDisplayName === accountFilter ||
      page.facebookAccountId === accountFilter;

    return matchesSearch && matchesStatus && matchesAccount;
  });
}

