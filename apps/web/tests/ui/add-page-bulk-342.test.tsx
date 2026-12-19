/**
 * Spec 342 — bulk Add Page behavioural tests: multi-account select,
 * discover progress, union list, cap gate, per-page grouping, and
 * partial-failure result. Pins fail on the old single-account flow
 * (no account checkboxes, no combined list, no cap warning).
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

import { AddPageModal } from '@/components/pages/add-page-modal';
import {
  addPageCapState,
  createAddPagePostingTime,
  groupAddPageImports,
  runBounded,
  sortBulkRows,
  toBulkRows,
} from '@/components/pages/add-page-helpers';
import type { FacebookAccountItem } from '@/components/accounts/account-card';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useParams: () => ({ subdomain: 'acme' }),
  useSearchParams: () => new URLSearchParams(),
}));

const accountA: FacebookAccountItem = {
  id: '11111111-1111-4111-8111-111111111111',
  fbAccountId: 'fb_a',
  displayName: 'Alpha Account',
  profilePictureUrl: null,
  status: 'active',
  totalConnectedPagesCount: 9,
  scheduleConnectedPagesCount: 1,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
};
const accountB: FacebookAccountItem = {
  ...accountA,
  id: '22222222-2222-4222-8222-222222222222',
  fbAccountId: 'fb_b',
  displayName: 'Beta Account',
  scheduleConnectedPagesCount: 0,
};
const expiredAccount: FacebookAccountItem = {
  ...accountA,
  id: '33333333-3333-4333-8333-333333333333',
  displayName: 'Expired Account',
  status: 'expired',
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function discoverBody(account: FacebookAccountItem, pages: unknown[]) {
  return {
    accountId: account.id,
    accountDisplayName: account.displayName,
    pages,
    total: pages.length,
    truncated: false,
    partial: false,
    droppedCount: 0,
  };
}

const pagesA = [
  {
    fbPageId: 'p1',
    pageName: 'Already Page',
    profilePictureUrl: null,
    category: 'Tech',
    currentFollowers: 500,
    followersCount: 500,
    tasks: [],
    isImported: true,
  },
  {
    fbPageId: 'p2',
    pageName: 'Alpha Two',
    profilePictureUrl: null,
    category: 'Tech',
    currentFollowers: 10,
    followersCount: 10,
    tasks: [],
    isImported: false,
  },
];
const pagesB = [
  {
    fbPageId: 'p2',
    pageName: 'Beta Two Same Id',
    profilePictureUrl: null,
    category: 'Media',
    currentFollowers: 999,
    followersCount: 999,
    tasks: [],
    isImported: false,
  },
  {
    fbPageId: 'p3',
    pageName: 'Beta Three',
    profilePictureUrl: null,
    category: 'Media',
    currentFollowers: 50,
    followersCount: 50,
    tasks: [],
    isImported: false,
  },
];

describe('spec 342 helpers', () => {
  it('cap math, follower sort, import grouping, bounded runner', async () => {
    expect(addPageCapState(52, 40)).toEqual({
      selected: 52,
      remaining: 40,
      overBy: 12,
      overCap: true,
    });
    expect(addPageCapState(3, null).overCap).toBe(false);

    const rows = [
      ...toBulkRows(accountA, pagesA),
      ...toBulkRows(accountB, pagesB),
    ];
    expect(sortBulkRows(rows, 'Highest first')[0]?.pageName).toBe(
      'Beta Two Same Id'
    );
    expect(sortBulkRows(rows, 'Lowest first')[0]?.pageName).toBe('Alpha Two');

    const shared = [createAddPagePostingTime('09:00')];
    const different = [createAddPagePostingTime('18:30')];
    const selected = rows.filter((row) => !row.isImported);
    const groups = groupAddPageImports(selected, (key) =>
      key === `${accountB.id}:p2` ? different : shared
    );
    // A:1 call, B:2 calls (one page differs) — never one call per page
    // when schedules match.
    expect(groups).toHaveLength(3);
    expect(groups.map((g) => g.fbPageIds)).toEqual([['p2'], ['p2'], ['p3']]);

    let active = 0;
    let maxActive = 0;
    const results = await runBounded([1, 2, 3, 4, 5], 2, async (n) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return n * 2;
    });
    expect(results).toEqual([2, 4, 6, 8, 10]);
    expect(maxActive).toBeLessThanOrEqual(2);
  });
});

describe('spec 342 bulk Add Page flow', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('select-all accounts ignores search, progress counts settled accounts, union list, cap blocks, per-page grouping imports', async () => {
    const resolvers = new Map<string, (r: Response) => void>();
    const importBodies: Array<Record<string, unknown>> = [];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/pages/discover')) {
        const account = u.includes(accountA.id) ? accountA : accountB;
        return new Promise<Response>((resolve) => {
          resolvers.set(account.id, resolve);
        });
      }
      if (u.endsWith('/pages/import')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        importBodies.push(body);
        const ids = body.selectedPageIds as string[];
        return jsonResponse({
          success: true,
          importedCount: ids.length,
          pages: ids.map((fbPageId, i) => ({
            id: `44444444-4444-4444-8444-44444444444${i}`,
            fbPageId,
            pageName: fbPageId,
          })),
        });
      }
      throw new Error(`Unexpected fetch: ${u}`);
    });

    const onSuccess = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <AddPageModal
        subdomain="acme"
        open={true}
        onOpenChange={onOpenChange}
        accounts={[accountA, accountB, expiredAccount]}
        capRemaining={2}
        onSuccess={onSuccess}
      />
    );

    // Expired hidden; Schedule-only linked count (1, not all-section 9).
    expect(screen.queryByText('Expired Account')).toBeNull();
    expect(screen.getByText('1 page linked')).toBeTruthy();
    expect(screen.getByText('0 pages linked')).toBeTruthy();
    // Nothing ticked by default: Next disabled.
    expect(
      (screen.getByTestId('accounts-next-btn') as HTMLButtonElement).disabled
    ).toBe(true);

    // Search narrows the list, Select All still ticks every account.
    fireEvent.change(screen.getByTestId('accounts-search-input'), {
      target: { value: 'Alpha' },
    });
    expect(screen.queryByText('Beta Account')).toBeNull();
    fireEvent.click(screen.getByTestId('select-all-accounts-btn'));
    expect(screen.getByText('2 accounts selected')).toBeTruthy();
    fireEvent.click(screen.getByTestId('accounts-next-btn'));

    // Discover progress: 0 of 2, then 1 of 2, then the union list.
    expect(await screen.findByTestId('discover-progress')).toBeTruthy();
    expect(screen.getByText('Loading pages from 0 of 2 accounts…')).toBeTruthy();
    resolvers.get(accountA.id)?.(jsonResponse(discoverBody(accountA, pagesA)));
    await waitFor(() =>
      expect(
        screen.getByText('Loading pages from 1 of 2 accounts…')
      ).toBeTruthy()
    );
    resolvers.get(accountB.id)?.(jsonResponse(discoverBody(accountB, pagesB)));
    await screen.findByTestId('discovered-pages-list');

    // Union list: via labels, same fb id under both accounts = two rows,
    // already-added ticked+disabled.
    expect(screen.getAllByText('via Alpha Account')).toHaveLength(2);
    expect(screen.getAllByText('via Beta Account')).toHaveLength(2);
    expect(
      screen.getByTestId(`already-added-${accountA.id}-p1`)
    ).toBeTruthy();
    const importedCheckbox = screen.getByTestId(
      `discovered-page-checkbox-${accountA.id}-p1`
    ) as HTMLButtonElement;
    expect(importedCheckbox.disabled).toBe(true);
    expect(importedCheckbox.getAttribute('aria-checked')).toBe('true');

    // Page search + Select All ignores the filter and excludes imported.
    fireEvent.change(screen.getByTestId('modal-page-search-input'), {
      target: { value: 'Beta Three' },
    });
    fireEvent.click(screen.getByTestId('select-all-pages-btn'));
    const capNote = screen.getByTestId('add-page-cap-note');
    expect(capNote.textContent).toContain('3 pages selected · 2 slots left');
    expect(capNote.className).toContain('text-signal-critical');

    fireEvent.click(screen.getByTestId('pages-next-btn'));
    fireEvent.click(
      await screen.findByTestId('add-page-timezone-option-Asia/Karachi')
    );
    fireEvent.click(screen.getByTestId('continue-to-posting-times-btn'));

    // Over-cap warning verbatim; submit impossible.
    const warning = await screen.findByTestId('add-page-cap-warning');
    expect(warning.textContent).toBe(
      '3 pages selected · 2 slots left on your plan — deselect 1 page to continue.'
    );
    expect(
      (screen.getByTestId('confirm-add-pages-btn') as HTMLButtonElement)
        .disabled
    ).toBe(true);
    expect(importBodies).toHaveLength(0);

    // Back and deselect one page: within cap.
    fireEvent.click(screen.getByTestId('posting-times-back-btn'));
    fireEvent.click(screen.getByTestId('timezone-back-btn'));
    fireEvent.change(screen.getByTestId('modal-page-search-input'), {
      target: { value: '' },
    });
    fireEvent.click(
      screen.getByTestId(`discovered-page-checkbox-${accountB.id}-p3`)
    );
    expect(screen.getByTestId('add-page-cap-note').textContent).toContain(
      '2 pages selected · 2 slots left'
    );
    fireEvent.click(screen.getByTestId('pages-next-btn'));
    fireEvent.click(screen.getByTestId('continue-to-posting-times-btn'));
    await screen.findByTestId('timing-scope-separate-btn');
    expect(screen.queryByTestId('add-page-cap-warning')).toBeNull();

    // Per-page: change Beta's p2 time; Alpha p2 keeps shared seed.
    fireEvent.click(screen.getByTestId('timing-scope-separate-btn'));
    const betaTime = await screen.findByTestId(
      `per-page-${accountB.id}-p2-posting-time-input-0`
    );
    fireEvent.change(betaTime, { target: { value: '18:30' } });
    fireEvent.click(screen.getByTestId('confirm-add-pages-btn'));

    await waitFor(() => expect(onSuccess).toHaveBeenCalled());
    expect(onSuccess.mock.calls[0]?.[0].importedCount).toBe(2);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    // Two import calls (one per account), each with its own schedule.
    expect(importBodies).toHaveLength(2);
    const byAccount = new Map(importBodies.map((b) => [b.accountId, b]));
    expect(byAccount.get(accountA.id)?.selectedPageIds).toEqual(['p2']);
    expect(
      (byAccount.get(accountA.id)?.postingTimes as Array<{ slotTime: string }>)[0]
        ?.slotTime
    ).toBe('09:00');
    expect(byAccount.get(accountB.id)?.selectedPageIds).toEqual(['p2']);
    expect(
      (byAccount.get(accountB.id)?.postingTimes as Array<{ slotTime: string }>)[0]
        ?.slotTime
    ).toBe('18:30');
  });

  it('per-account discover error keeps other pages listed; retry recovers only that account; deselecting drops its selections', async () => {
    let betaAttempts = 0;
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.includes(`${accountA.id}/pages/discover`)) {
        return jsonResponse(discoverBody(accountA, pagesA));
      }
      if (u.includes(`${accountB.id}/pages/discover`)) {
        betaAttempts += 1;
        if (betaAttempts === 1) return jsonResponse({ error: 'boom' }, 403);
        return jsonResponse(discoverBody(accountB, pagesB));
      }
      throw new Error(`Unexpected fetch: ${u}`);
    });

    render(
      <AddPageModal
        subdomain="acme"
        open={true}
        onOpenChange={vi.fn()}
        accounts={[accountA, accountB]}
      />
    );
    fireEvent.click(screen.getByTestId('select-all-accounts-btn'));
    fireEvent.click(screen.getByTestId('accounts-next-btn'));

    const error = await screen.findByTestId(`discover-error-${accountB.id}`);
    expect(error.textContent).toContain('Beta Account:');
    // Alpha pages still listed.
    expect(screen.getByText('Alpha Two')).toBeTruthy();
    fireEvent.click(screen.getByTestId(`discover-retry-${accountB.id}`));
    await screen.findByText('Beta Three');
    expect(betaAttempts).toBe(2);

    // Select a Beta page, go back, deselect Beta: its selection drops.
    fireEvent.click(
      screen.getByTestId(`discovered-page-checkbox-${accountB.id}-p3`)
    );
    fireEvent.click(screen.getByTestId('pages-back-btn'));
    fireEvent.click(screen.getByTestId(`account-checkbox-${accountB.id}`));
    fireEvent.click(screen.getByTestId('accounts-next-btn'));
    await screen.findByTestId('discovered-pages-list');
    expect(screen.queryByText('Beta Three')).toBeNull();
    expect(
      (screen.getByTestId('pages-next-btn') as HTMLButtonElement).disabled
    ).toBe(true);
  });

  it('partial import failure names the account, dialog stays open with result banner', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes(`${accountA.id}/pages/discover`)) {
        return jsonResponse(discoverBody(accountA, pagesA));
      }
      if (u.includes(`${accountB.id}/pages/discover`)) {
        return jsonResponse(discoverBody(accountB, pagesB));
      }
      if (u.endsWith('/pages/import')) {
        const body = JSON.parse(String(init?.body)) as {
          accountId: string;
          selectedPageIds: string[];
        };
        if (body.accountId === accountB.id) {
          return jsonResponse({ error: 'boom' }, 500);
        }
        return jsonResponse({
          success: true,
          importedCount: 1,
          pages: [
            {
              id: '44444444-4444-4444-8444-444444444444',
              fbPageId: 'p2',
              pageName: 'Alpha Two',
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${u}`);
    });

    const onSuccess = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <AddPageModal
        subdomain="acme"
        open={true}
        onOpenChange={onOpenChange}
        accounts={[accountA, accountB]}
        onSuccess={onSuccess}
      />
    );
    fireEvent.click(screen.getByTestId('select-all-accounts-btn'));
    fireEvent.click(screen.getByTestId('accounts-next-btn'));
    await screen.findByTestId('discovered-pages-list');
    fireEvent.click(screen.getByTestId('select-all-pages-btn'));
    fireEvent.click(screen.getByTestId('pages-next-btn'));
    fireEvent.click(
      await screen.findByTestId('add-page-timezone-option-Asia/Karachi')
    );
    fireEvent.click(screen.getByTestId('continue-to-posting-times-btn'));
    await screen.findByTestId('confirm-add-pages-btn');
    fireEvent.click(screen.getByTestId('confirm-add-pages-btn'));

    const result = await screen.findByTestId('add-page-result');
    expect(result.textContent).toContain('Created 1 page.');
    expect(result.textContent).toContain('Failed: Beta Account:');
    expect(onSuccess).toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(screen.getByTestId('add-more-pages-btn')).toBeTruthy();
    fireEvent.click(screen.getByTestId('add-page-done-btn'));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe('spec 347 unknown followers', () => {
  const mixedPages = [
    {
      fbPageId: 'u1',
      pageName: 'Unknown One',
      profilePictureUrl: null,
      category: 'Tech',
      currentFollowers: null,
      followersCount: null,
      tasks: [],
      isImported: false,
    },
    {
      fbPageId: 'z1',
      pageName: 'Zero Page',
      profilePictureUrl: null,
      category: 'Tech',
      currentFollowers: 0,
      followersCount: 0,
      tasks: [],
      isImported: false,
    },
    {
      fbPageId: 'k1',
      pageName: 'Known Page',
      profilePictureUrl: null,
      category: 'Media',
      currentFollowers: 50,
      followersCount: 50,
      tasks: [],
      isImported: false,
    },
    {
      fbPageId: 'u2',
      pageName: 'Unknown Two',
      profilePictureUrl: null,
      category: 'Media',
      currentFollowers: null,
      followersCount: null,
      tasks: [],
      isImported: false,
    },
  ];

  it('toBulkRows passes unknown through as null, real 0 stays 0', () => {
    const rows = toBulkRows(accountA, mixedPages);
    expect(rows.map((r) => r.followers)).toEqual([null, 0, 50, null]);
  });

  it('sort: unknown last in both directions, known order, stable ties', () => {
    const rows = toBulkRows(accountA, mixedPages);
    expect(
      sortBulkRows(rows, 'Highest first').map((r) => r.pageName)
    ).toEqual(['Known Page', 'Zero Page', 'Unknown One', 'Unknown Two']);
    expect(
      sortBulkRows(rows, 'Lowest first').map((r) => r.pageName)
    ).toEqual(['Zero Page', 'Known Page', 'Unknown One', 'Unknown Two']);
    expect(sortBulkRows(rows, 'Default order')).toBe(rows);
  });

  it('row copy: unknown shows category only, real 0 shows 0 followers', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('/pages/discover')) {
        return jsonResponse(discoverBody(accountA, mixedPages));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    render(
      <AddPageModal
        subdomain="acme"
        open={true}
        onOpenChange={vi.fn()}
        accounts={[accountA]}
        capRemaining={10}
        onSuccess={vi.fn()}
      />
    );
    fireEvent.click(screen.getByTestId('select-all-accounts-btn'));
    fireEvent.click(screen.getByTestId('accounts-next-btn'));
    await screen.findByTestId('discovered-pages-list');
    const unknownRow = screen.getByTestId(
      `discovered-page-row-${accountA.id}-u1`
    );
    expect(unknownRow.textContent).toContain('Tech');
    expect(unknownRow.textContent).not.toContain('followers');
    const zeroRow = screen.getByTestId(`discovered-page-row-${accountA.id}-z1`);
    expect(zeroRow.textContent).toContain('0 followers');
    const knownRow = screen.getByTestId(
      `discovered-page-row-${accountA.id}-k1`
    );
    expect(knownRow.textContent).toContain('50 followers');
  });
});
