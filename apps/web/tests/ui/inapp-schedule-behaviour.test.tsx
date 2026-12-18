/**
 * @file pages-behaviour.test.tsx
 * @description Behavioural tests for the spec 131 PR-131-2 rebuilt
 * Pages components (spec §8.7): toolbar interactions, the shell's
 * expired-banner Reconnect routing and filter-to-zero recovery, the
 * PageCard activation contract, and the full Add Page flow
 * (account pick → discover → select → import) against the typed API
 * client with a mocked fetch — rendered live (Testing Library,
 * jsdom project), never static markup. These replace the legacy
 * function-call tree probes in pages.test.tsx, which the §8.4
 * decomposition made inapplicable (named modification 3 there).
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { queryKeys } from '@/lib/data/query-keys';
import { sortPagesAttentionFirst } from '@/components/pages/inapp-schedule-helpers';
import { sortAccountsExpiredFirst } from '@/components/accounts/accounts-helpers';
import { InAppScheduleShell } from '@/app/tenant/[subdomain]/inapp-schedule/inapp-schedule-shell';
import { InAppScheduleScaleToolbar } from '@/components/pages/inapp-schedule-toolbar';
import {
  PageCard,
  type FacebookPageItem,
} from '@/components/pages/page-card';
import { AddPageModal } from '@/components/pages/add-page-modal';
import type { FacebookAccountItem } from '@/components/accounts/account-card';

const mockPush = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: vi.fn() }),
  useParams: () => ({ subdomain: 'acme' }),
  useSearchParams: () => new URLSearchParams(),
}));

const activeAccount: FacebookAccountItem = {
  id: '11111111-1111-4111-8111-111111111111',
  fbAccountId: 'fb_user_1',
  displayName: 'Sarah Connor',
  profilePictureUrl: null,
  status: 'active',
  totalConnectedPagesCount: 2,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
};

const expiredAccount: FacebookAccountItem = {
  id: '22222222-2222-4222-8222-222222222222',
  fbAccountId: 'fb_user_2',
  displayName: 'John Doe',
  profilePictureUrl: null,
  status: 'expired',
  totalConnectedPagesCount: 1,
  createdAt: '2026-09-15T00:00:00.000Z',
  updatedAt: '2026-09-15T00:00:00.000Z',
};

function makePage(overrides: Partial<FacebookPageItem>): FacebookPageItem {
  return {
    // Spec 321: the fake server's list refetches now go through the
    // api client's Zod parse (filtering is server-side), so fixtures
    // must be schema-valid views — a UUID id plus the required
    // `timezone` and `followersCount`. The seed used to bypass the
    // parse, which is why the old non-UUID ids never failed.
    id: '99999999-9999-4999-8999-999999999999',
    facebookAccountId: activeAccount.id,
    accountDisplayName: 'Sarah Connor',
    fbPageId: 'fb_page_1',
    pageName: 'Alpha Page',
    profilePictureUrl: null,
    category: 'Tech',
    timezone: 'UTC',
    startingFollowers: 100,
    currentFollowers: 120,
    followersGained: 20,
    followersCount: 120,
    status: 'active',
    tasks: [],
    createdAt: '2026-10-01T10:00:00.000Z',
    updatedAt: '2026-10-01T10:00:00.000Z',
    ...overrides,
  };
}

// The fake list server below answers refetches (filter changes hit a
// new query key, so the shell fetches instead of filtering seeded
// cache). shellWrapper records the dataset the fake serves.
let fakeServerPages: FacebookPageItem[] = [];
let fakeServerAccounts: FacebookAccountItem[] = [];

function shellWrapper({
  pages,
  accounts,
  byocConfigured,
}: {
  pages: FacebookPageItem[];
  accounts: FacebookAccountItem[];
  byocConfigured: boolean;
}) {
  fakeServerPages = pages;
  fakeServerAccounts = accounts;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const tenant = queryKeys.tenant('acme');
  // The shell queries the paginated keys (page 1, default filters);
  // seeding the bare list keys no longer reaches it.
  queryClient.setQueryData(
    tenant.pages.listPage({
      page: 1,
      limit: 50,
      search: '',
      status: 'all',
      account: 'all',
      sort: 'attention',
    }),
    {
      pages,
      total: pages.length,
      page: 1,
      limit: 50,
      totalPages: pages.length === 0 ? 0 : 1,
    }
  );
  // R16: the pages shell reads the complete accounts set
  // (listAll), not page 1 of the paginated accounts view.
  queryClient.setQueryData(tenant.accounts.listAll, {
    accounts,
    total: accounts.length,
  });
  queryClient.setQueryData(tenant.settings.byoc, {
    workspaceId: '33333333-3333-4333-8333-333333333333',
    subdomain: 'acme',
    fbAppId: byocConfigured ? '123456789' : '',
    fbAppSecret: '',
    hasSecret: byocConfigured,
    status: 'valid',
    lastTestedAt: null,
    connectedAt: null,
  });
  return (
    <QueryClientProvider client={queryClient}>
      <InAppScheduleShell subdomain="acme" />
    </QueryClientProvider>
  );
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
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

describe('InAppScheduleScaleToolbar behaviour', () => {
  it('typing updates the search, Escape clears it, and status tabs report selection', () => {
    const onSearchChange = vi.fn();
    const onStatusFilterChange = vi.fn();
    render(
      <InAppScheduleScaleToolbar
        searchQuery="alp"
        onSearchChange={onSearchChange}
        statusFilter="all"
        onStatusFilterChange={onStatusFilterChange}
        accountFilter="all"
        onAccountFilterChange={vi.fn()}
        accountOptions={[
          { value: '11111111-1111-4111-8111-111111111111', label: 'Sarah Connor' },
        ]}
        attentionCount={2}
        sort="attention"
        onSortChange={vi.fn()}
      />
    );

    const input = screen.getByTestId('inapp-schedule-search-input');
    fireEvent.change(input, { target: { value: 'alpha' } });
    expect(onSearchChange).toHaveBeenCalledWith('alpha');

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onSearchChange).toHaveBeenCalledWith('');

    fireEvent.click(screen.getByRole('button', { name: 'Clear search query' }));
    expect(onSearchChange).toHaveBeenCalledWith('');

    expect(
      screen.getByTestId('inapp-schedule-filter-all').getAttribute('aria-selected')
    ).toBe('true');
    expect(screen.getByText('(2)')).toBeTruthy();

    fireEvent.click(screen.getByTestId('inapp-schedule-filter-paused'));
    expect(onStatusFilterChange).toHaveBeenCalledWith('paused');
  });
});

describe('PageCard behaviour', () => {
  it('click and Enter/Space fire onSelectPage', () => {
    const onSelectPage = vi.fn();
    const page = makePage({});
    render(<PageCard page={page} subdomain="acme" onSelectPage={onSelectPage} />);

    const card = screen.getByTestId('page-card-99999999-9999-4999-8999-999999999999');
    fireEvent.click(card);
    expect(onSelectPage).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(card, { key: 'Enter' });
    expect(onSelectPage).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(card, { key: ' ' });
    expect(onSelectPage).toHaveBeenCalledTimes(3);
  });
});

describe('InAppScheduleShell behaviour', () => {
  const originalFetch = global.fetch;
  beforeEach(() => {
    mockPush.mockReset();
    // Fake paginated list server: mirrors the real routes' contract
    // (filter before paginate, attention/expired-first order, meta).
    global.fetch = (async (input: unknown) => {
      const url = new URL(String(input), 'http://localhost');
      const page = Math.max(
        1,
        Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1
      );
      const limit = Math.max(
        1,
        Number.parseInt(url.searchParams.get('limit') ?? '30', 10) || 30
      );
      // Spec 321: the hub stats endpoint — the fake serves the
      // workspace-global totals from the same dataset, so the stats
      // row can never change with the list filters.
      if (url.pathname.endsWith('/pages/stats')) {
        return jsonResponse({
          stats: {
            totalPages: fakeServerPages.length,
            activePages: fakeServerPages.filter((p) => p.status === 'active')
              .length,
            followersGained: fakeServerPages.reduce(
              (sum, p) => sum + Math.max(p.followersGained, 0),
              0
            ),
            totalFollowers: fakeServerPages.reduce(
              (sum, p) => sum + p.currentFollowers,
              0
            ),
          },
        });
      }
      if (url.pathname.endsWith('/pages')) {
        const search = (url.searchParams.get('search') ?? '')
          .trim()
          .toLowerCase();
        const status = url.searchParams.get('status') ?? 'all';
        const account = url.searchParams.get('account') ?? 'all';
        const filtered = sortPagesAttentionFirst(
          fakeServerPages.filter((p) => {
            const matchesSearch =
              search.length === 0 ||
              p.pageName.toLowerCase().includes(search) ||
              (p.category ?? '').toLowerCase().includes(search);
            let matchesStatus = true;
            if (status === 'active') matchesStatus = p.status === 'active';
            else if (status === 'needs_attention')
              matchesStatus =
                p.status === 'invalid_token' ||
                p.status === 'page_checkpoint' ||
                p.status === 'fb_rate_limited';
            else if (status === 'paused')
              matchesStatus = p.status === 'paused';
            const matchesAccount =
              account === 'all' ||
              p.facebookAccountId === account ||
              p.accountDisplayName === account;
            return matchesSearch && matchesStatus && matchesAccount;
          })
        );
        const totalPages =
          filtered.length === 0 ? 0 : Math.ceil(filtered.length / limit);
        const clamped = totalPages === 0 ? 1 : Math.min(page, totalPages);
        return jsonResponse({
          pages: filtered.slice((clamped - 1) * limit, clamped * limit),
          total: filtered.length,
          page: clamped,
          limit,
          totalPages,
        });
      }
      if (url.pathname.endsWith('/accounts')) {
        const search = (url.searchParams.get('search') ?? '')
          .trim()
          .toLowerCase();
        const status = url.searchParams.get('status') ?? 'all';
        const filtered = sortAccountsExpiredFirst(
          fakeServerAccounts.filter((a) => {
            const matchesSearch =
              search.length === 0 ||
              a.displayName.toLowerCase().includes(search);
            let matchesStatus = true;
            if (status === 'active') matchesStatus = a.status === 'active';
            else if (status === 'expired')
              matchesStatus = a.status === 'expired';
            return matchesSearch && matchesStatus;
          })
        );
        const totalPages =
          filtered.length === 0 ? 0 : Math.ceil(filtered.length / limit);
        const clamped = totalPages === 0 ? 1 : Math.min(page, totalPages);
        return jsonResponse({
          accounts: filtered.slice((clamped - 1) * limit, clamped * limit),
          total: filtered.length,
          page: clamped,
          limit,
          totalPages,
        });
      }
      return jsonResponse({ error: 'not found' }, 404);
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  const fivePages = [
    makePage({ id: '88888888-8888-4888-8888-888888888881', pageName: 'Alpha Page', status: 'active', createdAt: '2026-10-01T10:00:00.000Z' }),
    makePage({ id: '88888888-8888-4888-8888-888888888882', pageName: 'Beta Page', status: 'paused', fbPageId: 'fb_page_2', createdAt: '2026-10-02T10:00:00.000Z' }),
    makePage({ id: '88888888-8888-4888-8888-888888888883', pageName: 'Gamma Page', status: 'invalid_token', fbPageId: 'fb_page_3', createdAt: '2026-10-03T10:00:00.000Z' }),
    makePage({ id: '88888888-8888-4888-8888-888888888884', pageName: 'Delta Page', status: 'active', fbPageId: 'fb_page_4', createdAt: '2026-10-04T10:00:00.000Z' }),
    makePage({ id: '88888888-8888-4888-8888-888888888885', pageName: 'Epsilon Page', status: 'active', fbPageId: 'fb_page_5', createdAt: '2026-10-05T10:00:00.000Z' }),
  ];

  it('renders no expired-connection banner on the Pages list, even when an account is expired (expired accounts belong in Accounts)', () => {
    render(
      shellWrapper({
        pages: fivePages,
        accounts: [activeAccount, expiredAccount],
        byocConfigured: false,
      })
    );

    expect(screen.queryByTestId('pages-expired-connection-banner')).toBeNull();
    expect(screen.queryByTestId('pages-reconnect-btn')).toBeNull();
  });

  it('filtering to zero shows the typed no-results state and Clear filters restores the grid (UI Rule 23)', async () => {
    render(
      shellWrapper({
        pages: fivePages,
        accounts: [activeAccount],
        byocConfigured: true,
      })
    );

    expect(screen.getByTestId('inapp-schedule-grid')).toBeTruthy();
    fireEvent.change(screen.getByTestId('inapp-schedule-search-input'), {
      target: { value: 'no-such-page' },
    });
    // Filtering is server-side now: the new page key refetches from
    // the fake server, so the empty state arrives asynchronously.
    // 5s waitFor (not the 1s default): the debounce is 250ms and a
    // shell re-render takes ~1s in jsdom on this VM.
    await waitFor(
      () =>
        expect(screen.getByTestId('inapp-schedule-filter-empty')).toBeTruthy(),
      { timeout: 5000 }
    );
    expect(screen.getByText(/Active filters:/)).toBeTruthy();

    fireEvent.click(screen.getByTestId('inapp-schedule-clear-filters-btn'));
    await waitFor(
      () => expect(screen.getByTestId('inapp-schedule-grid')).toBeTruthy(),
      { timeout: 5000 }
    );
    // 15s, like the import tests in this file: the shell render
    // alone takes ~6s in jsdom on this VM, so the default 5s
    // timeout expires before the test's own assertions run.
  }, 15000);

  it('hub stats row renders the workspace totals and no subtitle (spec 321)', async () => {
    render(
      shellWrapper({
        pages: fivePages,
        accounts: [activeAccount],
        byocConfigured: true,
      })
    );
    expect(screen.queryByTestId('inapp-schedule-page-subtitle')).toBeNull();
    // fivePages: 5 total, 3 active, gained 5 × 20 = 100,
    // followers 5 × 120 = 600. The stats fetch resolves
    // asynchronously through the fake server, so wait for the
    // numbers instead of the zeros the row shows while pending.
    await waitFor(() => {
      const overview = screen.getByTestId('inapp-schedule-overview');
      expect(overview.textContent).toContain('Total Pages');
      expect(overview.textContent).toContain('Active Pages');
      expect(overview.textContent).toContain('+100');
      expect(overview.textContent).toContain('600');
    });
    // Spec 321 SEND BACK pin: the stats row is ADU's cell markup,
    // not a lookalike — dim/gold/emerald/link dots, left-aligned
    // cells with ADU padding, semibold body label, and the
    // mt-2.5/leading-none/tracking-display/tabular-nums value.
    const cells = [
      ['inapp-schedule-overview-stat-total-pages', 'bg-ink-dim', 'lg:pr-7'],
      ['inapp-schedule-overview-stat-active-pages', 'bg-brand-gold', 'lg:px-7'],
      ['inapp-schedule-overview-stat-followers-gained', 'bg-brand-emerald', 'lg:px-7'],
      ['inapp-schedule-overview-stat-total-followers', 'bg-link', 'lg:pl-7'],
    ] as const;
    for (const [testId, dotClass, edgeClass] of cells) {
      const cell = screen.getByTestId(testId);
      expect(cell.className).toContain('px-1.5 py-5 sm:px-4 sm:py-6');
      expect(cell.className).toContain(edgeClass);
      expect(cell.className).not.toContain('text-center');
      const label = cell.firstElementChild as HTMLElement;
      expect(label.className).toContain('text-body font-semibold');
      expect(label.className).not.toContain('justify-center');
      expect(label.className).not.toContain('text-caption');
      expect(label.querySelector('span')?.className).toContain(dotClass);
      const value = cell.querySelector('p') as HTMLElement;
      expect(value.className).toContain(
        'mt-2.5 text-overview-stat leading-none font-bold tracking-display tabular-nums'
      );
    }
  });

  it('hub stats gained shows 0 without a plus at zero (spec 321)', async () => {
    render(
      shellWrapper({
        pages: [makePage({ followersGained: 0 })],
        accounts: [activeAccount],
        byocConfigured: true,
      })
    );
    // Wait for the resolved totals (1 page, 120 followers) so the
    // zero is the fetched value, not the pending placeholder.
    await waitFor(() => {
      expect(
        screen.getByTestId('inapp-schedule-overview-stat-total-followers')
          .textContent
      ).toContain('120');
    });
    const gained = screen.getByTestId(
      'inapp-schedule-overview-stat-followers-gained'
    );
    expect(gained.querySelector('p')?.textContent).toBe('0');
    expect(gained.textContent).not.toContain('+0');
  });
});

describe('Add Page confirmation redesign (toast + gold highlight, no banner)', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const existingView = {
    id: '77777777-7777-4777-8777-777777777777',
    facebookAccountId: activeAccount.id,
    accountDisplayName: 'Sarah Connor',
    fbPageId: 'fb_page_1',
    pageName: 'Alpha Page',
    profilePictureUrl: null,
    category: 'Tech',
    timezone: 'Asia/Karachi',
    startingFollowers: 100,
    currentFollowers: 120,
    followersGained: 20,
    followersCount: 120,
    status: 'active',
    tasks: [],
    createdAt: '2026-10-01T10:00:00.000Z',
    updatedAt: '2026-10-01T10:00:00.000Z',
    rateLimitedAt: null,
  };

  function mockImportFlow(newPages: Array<{ id: string; fbPageId: string; pageName: string }>) {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/pages/discover')) {
        return jsonResponse({
          accountId: activeAccount.id,
          accountDisplayName: activeAccount.displayName,
          pages: newPages.map((p) => ({
            fbPageId: p.fbPageId,
            pageName: p.pageName,
            profilePictureUrl: null,
            category: 'Tech',
            currentFollowers: 100,
            followersCount: 100,
            tasks: [],
            isImported: false,
          })),
          total: newPages.length,
        });
      }
      if (url.endsWith('/pages/import')) {
        return jsonResponse({
          success: true,
          importedCount: newPages.length,
          pages: newPages,
        });
      }
      if (url.includes('/pages') && !url.includes('/accounts')) {
        return jsonResponse({
          pages: [
            existingView,
            ...newPages.map((p, i) => ({
              ...existingView,
              id: p.id,
              fbPageId: p.fbPageId,
              pageName: p.pageName,
              createdAt: '2026-10-06T10:00:00.000Z',
              updatedAt: '2026-10-06T10:00:00.000Z',
              followersGained: 0,
              currentFollowers: 100,
              followersCount: 100,
              startingFollowers: 100,
              category: 'Tech',
              status: 'active',
              tasks: [],
              accountDisplayName: 'Sarah Connor',
              profilePictureUrl: null,
              rateLimitedAt: null,
              timezone: 'Asia/Karachi',
            })),
          ],
          total: 1 + newPages.length,
        });
      }
      if (url.includes('/accounts')) {
        return jsonResponse({ accounts: [], total: 0 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
  }

  async function runImport(newPages: Array<{ id: string; fbPageId: string; pageName: string }>) {
    mockImportFlow(newPages);
    render(
      shellWrapper({
        pages: [
          makePage({
            id: existingView.id,
            pageName: 'Alpha Page',
            status: 'active',
            fbPageId: 'fb_page_1',
          }),
        ],
        accounts: [activeAccount],
        byocConfigured: true,
      })
    );
    fireEvent.click(screen.getByTestId('header-add-page-btn'));
    await screen.findByTestId('add-page-modal');
    fireEvent.click(screen.getByTestId(`account-checkbox-${activeAccount.id}`));
    fireEvent.click(screen.getByTestId('accounts-next-btn'));
    await screen.findByTestId('discovered-pages-list');
    for (const p of newPages) {
      fireEvent.click(screen.getByTestId(`discovered-page-checkbox-${activeAccount.id}-${p.fbPageId}`));
    }
    // Steps 3–4: pick a timezone, then accept the default posting time.
    const toTimezone = screen.getByTestId('pages-next-btn');
    await waitFor(() => expect((toTimezone as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(toTimezone);
    // Steps 3–4 are lazy-loaded, so the timezone list arrives a tick later.
    fireEvent.click(
      await screen.findByTestId('add-page-timezone-option-Asia/Karachi')
    );
    const toPostingTimes = screen.getByTestId('continue-to-posting-times-btn');
    await waitFor(() =>
      expect((toPostingTimes as HTMLButtonElement).disabled).toBe(false)
    );
    fireEvent.click(toPostingTimes);
    const confirm = screen.getByTestId('confirm-add-pages-btn');
    await waitFor(() => expect((confirm as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(confirm);
  }

  it('one import: toast says "1 Facebook Page added", exactly the new card is gold, no banner, highlight clears', async () => {
    const newPage = {
      id: '66666666-6666-4666-8666-666666666666',
      fbPageId: 'fb_page_201',
      pageName: 'Skynet AI Daily',
    };
    await runImport([newPage]);

    const toastText = await screen.findByText('1 Facebook Page added');
    // Import success toast is visibly green: green-tinted background +
    // green border on the toast element itself (flow-scoped success slot).
    const toastEl = toastText.closest('[data-sonner-toast]');
    expect(toastEl).not.toBeNull();
    expect(toastEl!.className).toContain('border-brand-emerald');
    expect(toastEl!.className).toContain('bg-brand-emerald/15');
    expect(screen.queryByTestId('pages-feedback-banner')).toBeNull();
    expect(screen.getByTestId('inapp-schedule-grid')).toBeTruthy();

    const newCard = await screen.findByTestId(`page-card-${newPage.id}`);
    expect(newCard.getAttribute('data-highlighted')).toBe('true');
    expect(
      screen.getByTestId(`page-card-${existingView.id}`).getAttribute('data-highlighted')
    ).toBeNull();

    // Highlight lasts while the toast shows (5s), then clears.
    await waitFor(
      () => expect(newCard.getAttribute('data-highlighted')).toBeNull(),
      { timeout: 8000 }
    );
  }, 15000);

  it('three imports: toast says "3 Facebook Pages added" and all three new cards are gold', async () => {
    const newPages = [
      { id: '66666666-6666-4666-8666-666666666666', fbPageId: 'fb_page_201', pageName: 'Page One' },
      { id: '55555555-5555-4555-8555-555555555555', fbPageId: 'fb_page_202', pageName: 'Page Two' },
      { id: '44444444-4444-4444-8444-444444444444', fbPageId: 'fb_page_203', pageName: 'Page Three' },
    ];
    await runImport(newPages);

    await screen.findByText('3 Facebook Pages added');
    expect(screen.queryByTestId('pages-feedback-banner')).toBeNull();
    for (const p of newPages) {
      expect(
        (await screen.findByTestId(`page-card-${p.id}`)).getAttribute('data-highlighted')
      ).toBe('true');
    }
    expect(
      screen.getByTestId(`page-card-${existingView.id}`).getAttribute('data-highlighted')
    ).toBeNull();
    // 15s, like the 'one import' test above: the shell render
    // alone takes ~6s in jsdom on this VM.
  }, 15000);
});

describe('AddPageModal flow behaviour', () => {
  const fetchMock = vi.fn();

  /** How many times the modal called the live discover route. */
  function discoverCallCount() {
    return fetchMock.mock.calls.filter(([url]) =>
      String(url).includes('/pages/discover')
    ).length;
  }

  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('pick account → discover → select page → timezone → posting times → import calls onSuccess and closes', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/pages/discover')) {
        return jsonResponse({
          accountId: activeAccount.id,
          accountDisplayName: activeAccount.displayName,
          pages: [
            {
              fbPageId: 'fb_page_201',
              pageName: 'Skynet AI Daily',
              profilePictureUrl: null,
              category: 'Automation',
              currentFollowers: 4300,
              followersCount: 4300,
              tasks: [],
              isImported: false,
            },
            {
              fbPageId: 'fb_page_101',
              pageName: 'Cyberdyne Reels',
              profilePictureUrl: null,
              category: 'Tech',
              currentFollowers: 11200,
              followersCount: 11200,
              tasks: [],
              isImported: true,
            },
          ],
          total: 2,
        });
      }
      if (url.endsWith('/pages/import')) {
        return jsonResponse({
          success: true,
          importedCount: 1,
          pages: [
            {
              id: '44444444-4444-4444-8444-444444444444',
              fbPageId: 'fb_page_201',
              pageName: 'Skynet AI Daily',
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const onSuccess = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <AddPageModal
        subdomain="acme"
        open={true}
        onOpenChange={onOpenChange}
        accounts={[activeAccount]}
        onSuccess={onSuccess}
      />
    );

    fireEvent.click(screen.getByTestId(`account-checkbox-${activeAccount.id}`));
    fireEvent.click(screen.getByTestId('accounts-next-btn'));

    await screen.findByTestId('discovered-pages-list');
    // Spec 174 2A: the Schedule dialog discovers per-section.
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/tenant/acme/accounts/${activeAccount.id}/pages/discover?section=schedule`,
      expect.anything()
    );
    expect(screen.getByTestId(`already-added-${activeAccount.id}-fb_page_101`)).toBeTruthy();

    fireEvent.click(screen.getByTestId(`discovered-page-checkbox-${activeAccount.id}-fb_page_201`));
    const toTimezone = screen.getByTestId('pages-next-btn');
    await waitFor(() =>
      expect((toTimezone as HTMLButtonElement).disabled).toBe(false)
    );
    fireEvent.click(toTimezone);

    // Step 3 starts blank: Continue is disabled until a timezone is picked.
    // Steps 3–4 are lazy-loaded, so wait for the timezone list first.
    const toPostingTimes = await screen.findByTestId(
      'continue-to-posting-times-btn'
    );
    expect((toPostingTimes as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(
      await screen.findByTestId('add-page-timezone-option-Asia/Karachi')
    );
    await waitFor(() =>
      expect((toPostingTimes as HTMLButtonElement).disabled).toBe(false)
    );
    fireEvent.click(toPostingTimes);

    // Step 4 starts with one time, all post types selected.
    const confirm = screen.getByTestId('confirm-add-pages-btn');
    await waitFor(() => expect((confirm as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(onSuccess).toHaveBeenCalledWith({
        importedCount: 1,
        importedPageIds: ['44444444-4444-4444-8444-444444444444'],
        // K9: the shell lands the list on the imported account.
        accountId: activeAccount.id,
      })
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
    const importCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith('/pages/import')
    );
    expect(importCall).toBeTruthy();
    expect(importCall?.[1]?.method).toBe('POST');
    expect(importCall?.[1]?.body).toBe(
      JSON.stringify({
        accountId: activeAccount.id,
        selectedPageIds: ['fb_page_201'],
        timezone: 'Asia/Karachi',
        postingTimes: [
          {
            slotTime: '09:00',
            allowedFormats: ['reel', 'image', 'carousel', 'video', 'story', 'text'],
          },
        ],
      })
    );
  });

  it('expired accounts are hidden in bulk Add Page (spec 342)', () => {
    render(
      <AddPageModal
        subdomain="acme"
        open={true}
        onOpenChange={vi.fn()}
        accounts={[expiredAccount]}
      />
    );
    expect(screen.queryByTestId(`select-account-${expiredAccount.id}`)).toBeNull();
    expect(screen.getByText('No active Facebook accounts connected.')).toBeTruthy();
  });

  it('no active accounts shows the ADU empty notice (spec 342)', () => {
    render(
      <AddPageModal
        subdomain="acme"
        open={true}
        onOpenChange={vi.fn()}
        accounts={[]}
      />
    );
    expect(screen.getByText('No active Facebook accounts connected.')).toBeTruthy();
  });

  it('discovery failure surfaces the inline error state, never silently', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'boom' }, 500));
    render(
      <AddPageModal
        subdomain="acme"
        open={true}
        onOpenChange={vi.fn()}
        accounts={[activeAccount]}
      />
    );

    fireEvent.click(screen.getByTestId(`account-checkbox-${activeAccount.id}`));
    fireEvent.click(screen.getByTestId('accounts-next-btn'));
    // K9: the failure renders as step 2's own error + Retry — not
    // the modal banner, and never the "no discovered pages" empty
    // state alongside the error (which would read as "this
    // account has no pages").
    // Spec 226: a 500 is transient, so the discover is tried 3
    // times before the error renders — and the error is the busy
    // message, never the connection message.
    const error = await screen.findByTestId(`discover-error-${activeAccount.id}`, {}, { timeout: 5000 });
    expect(error.textContent).toContain(
      "Facebook was busy and couldn't load this account's pages. Please try again."
    );
    expect(error.textContent).not.toContain('check the account connection');
    expect(screen.queryByText('No pages on the selected accounts.')).toBeNull();
    expect(screen.getByTestId(`discover-retry-${activeAccount.id}`)).toBeTruthy();
    expect(discoverCallCount()).toBe(3);
  });

  it('a 429 that fails once recovers on retry and loads the pages (spec 226)', async () => {
    let discoverCalls = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/pages/discover')) {
        discoverCalls += 1;
        if (discoverCalls === 1) {
          return jsonResponse(
            {
              error: 'Too many requests. Please wait 1 seconds before trying again.',
              retryAfterSeconds: 1,
            },
            429
          );
        }
        return jsonResponse({
          accountId: activeAccount.id,
          accountDisplayName: activeAccount.displayName,
          pages: [
            {
              fbPageId: 'fb_page_201',
              pageName: 'Skynet AI Daily',
              profilePictureUrl: null,
              category: 'Automation',
              currentFollowers: 4300,
              followersCount: 4300,
              tasks: [],
              isImported: false,
            },
          ],
          total: 2,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    render(
      <AddPageModal
        subdomain="acme"
        open={true}
        onOpenChange={vi.fn()}
        accounts={[activeAccount]}
      />
    );

    fireEvent.click(screen.getByTestId(`account-checkbox-${activeAccount.id}`));
    fireEvent.click(screen.getByTestId('accounts-next-btn'));
    await screen.findByTestId('discovered-pages-list', {}, { timeout: 5000 });
    expect(screen.getByText('Skynet AI Daily')).toBeTruthy();
    expect(screen.queryByTestId(`discover-error-${activeAccount.id}`)).toBeNull();
    // Exactly two discover calls: the failed first attempt + the retry.
    expect(discoverCallCount()).toBe(2);
  });

  it('a transient 500 that fails once recovers on retry and loads the pages (spec 226)', async () => {
    let discoverCalls = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/pages/discover')) {
        discoverCalls += 1;
        if (discoverCalls === 1) {
          return jsonResponse({ error: 'boom' }, 500);
        }
        return jsonResponse({
          accountId: activeAccount.id,
          accountDisplayName: activeAccount.displayName,
          pages: [
            {
              fbPageId: 'fb_page_201',
              pageName: 'Skynet AI Daily',
              profilePictureUrl: null,
              category: 'Automation',
              currentFollowers: 4300,
              followersCount: 4300,
              tasks: [],
              isImported: false,
            },
          ],
          total: 2,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    render(
      <AddPageModal
        subdomain="acme"
        open={true}
        onOpenChange={vi.fn()}
        accounts={[activeAccount]}
      />
    );

    fireEvent.click(screen.getByTestId(`account-checkbox-${activeAccount.id}`));
    fireEvent.click(screen.getByTestId('accounts-next-btn'));
    await screen.findByTestId('discovered-pages-list', {}, { timeout: 5000 });
    expect(screen.getByText('Skynet AI Daily')).toBeTruthy();
    expect(screen.queryByTestId(`discover-error-${activeAccount.id}`)).toBeNull();
    expect(discoverCallCount()).toBe(2);
  });

  it('a 429 that never clears ends in the busy message, not the connection message (spec 226)', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          error: 'Too many requests. Please wait 1 seconds before trying again.',
          retryAfterSeconds: 1,
        },
        429
      )
    );
    render(
      <AddPageModal
        subdomain="acme"
        open={true}
        onOpenChange={vi.fn()}
        accounts={[activeAccount]}
      />
    );

    fireEvent.click(screen.getByTestId(`account-checkbox-${activeAccount.id}`));
    fireEvent.click(screen.getByTestId('accounts-next-btn'));
    const error = await screen.findByTestId(`discover-error-${activeAccount.id}`, {}, { timeout: 5000 });
    expect(error.textContent).toContain(
      "Facebook was busy and couldn't load this account's pages. Please try again."
    );
    expect(error.textContent).not.toContain('check the account connection');
    // The busy message never gains a Reconnect tail: the account is
    // healthy, so the reconnect hint stays empty.
    expect(error.textContent).not.toContain('Reconnect');
    // The manual Retry is still there.
    expect(screen.getByTestId(`discover-retry-${activeAccount.id}`)).toBeTruthy();
    // Exactly three attempts: initial + two retries, then it stops.
    expect(discoverCallCount()).toBe(3);
  });

  it('the pages step does not render while a retry is still in flight (spec 226)', async () => {
    let discoverCalls = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/pages/discover')) {
        discoverCalls += 1;
        if (discoverCalls === 1) {
          return jsonResponse(
            {
              error: 'Too many requests. Please wait 2 seconds before trying again.',
              retryAfterSeconds: 2,
            },
            429
          );
        }
        return jsonResponse({
          accountId: activeAccount.id,
          accountDisplayName: activeAccount.displayName,
          pages: [
            {
              fbPageId: 'fb_page_201',
              pageName: 'Skynet AI Daily',
              profilePictureUrl: null,
              category: 'Automation',
              currentFollowers: 4300,
              followersCount: 4300,
              tasks: [],
              isImported: false,
            },
          ],
          total: 2,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    render(
      <AddPageModal
        subdomain="acme"
        open={true}
        onOpenChange={vi.fn()}
        accounts={[activeAccount]}
      />
    );

    fireEvent.click(screen.getByTestId(`account-checkbox-${activeAccount.id}`));
    fireEvent.click(screen.getByTestId('accounts-next-btn'));
    // The wait covers the retry: still discovering, no pages list
    // yet, no error yet — the 2s Retry-After holds the retry in flight.
    expect(screen.getByTestId('discover-progress')).toBeTruthy();
    expect(screen.queryByTestId('discovered-pages-list')).toBeNull();
    expect(screen.queryByTestId(`discover-error-${activeAccount.id}`)).toBeNull();
    // Once the retry lands, the pages render.
    await screen.findByTestId('discovered-pages-list', {}, { timeout: 5000 });
    expect(screen.getByText('Skynet AI Daily')).toBeTruthy();
    expect(discoverCallCount()).toBe(2);
  });
});
