/**
 * @file pages.test.tsx
 * @description Comprehensive UI & behavioral tests for Spec 032:
 * Dedicated Facebook Pages Management Section, Follower Growth Tracking & Two-Step Page Import.
 *
 * Spec 131 PR-131-2 named modifications (spec §8.4/§8.7):
 * (1) imports follow the decomposition — the route is now a server
 *     component + `InAppScheduleShell` island, helpers live in
 *     `components/pages/inapp-schedule-helpers`, the toolbar in
 *     `components/pages/inapp-schedule-toolbar`; shell renders seed the React
 *     Query cache directly (the server route's dehydration shape).
 * (2) PageCard style assertions that pinned inline styles / PALETTE
 *     hexes now pin the token classes that carry the same values
 *     (zero inline styles in the rebuild); the colour/ring helper
 *     functions themselves are unchanged and still pinned directly.
 * (3) The function-call tree probes for click/fetch behaviour
 *     (Reconnect routing, Go-to-Accounts, discover, import) moved to
 *     live behavioural tests in tests/ui/pages-behaviour.test.tsx —
 *     the decomposed step components no longer expose those handlers
 *     in the modal's element tree.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { THEME, DARK_THEME, LIGHT_THEME } from '@/lib/theme';
import {
  PageCard,
  computeFollowersGained,
  formatFollowersGained,
  formatAddedDate,
  formatPageIdSuffix,
  getPageStatusLabel,
  getPageStatusMarkKind,
  isPageNeedsAttention,
  type FacebookPageItem,
} from '@/components/pages/page-card';
import { InAppScheduleEmptyState } from '@/components/pages/inapp-schedule-empty-state';
import {
  AddPageModal,
  buildAccountsHref,
  buildSettingsFacebookHref,
  getActiveAccounts,
  getExpiredAccounts,
  getSelectablePageIds,
  toggleSelectAllPages,
  type DiscoveredPageItem,
} from '@/components/pages/add-page-modal';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { InAppScheduleShell } from '@/app/tenant/[subdomain]/inapp-schedule/inapp-schedule-shell';
import { InAppScheduleScaleToolbar } from '@/components/pages/inapp-schedule-toolbar';
import {
  filterPagesList,
  sortPagesAttentionFirst,
} from '@/components/pages/inapp-schedule-helpers';
import { queryKeys } from '@/lib/data/query-keys';
import { SCHEDULE_HUB_PAGE_SIZE } from '@/lib/server/pagination';
// Spec 131 PR-131-3 (named update, §8.1 server-first): the [pageId]
// route is now a server component; the client frame it composes lives
// in page-section-shell.tsx — the same split PR-131-2 used for the
// pages list (page.tsx server + pages-shell.tsx client).
import TenantDedicatedPageView from '@/app/tenant/[subdomain]/inapp-schedule/[pageId]/page-section-shell';
import type { FacebookAccountItem } from '@/components/accounts/account-card';
import { render } from '../components/setup';
import {
  render as renderBehavioural,
  screen,
} from '@testing-library/react';

const mockPush = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockPush,
    replace: vi.fn(),
  }),
  useParams: () => ({
    subdomain: 'acme',
    pageId: 'page-uuid-1',
  }),
  // InAppScheduleShell reads ?account= via useSearchParams; these suites
  // render without a URL, so the param is empty by default.
  // The shell also reads the initial ?page= from the URL (pagination).
  useSearchParams: () => new URLSearchParams(),
}));

/**
 * Helper to execute a functional component inside React's server render dispatcher
 * and recursively locate elements by `data-testid` so real event handlers
 * (`onClick`, `onKeyDown`, `onChange`) can be invoked directly.
 */
function findElementByTestId(
  node: React.ReactNode,
  testId: string
): React.ReactElement<Record<string, any>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElementByTestId(child, testId);
      if (found) return found;
    }
    return null;
  }
  if (React.isValidElement(node)) {
    const props = node.props as Record<string, any>;
    if (props['data-testid'] === testId) {
      return node as React.ReactElement<Record<string, any>>;
    }
    if (props.children) {
      return findElementByTestId(props.children, testId);
    }
  }
  return null;
}

function renderAndCaptureTree(
  renderFn: () => React.ReactElement
): React.ReactElement {
  let tree: React.ReactElement | null = null;
  function CaptureWrapper() {
    tree = renderFn();
    return tree;
  }
  // PR-131-3: captured components may read through React Query (the
  // dedicated section frame does) — a provider must sit above the
  // capture wrapper, whose hooks attach to the wrapper itself.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <CaptureWrapper />
    </QueryClientProvider>
  );
  if (!tree) {
    throw new Error('Failed to capture React element tree');
  }
  return tree;
}

/**
 * Render the Pages shell the way the server route delivers it: the
 * initial pages/accounts are seeded into the React Query cache under
 * the factory keys (the dehydrated shape), so the shell renders its
 * loaded state synchronously.
 */
function renderInAppScheduleShell({
  pages,
  accounts,
}: {
  pages: FacebookPageItem[];
  accounts: FacebookAccountItem[];
}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const tenant = queryKeys.tenant('acme');
  // The shell queries the paginated keys (page 1, default filters);
  // seeding the bare list keys no longer reaches it.
  queryClient.setQueryData(
    tenant.pages.listPage({
      page: 1,
      limit: SCHEDULE_HUB_PAGE_SIZE,
      search: '',
      status: 'all',
      account: 'all',
      sort: 'attention',
    }),
    {
      pages,
      total: pages.length,
      page: 1,
      limit: SCHEDULE_HUB_PAGE_SIZE,
      totalPages: pages.length === 0 ? 0 : 1,
    }
  );
  // Spec 321: the shell also reads the hub stats (own key, own
  // fetch). Seed them from the same pages so the stats row renders
  // synchronously, the way the server route delivers it.
  queryClient.setQueryData(tenant.pages.stats, {
    stats: {
      totalPages: pages.length,
      activePages: pages.filter((p) => p.status === 'active').length,
      followersGained: pages.reduce(
        (sum, p) => sum + Math.max(p.followersGained ?? 0, 0),
        0
      ),
      totalFollowers: pages.reduce(
        (sum, p) => sum + (p.currentFollowers ?? 0),
        0
      ),
    },
  });
  // R16: the pages shell reads the complete accounts set
  // (listAll), not page 1 of the paginated accounts view.
  queryClient.setQueryData(tenant.accounts.listAll, {
    accounts,
    total: accounts.length,
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <InAppScheduleShell subdomain="acme" />
    </QueryClientProvider>
  );
}

// The shells under test render the feature-cap hook, which reads the
// shared entitlement. In the app the tenant shell provides it; these
// standalone shell tests do not mount that shell, so the hook reads
// the neutral unproven state (cap renders nothing) instead of
// throwing for a missing provider. The real provider path is covered
// by the feature-cap tests.
vi.mock('@/components/billing/entitlement-provider', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useSharedEntitlement: () => ({
      entitlement: null,
      isProven: false,
      isLoading: false,
      isUnproven: true,
      refetch: async () => undefined,
    }),
  };
});

describe('Facebook Pages UI Suite (Spec 032)', () => {
  beforeEach(() => {
    mockPush.mockReset();
    vi.restoreAllMocks();
  });

  const baseActivePage: FacebookPageItem = {
    id: 'page-uuid-1',
    facebookAccountId: 'acc-1',
    accountDisplayName: 'Sarah Connor',
    fbPageId: 'fb_page_101',
    pageName: 'Cyberdyne Reels',
    profilePictureUrl: 'https://graph.facebook.com/v26.0/p101/picture',
    category: 'Science and Tech',
    startingFollowers: 10000,
    currentFollowers: 11200,
    followersGained: 1200,
    status: 'active',
    tasks: ['CREATE_CONTENT', 'MANAGE'],
    createdAt: '2026-10-05T12:00:00.000Z',
  };

  const zeroGrowthPage: FacebookPageItem = {
    ...baseActivePage,
    id: 'page-uuid-zero',
    fbPageId: 'fb_page_102',
    pageName: 'Steady Daily Clips',
    profilePictureUrl: null,
    startingFollowers: 5400,
    currentFollowers: 5400,
    followersGained: 0,
  };

  const negativeGrowthPage: FacebookPageItem = {
    ...baseActivePage,
    id: 'page-uuid-neg',
    fbPageId: 'fb_page_103',
    pageName: 'Resistance Archives',
    startingFollowers: 8000,
    currentFollowers: 7650,
    followersGained: -350,
    status: 'paused',
  };

  const sampleActiveAccount: FacebookAccountItem = {
    id: 'acc-1',
    fbAccountId: 'fb_user_1',
    displayName: 'Sarah Connor',
    profilePictureUrl: 'https://graph.facebook.com/v26.0/u1/picture',
    status: 'active',
    connectedPagesCount: 2,
    createdAt: '2026-10-01T00:00:00.000Z',
  };

  const sampleExpiredAccount: FacebookAccountItem = {
    id: 'acc-expired',
    fbAccountId: 'fb_user_2',
    displayName: 'John Doe',
    profilePictureUrl: null,
    status: 'expired',
    connectedPagesCount: 1,
    createdAt: '2026-09-15T00:00:00.000Z',
  };

  describe('PageCard Component', () => {
    it('renders avatar, page name, category, currentFollowers, positive followersGained (+1,200), parent account name, and Active status', () => {
      const { hasText, hasAttribute, html } = render(
        <PageCard page={baseActivePage} subdomain="acme" />
      );

      expect(hasAttribute('data-testid', 'page-card-page-uuid-1')).toBe(true);
      expect(hasAttribute('data-testid', 'page-avatar-img')).toBe(true);
      expect(hasAttribute('data-testid', 'page-name')).toBe(true);
      expect(hasText('Cyberdyne Reels')).toBe(true);
      expect(hasAttribute('data-testid', 'page-category')).toBe(true);
      expect(hasText('Science and Tech')).toBe(true);
      expect(hasAttribute('data-testid', 'page-current-followers')).toBe(true);
      expect(hasText('11,200')).toBe(true);
      expect(hasAttribute('data-testid', 'page-followers-gained')).toBe(true);
      expect(hasText('+1,200 gained')).toBe(true);
      expect(hasAttribute('data-testid', 'page-parent-account')).toBe(true);
      expect(hasText('Account: Sarah Connor')).toBe(true);
      expect(hasAttribute('data-testid', 'page-status')).toBe(true);
      expect(hasText('Active')).toBe(true);
      // Accounts-style mark: tick icon + signal text, no dot (no bg-signal dot span)
      expect(html).toContain('text-signal-operational');
      expect(html).toContain('data-icon="check"');
      expect(html).not.toContain('bg-signal-operational');
      expect(hasAttribute('data-testid', 'page-attention-banner')).toBe(false);
      // Final card spec: Added date from createdAt, no Page ID line
      expect(hasAttribute('data-testid', 'page-added-line')).toBe(true);
      expect(hasText('Added 5 Oct 2026')).toBe(true);
      expect(formatAddedDate('2026-10-05T12:00:00.000Z')).toBe('5 Oct 2026');
      expect(hasAttribute('data-testid', 'page-id-line')).toBe(false);
    });

    it('does NOT render a Page ID line on the card (final card spec) — the helper survives for other surfaces only', () => {
      expect(formatPageIdSuffix('61594571856866')).toBe('…856866');
      expect(formatPageIdSuffix('123')).toBe('123');
      expect(formatPageIdSuffix('')).toBe('');

      const first = render(
        <PageCard
          page={{
            ...baseActivePage,
            id: 'page-dup-1',
            pageName: 'Sunnie James',
            fbPageId: '111111222222',
            category: 'Model',
            currentFollowers: 0,
            followersGained: 0,
          }}
          subdomain="acme"
        />
      );
      const second = render(
        <PageCard
          page={{
            ...baseActivePage,
            id: 'page-dup-2',
            pageName: 'Sunnie James',
            fbPageId: '999999333333',
            category: 'Model',
            currentFollowers: 0,
            followersGained: 0,
          }}
          subdomain="acme"
        />
      );

      expect(first.hasAttribute('data-testid', 'page-id-line')).toBe(false);
      expect(first.hasText('Page ID')).toBe(false);
      expect(second.hasText('Page ID')).toBe(false);
    });

    it('renders identity lines in order (name → Added → followers/category → Facebook link row) with link left and gained right', () => {
      const { html } = render(
        <PageCard page={baseActivePage} subdomain="acme" />
      );
      const nameIdx = html.indexOf('Cyberdyne Reels');
      const addedIdx = html.indexOf('Added 5 Oct 2026');
      const followersIdx = html.indexOf('11,200');
      const linkIdx = html.indexOf('Facebook');
      const gainedIdx = html.indexOf('+1,200 gained');
      expect(nameIdx).toBeGreaterThan(-1);
      expect(addedIdx).toBeGreaterThan(nameIdx);
      expect(followersIdx).toBeGreaterThan(addedIdx);
      expect(linkIdx).toBeGreaterThan(followersIdx);
      expect(gainedIdx).toBeGreaterThan(linkIdx);

      const tree = renderAndCaptureTree(() =>
        PageCard({ page: baseActivePage, subdomain: 'acme' })
      );
      const linkEl = findElementByTestId(tree, 'page-facebook-link');
      expect(linkEl).not.toBeNull();
      expect(linkEl?.props.href).toBe('https://facebook.com/fb_page_101');
      expect(linkEl?.props.target).toBe('_blank');
      expect(linkEl?.props.rel).toBe('noopener noreferrer');
      // Clicking the link stops propagation so the card does not navigate
      const stopPropagation = vi.fn();
      linkEl?.props.onClick({ stopPropagation });
      expect(stopPropagation).toHaveBeenCalledTimes(1);
      // Keyboard activation from the link is ignored by the card handler
      const selectedPaths: string[] = [];
      const cardTree = renderAndCaptureTree(() =>
        PageCard({
          page: baseActivePage,
          subdomain: 'acme',
          onSelectPage: (p) => selectedPaths.push(p.id),
        })
      );
      const cardEl = findElementByTestId(cardTree, 'page-card-page-uuid-1');
      const linkTarget = { closest: () => ({}) };
      cardEl?.props.onKeyDown({
        key: 'Enter',
        preventDefault: vi.fn(),
        target: linkTarget,
      });
      expect(selectedPaths).toHaveLength(0);

      // Corner fix: no forced card height, no pinned footer — the divider
      // follows the content directly, so no dead space opens up.
      expect(html).toContain('page-card-arrow');
      expect(html).not.toContain('min-h-38');
      expect(html).not.toContain('mt-auto');
      // Link row is a full-width sibling of the top section (not nested
      // in the identity column), so gained sits flush right at the card
      // edge: the row's class carries justify-between. The link itself
      // must NOT stretch (no flex-1) — it is only as wide as its visible
      // text, so only the text itself is clickable as the Facebook link.
      const linkRowEl = findElementByTestId(tree, 'page-facebook-link-row');
      expect(linkRowEl).not.toBeNull();
      expect(linkRowEl?.props.className).toContain('justify-between');
      expect(linkEl?.props.className).not.toContain('flex-1');
      expect(linkEl?.props.className).toContain('shrink-0');
      const followersEl = findElementByTestId(tree, 'page-current-followers');
      expect(followersEl).not.toBeNull();
      // Followers number stays page-body size (text-body) and bold —
      // the name is title size now (text-lg, spec 189); the rest of
      // the followers line stays muted at metadata size.
      expect(followersEl?.props.className).toContain('text-body');
      expect(followersEl?.props.className).toContain('font-bold');
      expect(followersEl?.props.className).not.toContain('text-brand-gold');
    });

    it('falls back to monogram initials when profilePictureUrl is missing or image errors (forceAvatarError)', () => {
      const noAvatarRender = render(
        <PageCard page={zeroGrowthPage} subdomain="acme" />
      );
      expect(noAvatarRender.hasAttribute('data-testid', 'page-avatar-initials')).toBe(true);
      expect(noAvatarRender.hasText('SD')).toBe(true);

      const errorAvatarRender = render(
        <PageCard
          page={baseActivePage}
          subdomain="acme"
          forceAvatarError={true}
        />
      );
      expect(errorAvatarRender.hasAttribute('data-testid', 'page-avatar-initials')).toBe(true);
      expect(errorAvatarRender.hasAttribute('data-testid', 'page-avatar-img')).toBe(false);
      expect(errorAvatarRender.hasText('CR')).toBe(true);
    });

    it('renders the 56px avatar and title-scale name (spec 189 — ADU profile treatment)', () => {
      // Avatar image: 56px with the status ring; initials fallback
      // scales up with it. The name is a proper title, and the header
      // vertically centres the identity against the bigger avatar.
      const first = renderBehavioural(
        <PageCard page={baseActivePage} subdomain="acme" />
      );
      const img = screen.getByTestId('page-avatar-img');
      expect(img.getAttribute('width')).toBe('56');
      expect(img.getAttribute('height')).toBe('56');
      expect(img.className).toContain('size-14');
      expect(screen.queryByTestId('page-avatar-initials')).toBeNull();
      const name = screen.getByTestId('page-name');
      expect(name.className).toContain('text-lg');
      expect(name.className).toContain('font-bold');
      expect(name.className).toContain('leading-heading');
      expect(name.parentElement?.parentElement?.className).toContain('items-center');
      first.unmount();

      renderBehavioural(
        <PageCard page={zeroGrowthPage} subdomain="acme" />
      );
      const initials = screen.getByTestId('page-avatar-initials');
      expect(initials.className).toContain('size-14');
      expect(initials.className).toContain('text-xl');
      expect(screen.queryByTestId('page-avatar-img')).toBeNull();
    });

    it('hides the followers-gained line when growth is zero or negative (Spec 102, spec 321)', () => {
      const zeroRender = render(
        <PageCard page={zeroGrowthPage} subdomain="acme" />
      );
      expect(zeroRender.hasText('5,400')).toBe(true);
      expect(zeroRender.hasAttribute('data-testid', 'page-followers-gained')).toBe(false);

      // The helpers still compute and format the negative value
      // (the detail page uses them); only the hub card hides it —
      // spec 321 Q7, like the ADU card: a loss is never shown in red.
      const computedNegativePage: FacebookPageItem = {
        ...negativeGrowthPage,
        followersGained: computeFollowersGained({
          startingFollowers: 8000,
          currentFollowers: 7650,
        }),
      };
      expect(computedNegativePage.followersGained).toBe(-350);
      expect(formatFollowersGained(-350)).toBe('-350');

      const negRender = render(
        <PageCard page={computedNegativePage} subdomain="acme" />
      );
      expect(negRender.hasText('7,650')).toBe(true);
      expect(negRender.hasAttribute('data-testid', 'page-followers-gained')).toBe(false);
      expect(negRender.hasText('-350 gained')).toBe(false);
    });

    it('orders the queue counts Posted / Queued / Failed with dividers, on a rounded-md card (spec 321, like ADU)', () => {
      const { html } = render(
        <PageCard page={baseActivePage} subdomain="acme" />
      );
      const postedIdx = html.indexOf('Posted');
      const queuedIdx = html.indexOf('Queued');
      const failedIdx = html.indexOf('Failed');
      expect(postedIdx).toBeGreaterThan(-1);
      expect(queuedIdx).toBeGreaterThan(postedIdx);
      expect(failedIdx).toBeGreaterThan(queuedIdx);
      expect(html).toContain('divide-x');
      expect(html).toContain('rounded-md');
    });

    it('highlights attention-needed statuses (invalid_token, page_checkpoint, fb_rate_limited) with red/rose border and cross status but NO attention banner (final card spec)', () => {
      const attentionStatuses: Array<{
        status: FacebookPageItem['status'];
        expectedLabel: string;
      }> = [
        // Spec 155: 'Token Expired' became ADU's 'Invalid token';
        // the six new error statuses use the ADU wording too.
        { status: 'invalid_token', expectedLabel: 'Invalid token' },
        { status: 'page_checkpoint', expectedLabel: 'Identity Checkpoint' },
        { status: 'fb_rate_limited', expectedLabel: 'Rate limited' },
        { status: 'page_not_accessible', expectedLabel: 'Page not accessible' },
        { status: 'missing_page_access', expectedLabel: 'Missing page access' },
        { status: 'missing_permission', expectedLabel: 'Missing permission' },
        { status: 'check_developer_app', expectedLabel: 'Check developer app' },
        { status: 'account_suspended', expectedLabel: 'Account suspended' },
        { status: '2fa_required_on_BM', expectedLabel: 'BM 2FA required' },
      ];

      for (const item of attentionStatuses) {
        expect(isPageNeedsAttention(item.status)).toBe(true);
        expect(getPageStatusLabel(item.status)).toBe(item.expectedLabel);

        const { hasAttribute, hasText, html } = render(
          <PageCard
            page={{ ...baseActivePage, status: item.status }}
            subdomain="acme"
          />
        );

        expect(hasAttribute('data-testid', 'page-attention-banner')).toBe(false);
        expect(hasText(item.expectedLabel)).toBe(true);
        expect(hasText('Reconnect the parent Facebook account')).toBe(false);
        expect(hasText('Confirm page identity on Facebook mobile')).toBe(false);
        expect(hasText('temporarily restricted posting')).toBe(false);
        expect(html).toContain('border-signal-critical');
      }
    });

    it('renders status as Accounts-style icon + text with no dot, and applies the status ring to the avatar, across all statuses', () => {
      const allStatuses: Array<{
        status: FacebookPageItem['status'];
        expectedKind: 'operational' | 'queued' | 'critical';
        expectedIcon: 'check' | 'clock' | 'cross';
        expectedRingClass: string;
      }> = [
        { status: 'active', expectedKind: 'operational', expectedIcon: 'check', expectedRingClass: 'border-signal-operational' },
        { status: 'paused', expectedKind: 'queued', expectedIcon: 'clock', expectedRingClass: 'border-signal-queued' },
        { status: 'invalid_token', expectedKind: 'critical', expectedIcon: 'cross', expectedRingClass: 'border-signal-critical' },
        { status: 'page_checkpoint', expectedKind: 'critical', expectedIcon: 'cross', expectedRingClass: 'border-signal-critical' },
        { status: 'fb_rate_limited', expectedKind: 'critical', expectedIcon: 'cross', expectedRingClass: 'border-signal-critical' },
        // Spec 155: the six new error statuses all render the
        // critical mark (cross in a red circle), never a dot.
        { status: 'page_not_accessible', expectedKind: 'critical', expectedIcon: 'cross', expectedRingClass: 'border-signal-critical' },
        { status: 'missing_page_access', expectedKind: 'critical', expectedIcon: 'cross', expectedRingClass: 'border-signal-critical' },
        { status: 'missing_permission', expectedKind: 'critical', expectedIcon: 'cross', expectedRingClass: 'border-signal-critical' },
        { status: 'check_developer_app', expectedKind: 'critical', expectedIcon: 'cross', expectedRingClass: 'border-signal-critical' },
        { status: 'account_suspended', expectedKind: 'critical', expectedIcon: 'cross', expectedRingClass: 'border-signal-critical' },
        { status: '2fa_required_on_BM', expectedKind: 'critical', expectedIcon: 'cross', expectedRingClass: 'border-signal-critical' },
        { status: 'disconnected', expectedKind: 'critical', expectedIcon: 'cross', expectedRingClass: 'border-signal-critical' },
      ];

      for (const item of allStatuses) {
        expect(getPageStatusMarkKind(item.status)).toBe(item.expectedKind);

        const { html, hasText, hasAttribute } = render(
          <PageCard
            page={{ ...baseActivePage, status: item.status }}
            subdomain="acme"
          />
        );

        // No dot anywhere in the card's status mark
        expect(html).not.toContain('●');
        expect(html).not.toContain('•');
        expect(hasText(getPageStatusLabel(item.status))).toBe(true);
        expect(hasAttribute('data-testid', 'page-status')).toBe(true);
        expect(html).toContain(`data-icon="${item.expectedIcon}"`);
        expect(html).toContain(item.expectedRingClass);
      }
    });

    it('navigates to /tenant/{subdomain}/pages/{pageId} on click or Enter/Space key press', () => {
      const selectedPaths: string[] = [];
      const tree = renderAndCaptureTree(() =>
        PageCard({
          page: baseActivePage,
          subdomain: 'acme',
          onSelectPage: (p) => selectedPaths.push(`/tenant/acme/inapp-schedule/${p.id}`),
        })
      );

      const cardEl = findElementByTestId(tree, 'page-card-page-uuid-1');
      expect(cardEl).not.toBeNull();
      expect(cardEl?.props['data-href']).toBe('/tenant/acme/inapp-schedule/page-uuid-1');

      // Click activation
      cardEl?.props.onClick();
      expect(selectedPaths).toEqual(['/tenant/acme/inapp-schedule/page-uuid-1']);

      // Enter key activation
      const enterPreventDefault = vi.fn();
      cardEl?.props.onKeyDown({
        key: 'Enter',
        preventDefault: enterPreventDefault,
      });
      expect(enterPreventDefault).toHaveBeenCalledTimes(1);
      expect(selectedPaths).toHaveLength(2);

      // Space key activation
      const spacePreventDefault = vi.fn();
      cardEl?.props.onKeyDown({
        key: ' ',
        preventDefault: spacePreventDefault,
      });
      expect(spacePreventDefault).toHaveBeenCalledTimes(1);
      expect(selectedPaths).toHaveLength(3);
    });
  });

  describe('AddPageModal (Two-Step Flow)', () => {
    // PR-131-2 named modification: the modal now renders through the
    // shared/ui Radix Dialog, whose portal content does not exist in
    // static markup — these tests render live (Testing Library), the
    // same migration PR-131-1 made for the connect modal. All
    // assertions (copy, testids, states) are the legacy ones.
    const sampleDiscoveredPages: DiscoveredPageItem[] = [
      {
        fbPageId: 'fb_page_101',
        pageName: 'Cyberdyne Reels',
        profilePictureUrl: 'https://graph.facebook.com/v26.0/p101/picture',
        category: 'Science & Tech',
        currentFollowers: 11200,
        isImported: true,
      },
      {
        fbPageId: 'fb_page_202',
        pageName: 'Skynet AI Daily',
        profilePictureUrl: null,
        category: 'Automation Service',
        currentFollowers: 4300,
        isImported: false,
      },
      {
        fbPageId: 'fb_page_303',
        pageName: 'Future Robotics Hub',
        profilePictureUrl: null,
        category: 'Robotics',
        currentFollowers: 8900,
        isImported: false,
      },
    ];

    it('Step 1 lists active accounts and shows expired accounts grayed with inline Reconnect (Spec 102)', () => {
      const accounts = [sampleActiveAccount, sampleExpiredAccount];
      expect(getActiveAccounts(accounts)).toEqual([sampleActiveAccount]);
      expect(getExpiredAccounts(accounts)).toEqual([sampleExpiredAccount]);

      renderBehavioural(
        <AddPageModal
          subdomain="acme"
          open={true}
          onOpenChange={vi.fn()}
          accounts={accounts}
        />
      );

      expect(screen.getByText('Select a Facebook Account')).toBeTruthy();
      expect(screen.getByTestId('select-account-list')).toBeTruthy();
      expect(screen.getByTestId('select-account-acc-1')).toBeTruthy();
      expect(screen.getByText('Sarah Connor')).toBeTruthy();
      expect(screen.getByText('2 pages linked')).toBeTruthy();
      // Expired account is listed grayed with inline Reconnect — never as an import source
      expect(screen.queryByTestId('select-account-acc-expired')).toBeNull();
      expect(screen.getByTestId('expired-account-acc-expired')).toBeTruthy();
      expect(screen.getByTestId('reconnect-account-acc-expired')).toBeTruthy();
      expect(screen.getByText('Reconnect')).toBeTruthy();
      expect(screen.getByText(/Session expired/)).toBeTruthy();
    });

    it('Step 1 caps the account list height so a long list scrolls inside the dialog instead of stretching it full-height (Spec 277)', () => {
      // The reported bug: with 18+ accounts the dialog grew to the full
      // viewport height because the list had no cap. The cap is the
      // same one the pages step already uses (max-h-85 + overflow-y-auto).
      const accounts: FacebookAccountItem[] = Array.from(
        { length: 20 },
        (_, i) => ({
          ...sampleActiveAccount,
          id: `acc-${i + 1}`,
          fbAccountId: `fb_user_${i + 1}`,
          displayName: `Account ${i + 1}`,
        })
      );

      renderBehavioural(
        <AddPageModal
          subdomain="acme"
          open={true}
          onOpenChange={vi.fn()}
          accounts={accounts}
        />
      );

      const list = screen.getByTestId('select-account-list');
      expect(list.classList.contains('max-h-85')).toBe(true);
      expect(list.classList.contains('overflow-y-auto')).toBe(true);
      // Every account is still rendered — reachable by scrolling,
      // not removed to fit.
      for (let i = 1; i <= 20; i += 1) {
        expect(screen.getByTestId(`select-account-acc-${i}`)).toBeTruthy();
      }
    });

    it('Step 1 keeps the expired accounts list outside the capped account list (Spec 277)', () => {
      const accounts = [sampleActiveAccount, sampleExpiredAccount];

      renderBehavioural(
        <AddPageModal
          subdomain="acme"
          open={true}
          onOpenChange={vi.fn()}
          accounts={accounts}
        />
      );

      const list = screen.getByTestId('select-account-list');
      expect(list.classList.contains('max-h-85')).toBe(true);
      // The expired row stays visible without scrolling the active
      // list — it lives in its own list below the capped one.
      const expiredRow = screen.getByTestId('expired-account-acc-expired');
      expect(expiredRow).toBeTruthy();
      expect(list.contains(expiredRow)).toBe(false);
    });

    it('Step 1 shows "No active Facebook accounts connected" notice only when no accounts exist at all (Spec 102)', () => {
      renderBehavioural(
        <AddPageModal
          subdomain="acme"
          open={true}
          onOpenChange={vi.fn()}
          accounts={[]}
          onNavigateToAccounts={vi.fn()}
        />
      );

      expect(screen.getByTestId('no-active-accounts-notice')).toBeTruthy();
      expect(screen.getByText('No active Facebook accounts connected')).toBeTruthy();
      expect(screen.getByTestId('go-to-accounts-btn')).toBeTruthy();
    });

    it('"Go to Facebook Accounts" is a real link to the Accounts route and still runs the navigation callback (Spec 109)', () => {
      expect(buildAccountsHref('acme')).toBe('/tenant/acme/accounts');
      expect(buildSettingsFacebookHref('acme')).toBe(
        '/tenant/acme/settings?tab=byoc'
      );

      const onNavigateToAccounts = vi.fn();
      const onOpenChange = vi.fn();
      renderBehavioural(
        <AddPageModal
          subdomain="acme"
          open={true}
          onOpenChange={onOpenChange}
          accounts={[]}
          onNavigateToAccounts={onNavigateToAccounts}
        />
      );
      // The navigation target is the element's own href, not only a
      // callback fired while the dialog is closing.
      const link = screen.getByTestId('go-to-accounts-btn');
      expect(link.getAttribute('href')).toBe('/tenant/acme/accounts');
    });

    it('never shows missing-app guidance: no BYOC gate in the Add Page modal (Spec 313)', () => {
      renderBehavioural(
        <AddPageModal
          subdomain="acme"
          open={true}
          onOpenChange={vi.fn()}
          accounts={[]}
        />
      );
      expect(screen.queryByTestId('facebook-app-guidance')).toBeNull();
      expect(screen.queryByTestId('byoc-checking-notice')).toBeNull();
      expect(screen.queryByTestId('byoc-check-failed-notice')).toBeNull();
      expect(screen.getByTestId('no-active-accounts-notice')).toBeTruthy();
    });

    it('disambiguates duplicate discovered page names with the Page ID suffix (Spec 109)', () => {
      const duplicates: DiscoveredPageItem[] = [
        {
          fbPageId: '111111222222',
          pageName: 'Sunnie James',
          category: 'Model',
          currentFollowers: 0,
          isImported: false,
        },
        {
          fbPageId: '999999333333',
          pageName: 'Sunnie James',
          category: 'Model',
          currentFollowers: 0,
          isImported: false,
        },
      ];
      renderBehavioural(
        <AddPageModal
          subdomain="acme"
          open={true}
          onOpenChange={vi.fn()}
          accounts={[sampleActiveAccount]}
          initialStep="select-pages"
          initialSelectedAccount={sampleActiveAccount}
          initialDiscoveredPages={duplicates}
        />
      );
      expect(screen.getByText(/Page ID …222222/)).toBeTruthy();
      expect(screen.getByText(/Page ID …333333/)).toBeTruthy();
    });

    it('Step 1 never shows the no-accounts claim when an expired-but-linked account exists (Spec 102)', () => {
      renderBehavioural(
        <AddPageModal
          subdomain="acme"
          open={true}
          onOpenChange={vi.fn()}
          accounts={[sampleExpiredAccount]}
        />
      );

      expect(screen.queryByTestId('no-active-accounts-notice')).toBeNull();
      expect(
        screen.queryByText('No active Facebook accounts connected')
      ).toBeNull();
      expect(screen.getByTestId('expired-account-acc-expired')).toBeTruthy();
    });

    it('inline Reconnect on an expired account calls onReconnectAccount (Spec 102) — covered live in pages-behaviour.test.tsx', () => {
      renderBehavioural(
        <AddPageModal
          subdomain="acme"
          open={true}
          onOpenChange={vi.fn()}
          accounts={[sampleExpiredAccount]}
          onReconnectAccount={vi.fn()}
        />
      );
      expect(screen.getByTestId('reconnect-account-acc-expired')).toBeTruthy();
    });

    it('selecting an account in Step 1 queries the discover endpoint and transitions to Step 2 — covered live in pages-behaviour.test.tsx (typed client, PR-131-2)', () => {
      expect(buildAccountsHref('acme')).toBe('/tenant/acme/accounts');
    });

    it('Step 2 displays discovered pages, marks isImported: true pages as "Already added", supports individual selection and "Select All"', () => {
      renderBehavioural(
        <AddPageModal
          subdomain="acme"
          open={true}
          onOpenChange={vi.fn()}
          accounts={[sampleActiveAccount]}
          initialStep="select-pages"
          initialSelectedAccount={sampleActiveAccount}
          initialDiscoveredPages={sampleDiscoveredPages}
          initialSelectedPageIds={['fb_page_202']}
        />
      );

      expect(screen.getByText('Select Facebook Pages to Add')).toBeTruthy();
      expect(screen.getByTestId('discovered-pages-list')).toBeTruthy();
      expect(screen.getByTestId('select-all-pages-btn')).toBeTruthy();

      // Imported page is marked "Already added" and its checkbox is disabled + checked
      expect(screen.getByTestId('already-added-fb_page_101')).toBeTruthy();
      expect(screen.getByText('Already added')).toBeTruthy();
      const importedCheckbox = screen.getByTestId(
        'discovered-page-checkbox-fb_page_101'
      ) as HTMLButtonElement;
      expect(importedCheckbox.disabled).toBe(true);
      expect(importedCheckbox.getAttribute('aria-checked')).toBe('true');

      // Verify Select All toggle logic excludes already-imported pages
      expect(getSelectablePageIds(sampleDiscoveredPages)).toEqual([
        'fb_page_202',
        'fb_page_303',
      ]);
      const allSelected = toggleSelectAllPages(sampleDiscoveredPages, [
        'fb_page_202',
      ]);
      expect(allSelected).toEqual(['fb_page_202', 'fb_page_303']);
      const deselectedAll = toggleSelectAllPages(
        sampleDiscoveredPages,
        allSelected
      );
      expect(deselectedAll).toEqual([]);

      // Submitting through the typed client (POST /pages/import,
      // onSuccess + close) is covered live in pages-behaviour.test.tsx.
    });

    it('Step 2 displays integrated breadcrumb header, ghost page search input, Continue button state, and back navigation', () => {
      const first = renderBehavioural(
        <AddPageModal
          subdomain="acme"
          open={true}
          onOpenChange={vi.fn()}
          accounts={[sampleActiveAccount]}
          initialStep="select-pages"
          initialSelectedAccount={sampleActiveAccount}
          initialDiscoveredPages={sampleDiscoveredPages}
          initialSelectedPageIds={['fb_page_202']}
        />
      );

      // Header breadcrumb and subtitle
      expect(screen.getByText('Select Facebook Pages to Add')).toBeTruthy();
      expect(screen.getByText('Sarah Connor · 3 pages available')).toBeTruthy();
      expect(screen.getByTestId('change-account-btn')).toBeTruthy();
      expect(screen.getByTestId('modal-page-search-input')).toBeTruthy();

      // Step 2 now continues to the timezone step instead of
      // importing directly: the footer button is Continue, enabled
      // once at least one page is selected, and the final Import
      // button lives on Step 4 (covered in add-page-schedule.test.tsx).
      const continueBtn = screen.getByTestId(
        'continue-to-timezone-btn'
      ) as HTMLButtonElement;
      expect(continueBtn.textContent).toBe('Continue');
      expect(continueBtn.disabled).toBe(false);
      first.unmount();

      // Continue is also enabled for 2 selected pages
      const second = renderBehavioural(
        <AddPageModal
          subdomain="acme"
          open={true}
          onOpenChange={vi.fn()}
          accounts={[sampleActiveAccount]}
          initialStep="select-pages"
          initialSelectedAccount={sampleActiveAccount}
          initialDiscoveredPages={sampleDiscoveredPages}
          initialSelectedPageIds={['fb_page_202', 'fb_page_303']}
        />
      );
      expect(
        (screen.getByTestId('continue-to-timezone-btn') as HTMLButtonElement)
          .disabled
      ).toBe(false);
      second.unmount();

      // Continue is disabled for 0 selected pages
      renderBehavioural(
        <AddPageModal
          subdomain="acme"
          open={true}
          onOpenChange={vi.fn()}
          accounts={[sampleActiveAccount]}
          initialStep="select-pages"
          initialSelectedAccount={sampleActiveAccount}
          initialDiscoveredPages={sampleDiscoveredPages}
          initialSelectedPageIds={[]}
        />
      );
      expect(
        (screen.getByTestId('continue-to-timezone-btn') as HTMLButtonElement)
          .disabled
      ).toBe(true);
    });
  });

  describe('TenantInAppSchedulePage (/tenant/[subdomain]/inapp-schedule/page.tsx)', () => {
    const pageActive1: FacebookPageItem = {
      ...baseActivePage,
      id: 'p-active-1',
      pageName: 'Alpha Page',
      status: 'active',
      createdAt: '2026-10-01T10:00:00.000Z',
    };
    const pagePaused: FacebookPageItem = {
      ...baseActivePage,
      id: 'p-paused-1',
      pageName: 'Beta Paused Page',
      status: 'paused',
      createdAt: '2026-10-02T10:00:00.000Z',
    };
    const pageInvalidToken: FacebookPageItem = {
      ...baseActivePage,
      id: 'p-invalid-token',
      pageName: 'Gamma Expired Page',
      status: 'invalid_token',
      createdAt: '2026-10-03T10:00:00.000Z',
    };
    const pageCheckpoint: FacebookPageItem = {
      ...baseActivePage,
      id: 'p-checkpoint',
      pageName: 'Delta Checkpoint Page',
      status: 'page_checkpoint',
      createdAt: '2026-10-04T10:00:00.000Z',
    };
    const pageRateLimited: FacebookPageItem = {
      ...baseActivePage,
      id: 'p-rate-limited',
      pageName: 'Epsilon Rate Limited Page',
      accountDisplayName: 'Marcus Wright',
      facebookAccountId: 'acc-2',
      status: 'fb_rate_limited',
      createdAt: '2026-10-05T10:00:00.000Z',
    };
    // Spec 155: one fixture per new error status.
    const pageNotAccessible: FacebookPageItem = {
      ...baseActivePage,
      id: 'p-not-accessible',
      pageName: 'Zeta Gone Page',
      status: 'page_not_accessible',
      createdAt: '2026-10-06T10:00:00.000Z',
    };
    const pageMissingPermission: FacebookPageItem = {
      ...baseActivePage,
      id: 'p-missing-permission',
      pageName: 'Eta Permission Page',
      status: 'missing_permission',
      createdAt: '2026-10-07T10:00:00.000Z',
    };

    it('renders InAppScheduleEmptyState when 0 pages exist, with non-reels-only copy and the toolbar still visible', () => {
      const { hasAttribute, hasText, html } = renderInAppScheduleShell({ pages: [], accounts: [sampleActiveAccount] });

      expect(hasAttribute('data-testid', 'inapp-schedule-empty-state')).toBe(true);
      expect(hasText('No Facebook Pages added yet')).toBe(true);
      expect(hasAttribute('data-testid', 'empty-state-add-page-btn')).toBe(true);
      // Toolbar is always visible once loaded now (the >4 gate is gone).
      expect(hasAttribute('data-testid', 'inapp-schedule-scale-toolbar')).toBe(true);
      // Empty-state copy must not assume reels-only publishing
      expect(html).not.toContain('publish reels to');
      expect(hasText('publish posts to')).toBe(true);
    });

    it('pins attention-needed pages (invalid_token, page_checkpoint, fb_rate_limited) above paused and active pages', () => {
      const inputPages = [
        pageActive1,
        pagePaused,
        pageInvalidToken,
        pageCheckpoint,
      ];
      const sorted = sortPagesAttentionFirst(inputPages);
      expect(sorted.map((p) => p.id)).toEqual([
        'p-checkpoint',
        'p-invalid-token',
        'p-paused-1',
        'p-active-1',
      ]);

      // The old >4 gate is gone: the toolbar is always visible once
      // loaded (approved list-redesign behaviour, carried by
      // pagination). Attention cards still render first in the DOM.
      const { html, hasAttribute } = renderInAppScheduleShell({ pages: inputPages, accounts: [sampleActiveAccount] });

      expect(hasAttribute('data-testid', 'inapp-schedule-scale-toolbar')).toBe(true);
      const checkpointIdx = html.indexOf('Delta Checkpoint Page');
      const invalidIdx = html.indexOf('Gamma Expired Page');
      const pausedIdx = html.indexOf('Beta Paused Page');
      const activeIdx = html.indexOf('Alpha Page');

      expect(checkpointIdx).toBeGreaterThan(-1);
      expect(invalidIdx).toBeGreaterThan(checkpointIdx);
      expect(pausedIdx).toBeGreaterThan(invalidIdx);
      expect(activeIdx).toBeGreaterThan(pausedIdx);
    });

    it('renders scale toolbar (inapp-schedule-scale-toolbar, search input, status filter tabs, and account filter) with 5 pages', () => {
      const fivePages = [
        pageActive1,
        pagePaused,
        pageInvalidToken,
        pageCheckpoint,
        pageRateLimited,
      ];

      const { hasAttribute, hasText } = renderInAppScheduleShell({ pages: fivePages, accounts: [sampleActiveAccount] });

      expect(hasAttribute('data-testid', 'inapp-schedule-scale-toolbar')).toBe(true);
      expect(hasAttribute('data-testid', 'inapp-schedule-search-input')).toBe(true);
      expect(hasAttribute('data-testid', 'inapp-schedule-filter-all')).toBe(true);
      expect(hasAttribute('data-testid', 'inapp-schedule-filter-active')).toBe(true);
      expect(
        hasAttribute('data-testid', 'inapp-schedule-filter-needs-attention')
      ).toBe(true);
      expect(hasAttribute('data-testid', 'inapp-schedule-filter-paused')).toBe(true);
      expect(hasAttribute('data-testid', 'inapp-schedule-account-filter')).toBe(true);
      expect(hasText('Sarah Connor')).toBe(true);
      expect(hasText('Marcus Wright')).toBe(true);

      // Verify filterPagesList logic across search, status tabs, and account filter
      expect(
        filterPagesList(fivePages, 'epsilon', 'all', 'all').map((p) => p.id)
      ).toEqual(['p-rate-limited']);
      expect(
        filterPagesList(fivePages, '', 'needs_attention', 'all').map((p) => p.id)
      ).toEqual(['p-invalid-token', 'p-checkpoint', 'p-rate-limited']);
      expect(
        filterPagesList(fivePages, '', 'active', 'all').map((p) => p.id)
      ).toEqual(['p-active-1']);
      expect(
        filterPagesList(fivePages, '', 'paused', 'all').map((p) => p.id)
      ).toEqual(['p-paused-1']);
      expect(
        filterPagesList(fivePages, '', 'all', 'Marcus Wright').map((p) => p.id)
      ).toEqual(['p-rate-limited']);
    });

    it('narrows filterPagesList by exact wire status (spec 155 statusDetail), ANDed with the tab filter', () => {
      const pages = [
        pageActive1,
        pagePaused,
        pageInvalidToken,
        pageCheckpoint,
        pageRateLimited,
        pageNotAccessible,
        pageMissingPermission,
      ];
      // Exact status, tab 'all'.
      expect(
        filterPagesList(pages, '', 'all', 'all', 'missing_permission').map((p) => p.id)
      ).toEqual(['p-missing-permission']);
      expect(
        filterPagesList(pages, '', 'all', 'all', 'page_not_accessible').map((p) => p.id)
      ).toEqual(['p-not-accessible']);
      expect(
        filterPagesList(pages, '', 'all', 'all', 'fb_rate_limited').map((p) => p.id)
      ).toEqual(['p-rate-limited']);
      expect(
        filterPagesList(pages, '', 'all', 'all', 'active').map((p) => p.id)
      ).toEqual(['p-active-1']);
      // ANDed with the tab: needs_attention + an active detail = nothing.
      expect(
        filterPagesList(pages, '', 'needs_attention', 'all', 'active').map((p) => p.id)
      ).toEqual([]);
      expect(
        filterPagesList(pages, '', 'needs_attention', 'all', 'invalid_token').map((p) => p.id)
      ).toEqual(['p-invalid-token']);
      // Null/empty detail = no narrowing.
      expect(
        filterPagesList(pages, '', 'all', 'all', null).map((p) => p.id)
      ).toEqual(pages.map((p) => p.id));
      expect(
        filterPagesList(pages, '', 'all', 'all', '').map((p) => p.id)
      ).toEqual(pages.map((p) => p.id));
      // The new statuses are needs-attention.
      expect(
        filterPagesList(pages, '', 'needs_attention', 'all').map((p) => p.id)
      ).toEqual([
        'p-invalid-token',
        'p-checkpoint',
        'p-rate-limited',
        'p-not-accessible',
        'p-missing-permission',
      ]);
      expect(isPageNeedsAttention('page_not_accessible')).toBe(true);
      expect(isPageNeedsAttention('missing_permission')).toBe(true);
      expect(isPageNeedsAttention('check_developer_app')).toBe(true);
      expect(isPageNeedsAttention('account_suspended')).toBe(true);
      expect(isPageNeedsAttention('missing_page_access')).toBe(true);
      expect(isPageNeedsAttention('2fa_required_on_BM')).toBe(true);
    });

    it('renders the ADU-style hub stats row and no subtitle (spec 321)', () => {
      // The subtitle is gone (Shahzeb 2026-12-12, spec 321 Q2) —
      // the stats row carries the counts now, workspace-global
      // (spec 296 rule), so it never changes with the filters.
      // Five fixture pages, all baseActivePage followers (11,200
      // each, +1,200 gained): Total 5, Active 1, Gained +6,000,
      // Followers 56,000.
      const fivePages = [
        pageActive1,
        pagePaused,
        pageInvalidToken,
        pageCheckpoint,
        pageRateLimited,
      ];
      const statsRender = renderInAppScheduleShell({ pages: fivePages, accounts: [sampleActiveAccount] });
      expect(
        statsRender.hasAttribute('data-testid', 'inapp-schedule-page-subtitle')
      ).toBe(false);
      expect(
        statsRender.hasAttribute('data-testid', 'inapp-schedule-overview')
      ).toBe(true);
      expect(statsRender.hasText('Total Pages')).toBe(true);
      expect(statsRender.hasText('Active Pages')).toBe(true);
      expect(statsRender.hasText('Followers Gained')).toBe(true);
      expect(statsRender.hasText('Total Followers')).toBe(true);
      expect(statsRender.hasText('+6,000')).toBe(true);
      expect(statsRender.hasText('56,000')).toBe(true);
      // The stats row is one row of four at every width, like ADU.
      expect(statsRender.html).toContain('grid-cols-4');

      // The title is the big ADU size with no subtitle under it,
      // and the ring pill (not a text line) carries the cap.
      expect(statsRender.hasText('In-App Schedule')).toBe(true);
      expect(statsRender.html).toContain('text-xxxl');
    });

    it('renders scale toolbar with a single page (no >4 gate)', () => {
      const { hasAttribute } = renderInAppScheduleShell({ pages: [pageActive1], accounts: [sampleActiveAccount] });

      expect(hasAttribute('data-testid', 'inapp-schedule-scale-toolbar')).toBe(true);
      expect(hasAttribute('data-testid', 'inapp-schedule-search-input')).toBe(true);
      expect(hasAttribute('data-testid', 'inapp-schedule-filter-all')).toBe(true);
    });

    it('renders scale toolbar with zero pages (empty state still shows, toolbar is not gated)', () => {
      const { hasAttribute } = renderInAppScheduleShell({ pages: [], accounts: [sampleActiveAccount] });

      expect(hasAttribute('data-testid', 'inapp-schedule-scale-toolbar')).toBe(true);
      expect(hasAttribute('data-testid', 'inapp-schedule-search-input')).toBe(true);
    });

    it('never renders an expired-connection banner on the Pages list, even when an account is expired (expired accounts belong in Accounts)', () => {
      const { hasAttribute } = renderInAppScheduleShell({ pages: [pageActive1], accounts: [sampleActiveAccount, sampleExpiredAccount] });

      expect(hasAttribute('data-testid', 'pages-expired-connection-banner')).toBe(false);
      expect(hasAttribute('data-testid', 'pages-reconnect-btn')).toBe(false);
    });

    it('renders no expired-connection banner when all accounts are connected', () => {
      const { hasAttribute } = renderInAppScheduleShell({ pages: [pageActive1], accounts: [sampleActiveAccount] });

      expect(hasAttribute('data-testid', 'pages-expired-connection-banner')).toBe(false);
    });

    it('validates light mode canvas is stone-50 #fafaf9 and panel is #ffffff (Direction 4)', () => {
      expect(LIGHT_THEME.surfaces.canvas).toBe('#fafaf9');
      expect(LIGHT_THEME.surfaces.panel).toBe('#ffffff');
      // Direction 4 light: cards sit on a stone-50 canvas as a white
      // panel layer, so canvas and panel are deliberately different.
      expect(LIGHT_THEME.surfaces.canvas).not.toBe(LIGHT_THEME.surfaces.panel);
    });

    it('validates dark mode canvas and surface calibration tokens for Direction 4 stone layering', () => {
      expect(DARK_THEME.surfaces.canvas).toBe('#0c0a09');
      expect(DARK_THEME.surfaces.panel).toBe('#292524');
      expect(DARK_THEME.surfaces.subtle).toBe('#1c1917');
      expect(DARK_THEME.surfaces.hover).toBe('#44403c');
      expect(DARK_THEME.surfaces.active).toBe('#57534e');
      expect(DARK_THEME.borders.hairline).toBe('#292524');
      expect(DARK_THEME.borders.strong).toBe('#44403c');
      expect(DARK_THEME.surfaces.panel).not.toBe(DARK_THEME.surfaces.canvas);
    });
  });

  describe('TenantDedicatedPageView (/tenant/[subdomain]/inapp-schedule/[pageId]/page.tsx)', () => {
    it('renders the dedicated page placeholder (dedicated-page-placeholder) and "Back to In-App Schedule" navigation (back-to-inapp-schedule-btn)', () => {
      // PR-131-3: the frame reads through React Query — the static
      // render needs a provider (fresh client, queries stay pending).
      const { hasAttribute, hasText } = render(
        <QueryClientProvider client={new QueryClient()}>
          <TenantDedicatedPageView
            subdomainProp="acme"
            pageIdProp="page-uuid-1"
            pageNameProp="Cyberdyne Reels"
          />
        </QueryClientProvider>
      );

      expect(hasAttribute('data-testid', 'dedicated-page-placeholder')).toBe(
        true
      );
      expect(hasAttribute('data-testid', 'back-to-inapp-schedule-btn')).toBe(true);
      expect(hasText('Back to In-App Schedule')).toBe(true);
      expect(hasText('Cyberdyne Reels')).toBe(true);
      expect(hasText('Page reference: page-uuid-1')).toBe(true);
      expect(hasText('Dedicated Page Management Workspace')).toBe(true);

      // Verify clicking "Back to In-App Schedule" navigates to /tenant/acme/inapp-schedule
      const tree = renderAndCaptureTree(() =>
        TenantDedicatedPageView({
          subdomainProp: 'acme',
          pageIdProp: 'page-uuid-1',
          pageNameProp: 'Cyberdyne Reels',
        })
      );
      const backBtn = findElementByTestId(tree, 'back-to-inapp-schedule-btn');
      expect(backBtn).not.toBeNull();
      expect(backBtn?.props.href).toBe('/tenant/acme/inapp-schedule');

      const preventDefault = vi.fn();
      backBtn?.props.onClick({ preventDefault });
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(mockPush).toHaveBeenCalledWith('/tenant/acme/inapp-schedule');
    });
  });

  describe('InAppScheduleEmptyState Component', () => {
    it('never shows missing-app guidance: the empty state has no BYOC gate (Spec 313)', () => {
      const state = render(<InAppScheduleEmptyState onAddPage={vi.fn()} />);
      expect(
        state.hasAttribute('data-testid', 'inapp-schedule-empty-facebook-app-guidance')
      ).toBe(false);
      expect(
        state.hasAttribute('data-testid', 'inapp-schedule-empty-settings-facebook-link')
      ).toBe(false);
      expect(
        state.hasAttribute('data-testid', 'inapp-schedule-empty-byoc-checking')
      ).toBe(false);
      expect(
        state.hasAttribute('data-testid', 'inapp-schedule-empty-byoc-check-failed')
      ).toBe(false);
    });

    it('invokes onAddPage when the empty state Add Page button is clicked', () => {
      const onAddPage = vi.fn();
      const tree = renderAndCaptureTree(() =>
        InAppScheduleEmptyState({ onAddPage })
      );
      const btn = findElementByTestId(tree, 'empty-state-add-page-btn');
      expect(btn).not.toBeNull();
      btn?.props.onClick();
      expect(onAddPage).toHaveBeenCalledTimes(1);
    });
  });
});
