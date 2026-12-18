/** @vitest-environment jsdom */
import * as React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AddPageDialog } from './adu-hub-page';

const ACCOUNTS = [
  { id: '11111111-1111-4111-8111-111111111111', external_account_id: 'fb-acc-111', display_name: 'Shahzeb Malik', avatar_url: null, status: 'active' },
  { id: '22222222-2222-4222-8222-222222222222', external_account_id: 'fb-acc-222', display_name: 'Example Account', avatar_url: null, status: 'active' },
  { id: 'a3', external_account_id: 'fb-acc-333', display_name: 'Old Account', avatar_url: null, status: 'expired' },
  { id: 'a4', external_account_id: 'fb-acc-444', display_name: 'Broken Account', avatar_url: null, status: 'error' },
];

const PAGES = [
  { id: 'p1', account_id: '11111111-1111-4111-8111-111111111111', external_destination_id: 'fb-page-101', name: 'Ellie Blossom', avatar_url: null, status: 'active', metadata: { category: 'Digital creator', current_followers: 1 } },
  { id: 'p2', account_id: '11111111-1111-4111-8111-111111111111', external_destination_id: 'fb-page-102', name: 'UK Videos', avatar_url: null, status: 'active', metadata: { category: 'Social media agency' } },
  { id: 'p5', account_id: '11111111-1111-4111-8111-111111111111', external_destination_id: 'fb-page-105', name: 'No Category Page', avatar_url: null, status: 'active', metadata: {} },
  { id: 'p3', account_id: '22222222-2222-4222-8222-222222222222', external_destination_id: 'fb-page-103', name: 'Example Page', avatar_url: null, status: 'active', metadata: { category: 'Example category', current_followers: 5000 } },
  { id: 'p4', account_id: 'a3', external_destination_id: 'fb-page-104', name: 'Stale Page', avatar_url: null, status: 'active', metadata: { category: 'Old', current_followers: 9 } },
  { id: 'p6', account_id: 'a4', external_destination_id: 'fb-page-106', name: 'Broken Page', avatar_url: null, status: 'active', metadata: { category: 'Broken', current_followers: 3 } },
  // Spec 307: a disconnected destination with an ADU config is NOT
  // linked — its config is a stale leftover, and the page must be
  // re-addable (no "Already added"). A PAUSED page (disconnected +
  // fb_status 'paused') IS still linked: pausing is a live state,
  // not a removal, and its config is live.
  { id: 'p7', account_id: '11111111-1111-4111-8111-111111111111', external_destination_id: 'fb-page-109', name: 'Disconnected ADU Page', avatar_url: null, status: 'disconnected', metadata: { category: 'Gone' } },
  { id: 'p8', account_id: '11111111-1111-4111-8111-111111111111', external_destination_id: 'fb-page-111', name: 'Paused ADU Page', avatar_url: null, status: 'disconnected', metadata: { category: 'Paused', fb_status: 'paused' } },
];

const CONFIGURED = [
  { destination_id: 'p1', source_platform: 'tiktok', source_username: 'sdf' },
  { destination_id: 'p7', source_platform: 'tiktok', source_username: 'gone' },
  { destination_id: 'p8', source_platform: 'tiktok', source_username: 'paused' },
];

function discoverPage(fbPageId: string, pageName: string, category: string | null, currentFollowers: number, isImported: boolean) {
  return {
    fbPageId,
    pageName,
    profilePictureUrl: null,
    category,
    currentFollowers,
    followersCount: currentFollowers,
    tasks: [],
    isImported,
  };
}

// Live Facebook pages per account, as the discover route returns
// them. fb-page-107 ("Janhvi Kapoor Lovers") has NO destinations
// row — step 2 must still show it. fb-page-108 ("Shared Page") is
// managed by BOTH accounts — step 2 must show it twice.
// UK Videos / Example Page carry isImported: true (they exist in
// `destinations` via another section) but have NO adu_config — the
// dialog must render them fresh, proving "Already added" comes
// from adu_configs only, never from isImported.
const DISCOVER: Record<string, unknown> = {
  '11111111-1111-4111-8111-111111111111': {
    accountId: '11111111-1111-4111-8111-111111111111',
    accountDisplayName: 'Shahzeb Malik',
    pages: [
      discoverPage('fb-page-101', 'Ellie Blossom', 'Digital creator', 1, true),
      discoverPage('fb-page-102', 'UK Videos', 'Social media agency', 0, true),
      discoverPage('fb-page-105', 'No Category Page', null, 0, false),
      discoverPage('fb-page-107', 'Janhvi Kapoor Lovers', 'Actor', 23099, false),
      discoverPage('fb-page-108', 'Shared Page', 'Shared', 12, false),
    ],
    total: 5,
    truncated: false,
    partial: false,
    droppedCount: 0,
  },
  '22222222-2222-4222-8222-222222222222': {
    accountId: '22222222-2222-4222-8222-222222222222',
    accountDisplayName: 'Example Account',
    pages: [
      discoverPage('fb-page-103', 'Example Page', 'Example category', 5000, true),
      discoverPage('fb-page-108', 'Shared Page', 'Shared', 12, false),
    ],
    total: 2,
    truncated: false,
    partial: false,
    droppedCount: 0,
  },
};

function jsonResponse(body: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function mockFetch(
  postBodies: unknown[],
  discover: Record<string, unknown> = DISCOVER,
  // Per-account discover latency (ms) and forced error statuses, for the
  // spec-210 gating tests: a slow account must not be overtaken by the
  // pages view, and a 429 must surface as that account's error only.
  delays: Record<string, number> = {},
  errorStatuses: Record<string, number> = {},
  // Spec 222: per-account transient failures — the first `times`
  // discover calls for the account fail with `status` (and, for a
  // 429, `retryAfterSeconds`), then succeed. Lets a test prove a
  // transient failure recovers by retry instead of erroring, and
  // that a failure that never clears is tried exactly
  // DISCOVER_MAX_ATTEMPTS times.
  transient: Record<string, { status: number; times: number; retryAfterSeconds?: number }> = {},
) {
  const callCounts: Record<string, number> = {};
  return vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    if (init?.method === 'POST') {
      if (init.body) postBodies.push(JSON.parse(init.body));
      return jsonResponse({ created: [{ destinationId: 'x' }], failed: [] });
    }
    if (url.includes('/pages/discover')) {
      const accountId = url.split('/accounts/')[1]?.split('/')[0];
      if (accountId) callCounts[accountId] = (callCounts[accountId] ?? 0) + 1;
      const delay = accountId ? delays[accountId] ?? 0 : 0;
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      const fail = accountId ? transient[accountId] : undefined;
      if (fail && (callCounts[accountId] ?? 0) <= fail.times) {
        return jsonResponse(
          { error: 'Too many requests. Please wait 60 seconds before trying again.', retryAfterSeconds: fail.retryAfterSeconds ?? 1 },
          false,
          fail.status,
        );
      }
      const errorStatus = accountId ? errorStatuses[accountId] : undefined;
      if (errorStatus) {
        return jsonResponse({ error: 'Too many requests. Please wait 60 seconds before trying again.', retryAfterSeconds: 60 }, false, errorStatus);
      }
      const payload = accountId ? discover[accountId] : undefined;
      if (!payload) return jsonResponse({ error: 'Facebook account not found' }, false, 404);
      return jsonResponse(payload);
    }
    return jsonResponse({ accounts: ACCOUNTS, pages: PAGES, configured: CONFIGURED, migrationMissing: false });
  });
}

async function openDialog(
  postBodies: unknown[] = [],
  discover: Record<string, unknown> = DISCOVER,
  delays: Record<string, number> = {},
  errorStatuses: Record<string, number> = {},
  transient: Record<string, { status: number; times: number; retryAfterSeconds?: number }> = {},
) {
  const onCreated = vi.fn();
  const fetchMock = mockFetch(postBodies, discover, delays, errorStatuses, transient);
  vi.stubGlobal('fetch', fetchMock);
  render(
    <AddPageDialog subdomain="testws" open onOpenChange={() => {}} onCreated={onCreated} />
  );
  await screen.findByText('Shahzeb Malik');
  return { onCreated, fetchMock };
}

/** How many times the dialog called discover for one account. */
function discoverCallCount(fetchMock: ReturnType<typeof mockFetch>, accountId: string) {
  return fetchMock.mock.calls.filter(
    ([url]) => typeof url === 'string' && url.includes(`/accounts/${accountId}/pages/discover`),
  ).length;
}

function checkboxState(testId: string) {
  return screen.getByTestId(testId).getAttribute('data-state');
}

async function goToPagesStep() {
  fireEvent.click(screen.getByText('Shahzeb Malik'));
  fireEvent.click(screen.getByTestId('adu-accounts-next-btn'));
  await screen.findByTestId('adu-pages-list');
}

async function goToPostingStep(postBodies: unknown[] = []) {
  const { onCreated } = await openDialog(postBodies);
  await goToPagesStep();
  fireEvent.click(screen.getByTestId('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-102'));
  fireEvent.click(screen.getByTestId('adu-pages-next-btn'));
  await screen.findByText('Sources');
  fireEvent.change(screen.getByPlaceholderText('@username'), { target: { value: 'sdf' } });
  fireEvent.click(screen.getByTestId('adu-sources-next-btn'));
  await screen.findByText('Posting Time');
  return { onCreated };
}

describe('ADU Add Page dialog — live discovery', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch([]));
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('step 1 shows only active accounts, with ADU-only pages-linked counts', async () => {
    await openDialog();
    expect(screen.getByText('Step 1 of 4: Select Accounts')).toBeTruthy();
    expect(screen.getByText('Shahzeb Malik')).toBeTruthy();
    // ADU-only: Shahzeb has 2 ADU configs that count (p1 active +
    // p8 paused). The disconnected p7 does NOT count (spec 307):
    // its config is a stale leftover, not a live link. Example
    // Account has 0 — the old counts (3 and 1) counted every
    // section's destinations.
    expect(screen.getByText('2 pages linked')).toBeTruthy();
    expect(screen.getByText('0 pages linked')).toBeTruthy();
    // No account id and no page id anywhere in the picker.
    expect(screen.queryByText('fb-acc-111')).toBeNull();
    expect(screen.queryByText('fb-acc-222')).toBeNull();
    expect(screen.queryByText('fb-page-101')).toBeNull();
    expect(screen.queryByText('1 Connected')).toBeNull();
    // Expired / error accounts do not appear at all — no dimmed
    // sections, no Accounts link.
    expect(screen.queryByText(/Session expired/)).toBeNull();
    expect(screen.queryByText(/Connection issue/)).toBeNull();
    expect(screen.queryByTestId('adu-expired-account-a3')).toBeNull();
    expect(screen.queryByTestId('adu-error-account-a4')).toBeNull();
    expect(screen.queryByText('Go to Facebook Accounts')).toBeNull();
    expect(screen.queryByTestId('adu-account-checkbox-a3')).toBeNull();
    expect(screen.queryByTestId('adu-account-checkbox-a4')).toBeNull();
    // Next is gated on at least one account.
    expect((screen.getByTestId('adu-accounts-next-btn') as HTMLButtonElement).disabled).toBe(true);
  });

  it('clicking anywhere on an account row toggles it, not just the checkbox', async () => {
    await openDialog();
    // Click the account NAME (not the checkbox box) — the row toggles.
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    expect(checkboxState('adu-account-checkbox-11111111-1111-4111-8111-111111111111')).toBe('checked');
    expect((screen.getByTestId('adu-accounts-next-btn') as HTMLButtonElement).disabled).toBe(false);
    // Clicking the name again deselects.
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    expect(checkboxState('adu-account-checkbox-11111111-1111-4111-8111-111111111111')).toBe('unchecked');
    expect((screen.getByTestId('adu-accounts-next-btn') as HTMLButtonElement).disabled).toBe(true);
  });

  it('account search filters by name and select-all toggles all active accounts', async () => {
    await openDialog();
    fireEvent.change(screen.getByTestId('adu-accounts-search-input'), { target: { value: 'Example' } });
    expect(screen.queryByText('Shahzeb Malik')).toBeNull();
    expect(screen.getByText('Example Account')).toBeTruthy();
    fireEvent.change(screen.getByTestId('adu-accounts-search-input'), { target: { value: '' } });

    fireEvent.click(screen.getByTestId('adu-select-all-accounts-btn'));
    expect(checkboxState('adu-account-checkbox-11111111-1111-4111-8111-111111111111')).toBe('checked');
    expect(checkboxState('adu-account-checkbox-22222222-2222-4222-8222-222222222222')).toBe('checked');
    expect(screen.getByTestId('adu-select-all-accounts-btn').textContent).toBe('Deselect All');
    expect(screen.getByTestId('adu-select-all-accounts-btn').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByTestId('adu-select-all-accounts-btn'));
    expect(checkboxState('adu-account-checkbox-11111111-1111-4111-8111-111111111111')).toBe('unchecked');
    expect(checkboxState('adu-account-checkbox-22222222-2222-4222-8222-222222222222')).toBe('unchecked');
  });

  it('step 2 shows live discovered pages, including a page with no destinations row', async () => {
    await openDialog();
    await goToPagesStep();
    expect(screen.getByText('Step 2 of 4: Select Pages')).toBeTruthy();
    expect(screen.getByText('5 pages found')).toBeTruthy();
    expect(screen.getByText('Ellie Blossom')).toBeTruthy();
    expect(screen.getByText('UK Videos')).toBeTruthy();
    expect(screen.getByText('No Category Page')).toBeTruthy();
    // The bug: this page exists on Facebook but has no destinations
    // row, so the old destinations-only step 2 could never show it.
    expect(screen.getByText('Janhvi Kapoor Lovers')).toBeTruthy();
    expect(screen.getByText('Shared Page')).toBeTruthy();
    expect(screen.queryByText('Example Page')).toBeNull();
    expect(screen.queryByText('Stale Page')).toBeNull();
    // Every row names the account it came from.
    expect(screen.getAllByText('via Shahzeb Malik')).toHaveLength(5);

    // Back, add the second account, and the union grows — the page
    // both accounts manage appears twice, once per account.
    fireEvent.click(screen.getByTestId('adu-pages-back-btn'));
    fireEvent.click(screen.getByText('Example Account'));
    fireEvent.click(screen.getByTestId('adu-accounts-next-btn'));
    await screen.findByTestId('adu-pages-list');
    expect(screen.getByText('7 pages found')).toBeTruthy();
    expect(screen.getByText('Example Page')).toBeTruthy();
    expect(screen.getAllByText('Shared Page')).toHaveLength(2);
    expect(screen.getAllByText('via Shahzeb Malik')).toHaveLength(5);
    expect(screen.getAllByText('via Example Account')).toHaveLength(2);
    expect(screen.queryByText('Stale Page')).toBeNull();
    expect(screen.queryByText('Broken Page')).toBeNull();
  });

  it('already-configured pages are disabled, checked, and labelled Already added; select-all skips them', async () => {
    await openDialog();
    await goToPagesStep();
    const configuredBox = screen.getByTestId('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-101');
    expect(configuredBox.getAttribute('data-state')).toBe('checked');
    expect((configuredBox as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getAllByText('Already added')).toHaveLength(1);

    // UK Videos / Example Page carry discover's isImported: true
    // (they exist in `destinations` via another section) but have
    // NO adu_config — they must render fresh and selectable.
    const importedElsewhere = screen.getByTestId('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-102');
    expect(importedElsewhere.getAttribute('data-state')).toBe('unchecked');
    expect((importedElsewhere as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByTestId('adu-select-all-pages-btn'));
    expect(checkboxState('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-102')).toBe('checked');
    expect(screen.getByTestId('adu-select-all-pages-btn').textContent).toBe('Deselect All');
    fireEvent.click(screen.getByTestId('adu-select-all-pages-btn'));
    expect(checkboxState('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-102')).toBe('unchecked');
    // The configured row stays checked-and-disabled through select-all toggling.
    expect(checkboxState('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-101')).toBe('checked');
    expect((screen.getByTestId('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-101') as HTMLButtonElement).disabled).toBe(true);
  });

  // Spec 307: a disconnected page with a stale ADU config is
  // selectable again — NOT "Already added" — while an actively
  // configured page and a paused page stay "Already added". On
  // today's code the disconnected row says "Already added" and its
  // checkbox is disabled, so this test fails before the fix.
  it('a disconnected page with a stale config is selectable again; active and paused pages stay Already added', async () => {
    const accountA = DISCOVER['11111111-1111-4111-8111-111111111111'] as {
      accountId: string;
      accountDisplayName: string;
      pages: unknown[];
      total: number;
      truncated: boolean;
      partial: boolean;
      droppedCount: number;
    };
    const discoverWithLimbo = {
      ...DISCOVER,
      '11111111-1111-4111-8111-111111111111': {
        ...accountA,
        pages: [
          ...accountA.pages,
          discoverPage('fb-page-109', 'Disconnected ADU Page', 'Gone', 1200, true),
          discoverPage('fb-page-111', 'Paused ADU Page', 'Paused', 50, true),
        ],
        total: 7,
      },
    };
    await openDialog([], discoverWithLimbo);
    await goToPagesStep();

    // Two "Already added" labels: the active page (p1) and the
    // paused page (p8). The disconnected page (p7) carries none.
    expect(screen.getAllByText('Already added')).toHaveLength(2);

    // The disconnected page is enabled, unchecked, and pickable.
    const disconnectedBox = screen.getByTestId(
      'adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-109',
    );
    expect((disconnectedBox as HTMLButtonElement).disabled).toBe(false);
    expect(disconnectedBox.getAttribute('data-state')).toBe('unchecked');
    fireEvent.click(disconnectedBox);
    expect(disconnectedBox.getAttribute('data-state')).toBe('checked');

    // The paused page stays checked-and-disabled like the active one.
    const pausedBox = screen.getByTestId(
      'adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-111',
    );
    expect(pausedBox.getAttribute('data-state')).toBe('checked');
    expect((pausedBox as HTMLButtonElement).disabled).toBe(true);
  });

  it('page rows always show category and followers with the Pages fallback rule', async () => {
    await openDialog();
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(screen.getByText('Example Account'));
    fireEvent.click(screen.getByTestId('adu-accounts-next-btn'));
    await screen.findByTestId('adu-pages-list');
    expect(screen.getByText('Digital creator • 1 followers')).toBeTruthy();
    expect(screen.getByText('Social media agency • 0 followers')).toBeTruthy();
    expect(screen.getByText('Example category • 5,000 followers')).toBeTruthy();
    expect(screen.getByText('Facebook Page • 0 followers')).toBeTruthy();
    expect(screen.getByText('Actor • 23,099 followers')).toBeTruthy();
    expect(screen.queryByText('Already configured')).toBeNull();
  });

  it('page search filters by name only', async () => {
    await openDialog();
    await goToPagesStep();
    fireEvent.change(screen.getByTestId('adu-pages-search-input'), { target: { value: 'UK' } });
    expect(screen.queryByText('Ellie Blossom')).toBeNull();
    expect(screen.getByText('UK Videos')).toBeTruthy();
  });

  // Step-2 page order, spec 247: the sort reorders the listed pages
  // by followers across all selected accounts; default is today's
  // discover order. Account 1 discovers Ellie Blossom (1),
  // UK Videos (0), No Category Page (0), Janhvi Kapoor Lovers
  // (23,099), Shared Page (12), in that order.
  function pageRowNames() {
    return screen
      .getAllByTestId(/^adu-page-row-/)
      .map((row) => row.querySelector('.font-semibold')?.textContent);
  }

  async function pickPageSort(user: ReturnType<typeof userEvent.setup>, option: string) {
    await user.click(screen.getByRole('combobox', { name: 'Sort pages by followers' }));
    await user.click(await screen.findByRole('option', { name: option }));
  }

  it('step 2 lists pages in discover order by default', async () => {
    await openDialog();
    await goToPagesStep();
    expect(screen.getByRole('combobox', { name: 'Sort pages by followers' })).toHaveTextContent('Default order');
    expect(pageRowNames()).toEqual([
      'Ellie Blossom',
      'UK Videos',
      'No Category Page',
      'Janhvi Kapoor Lovers',
      'Shared Page',
    ]);
  });

  it('step 2 sort Highest first orders rows by followers descending', async () => {
    const user = userEvent.setup();
    await openDialog();
    await goToPagesStep();
    await pickPageSort(user, 'Highest first');
    expect(pageRowNames()).toEqual([
      'Janhvi Kapoor Lovers',
      'Shared Page',
      'Ellie Blossom',
      'UK Videos',
      'No Category Page',
    ]);
  });

  it('step 2 sort Lowest first orders rows by followers ascending', async () => {
    const user = userEvent.setup();
    await openDialog();
    await goToPagesStep();
    await pickPageSort(user, 'Lowest first');
    expect(pageRowNames()).toEqual([
      'UK Videos',
      'No Category Page',
      'Ellie Blossom',
      'Shared Page',
      'Janhvi Kapoor Lovers',
    ]);
  });

  it('unknown followers show no segment and sort last both ways; a real 0 still shows (spec 347)', async () => {
    const user = userEvent.setup();
    const accountId = '11111111-1111-4111-8111-111111111111';
    const page = (fbPageId: string, pageName: string, followers: number | null) => ({
      fbPageId,
      pageName,
      profilePictureUrl: null,
      category: 'Creator',
      currentFollowers: followers,
      followersCount: followers,
      tasks: [],
      isImported: false,
    });
    await openDialog([], {
      [accountId]: {
        accountId,
        accountDisplayName: 'Shahzeb Malik',
        pages: [
          page('fb-page-201', 'Unknown Page', null),
          page('fb-page-202', 'Zero Page', 0),
          page('fb-page-203', 'Known Page', 500),
        ],
        total: 3,
        truncated: false,
        partial: false,
        droppedCount: 0,
      },
    });
    await goToPagesStep();
    // Unknown: category only, no fabricated "0 followers". Real 0
    // and known counts render exactly as before.
    expect(screen.getByText('Creator')).toBeTruthy();
    expect(screen.getByText('Creator • 0 followers')).toBeTruthy();
    expect(screen.getByText('Creator • 500 followers')).toBeTruthy();
    await pickPageSort(user, 'Highest first');
    expect(pageRowNames()).toEqual(['Known Page', 'Zero Page', 'Unknown Page']);
    await pickPageSort(user, 'Lowest first');
    expect(pageRowNames()).toEqual(['Zero Page', 'Known Page', 'Unknown Page']);
  });

  it('Select All still selects every selectable row after sorting', async () => {
    const user = userEvent.setup();
    await openDialog();
    await goToPagesStep();
    await pickPageSort(user, 'Highest first');
    fireEvent.click(screen.getByTestId('adu-select-all-pages-btn'));
    expect(checkboxState('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-102')).toBe('checked');
    expect(checkboxState('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-105')).toBe('checked');
    expect(checkboxState('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-107')).toBe('checked');
    expect(checkboxState('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-108')).toBe('checked');
    expect((screen.getByTestId('adu-pages-next-btn') as HTMLButtonElement).disabled).toBe(false);
  });

  it('deselecting an account drops its pages from the selection and gates step-2 Next', async () => {
    await openDialog();
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(screen.getByText('Example Account'));
    fireEvent.click(screen.getByTestId('adu-accounts-next-btn'));
    await screen.findByTestId('adu-pages-list');
    fireEvent.click(screen.getByTestId('adu-page-checkbox-22222222-2222-4222-8222-222222222222-fb-page-103'));
    expect(checkboxState('adu-page-checkbox-22222222-2222-4222-8222-222222222222-fb-page-103')).toBe('checked');

    fireEvent.click(screen.getByTestId('adu-pages-back-btn'));
    fireEvent.click(screen.getByText('Example Account'));
    fireEvent.click(screen.getByTestId('adu-accounts-next-btn'));
    await screen.findByTestId('adu-pages-list');
    expect(screen.queryByText('Example Page')).toBeNull();
    expect((screen.getByTestId('adu-pages-next-btn') as HTMLButtonElement).disabled).toBe(true);
  });

  it('Back preserves accounts and page selection', async () => {
    await openDialog();
    await goToPagesStep();
    fireEvent.click(screen.getByTestId('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-102'));
    fireEvent.click(screen.getByTestId('adu-pages-back-btn'));
    expect(checkboxState('adu-account-checkbox-11111111-1111-4111-8111-111111111111')).toBe('checked');
    fireEvent.click(screen.getByTestId('adu-accounts-next-btn'));
    await screen.findByTestId('adu-pages-list');
    expect(checkboxState('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-102')).toBe('checked');
  });

  it('step-2 Next is gated on at least one page', async () => {
    await openDialog();
    await goToPagesStep();
    expect((screen.getByTestId('adu-pages-next-btn') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-102'));
    expect((screen.getByTestId('adu-pages-next-btn') as HTMLButtonElement).disabled).toBe(false);
  });

  it('one account’s discover failure shows error + Retry for that account only', async () => {
    const discover: Record<string, unknown> = { '11111111-1111-4111-8111-111111111111': DISCOVER['11111111-1111-4111-8111-111111111111'] };
    const { onCreated } = await openDialog([], discover);
    expect(onCreated).toBeDefined();
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(screen.getByText('Example Account'));
    fireEvent.click(screen.getByTestId('adu-accounts-next-btn'));
    await screen.findByTestId('adu-discover-error-22222222-2222-4222-8222-222222222222');
    expect(screen.getByText(/Example Account: Couldn't load pages/)).toBeTruthy();
    // The healthy account's pages stay listed; no empty state
    // appears next to the error.
    expect(screen.getByText('Janhvi Kapoor Lovers')).toBeTruthy();
    expect(screen.queryByText('No pages on the selected accounts.')).toBeNull();

    // Retry after the account recovers: its pages join the list.
    discover['22222222-2222-4222-8222-222222222222'] = DISCOVER['22222222-2222-4222-8222-222222222222'];
    fireEvent.click(screen.getByTestId('adu-discover-retry-22222222-2222-4222-8222-222222222222'));
    await screen.findByText('Example Page');
    expect(screen.queryByTestId('adu-discover-error-22222222-2222-4222-8222-222222222222')).toBeNull();
    expect(screen.getByText('7 pages found')).toBeTruthy();
  });

  it('step 2 does not render until the slowest selected account settles (spec 210)', async () => {
    const { onCreated } = await openDialog([], DISCOVER, { '22222222-2222-4222-8222-222222222222': 200 });
    expect(onCreated).toBeDefined();
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(screen.getByText('Example Account'));
    fireEvent.click(screen.getByTestId('adu-accounts-next-btn'));
    // The gate holds: still on step 1, Next disabled with its spinner,
    // and no pages list yet — the fast account's pages must not appear
    // before the slow account settles, or Select All would miss them.
    expect(screen.getByText('Step 1 of 4: Select Accounts')).toBeTruthy();
    expect(screen.queryByTestId('adu-pages-list')).toBeNull();
    expect(screen.queryByText('Ellie Blossom')).toBeNull();
    expect((screen.getByTestId('adu-accounts-next-btn') as HTMLButtonElement).disabled).toBe(true);
    // Once the slow account settles, step 2 renders with both accounts.
    await screen.findByTestId('adu-pages-list');
    expect(screen.getByText('Step 2 of 4: Select Pages')).toBeTruthy();
    expect(screen.getByText('Ellie Blossom')).toBeTruthy();
    expect(screen.getByText('Example Page')).toBeTruthy();
  });

  it('a 429 on one account retries and loads its pages instead of erroring (spec 222)', async () => {
    const { onCreated, fetchMock } = await openDialog([], DISCOVER, {}, {}, { '22222222-2222-4222-8222-222222222222': { status: 429, times: 1, retryAfterSeconds: 1 } });
    expect(onCreated).toBeDefined();
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(screen.getByText('Example Account'));
    fireEvent.click(screen.getByTestId('adu-accounts-next-btn'));
    // The 429'd account recovers on retry: its pages join the list,
    // no error renders, and the step still advances — one failure
    // never blocks the others.
    await screen.findByTestId('adu-pages-list', {}, { timeout: 5000 });
    expect(screen.getByText('Example Page')).toBeTruthy();
    expect(screen.getByText('Ellie Blossom')).toBeTruthy();
    expect(screen.queryByTestId('adu-discover-error-22222222-2222-4222-8222-222222222222')).toBeNull();
    expect(screen.getByText('7 pages found')).toBeTruthy();
    // Exactly two discover calls: the failed first attempt + the retry.
    expect(discoverCallCount(fetchMock, '22222222-2222-4222-8222-222222222222')).toBe(2);
  });

  it('a transient 500 on one account retries and loads its pages (spec 222)', async () => {
    const { onCreated, fetchMock } = await openDialog([], DISCOVER, {}, {}, { '22222222-2222-4222-8222-222222222222': { status: 500, times: 1 } });
    expect(onCreated).toBeDefined();
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(screen.getByText('Example Account'));
    fireEvent.click(screen.getByTestId('adu-accounts-next-btn'));
    await screen.findByTestId('adu-pages-list', {}, { timeout: 5000 });
    expect(screen.getByText('Example Page')).toBeTruthy();
    expect(screen.queryByTestId('adu-discover-error-22222222-2222-4222-8222-222222222222')).toBeNull();
    expect(discoverCallCount(fetchMock, '22222222-2222-4222-8222-222222222222')).toBe(2);
  });

  it('an auth-dead 403 is not retried and keeps the connection message (spec 222)', async () => {
    const { onCreated, fetchMock } = await openDialog([], DISCOVER, {}, { '22222222-2222-4222-8222-222222222222': 403 });
    expect(onCreated).toBeDefined();
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(screen.getByText('Example Account'));
    fireEvent.click(screen.getByTestId('adu-accounts-next-btn'));
    await screen.findByTestId('adu-discover-error-22222222-2222-4222-8222-222222222222');
    expect(screen.getByText(/Example Account: Couldn't load pages/)).toBeTruthy();
    // A dead token is tried exactly once — retrying it cannot help.
    expect(discoverCallCount(fetchMock, '22222222-2222-4222-8222-222222222222')).toBe(1);
    expect(screen.getByText('Janhvi Kapoor Lovers')).toBeTruthy();
  });

  it('a 429 that never clears ends in the busy message, not the connection message (spec 222)', async () => {
    const { onCreated, fetchMock } = await openDialog([], DISCOVER, {}, {}, { '22222222-2222-4222-8222-222222222222': { status: 429, times: 5, retryAfterSeconds: 1 } });
    expect(onCreated).toBeDefined();
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(screen.getByText('Example Account'));
    fireEvent.click(screen.getByTestId('adu-accounts-next-btn'));
    await screen.findByTestId('adu-discover-error-22222222-2222-4222-8222-222222222222', {}, { timeout: 5000 });
    expect(screen.getByText(/Example Account: Facebook was busy/)).toBeTruthy();
    expect(screen.queryByText(/check the account connection/)).toBeNull();
    // The manual Retry is still there, and the healthy account's
    // pages stay listed.
    expect(screen.getByTestId('adu-discover-retry-22222222-2222-4222-8222-222222222222')).toBeTruthy();
    expect(screen.getByText('Janhvi Kapoor Lovers')).toBeTruthy();
    // Exactly three attempts: initial + two retries, then it stops.
    expect(discoverCallCount(fetchMock, '22222222-2222-4222-8222-222222222222')).toBe(3);
  });

  it('step 2 does not render while a retry is still in flight (spec 222)', async () => {
    const { onCreated } = await openDialog([], DISCOVER, {}, {}, { '22222222-2222-4222-8222-222222222222': { status: 429, times: 1, retryAfterSeconds: 2 } });
    expect(onCreated).toBeDefined();
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(screen.getByText('Example Account'));
    fireEvent.click(screen.getByTestId('adu-accounts-next-btn'));
    // The gate holds through the retry: still on step 1, Next
    // disabled with its spinner, and no pages list yet — the fast
    // account's pages must not appear before the retrying account
    // settles, or Select All would miss them.
    expect(screen.getByText('Step 1 of 4: Select Accounts')).toBeTruthy();
    expect(screen.queryByTestId('adu-pages-list')).toBeNull();
    expect(screen.queryByText('Ellie Blossom')).toBeNull();
    expect((screen.getByTestId('adu-accounts-next-btn') as HTMLButtonElement).disabled).toBe(true);
    // Once the retry lands, step 2 renders with both accounts.
    await screen.findByTestId('adu-pages-list', {}, { timeout: 5000 });
    expect(screen.getByText('Step 2 of 4: Select Pages')).toBeTruthy();
    expect(screen.getByText('Ellie Blossom')).toBeTruthy();
    expect(screen.getByText('Example Page')).toBeTruthy();
  });

  it('step 4 submits the existing shape for pages from the selected account', async () => {
    const postBodies: unknown[] = [];
    const { onCreated } = await openDialog(postBodies);
    await goToPagesStep();
    fireEvent.click(screen.getByTestId('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-102'));
    fireEvent.click(screen.getByTestId('adu-pages-next-btn'));
    await screen.findByText('Sources');

    fireEvent.change(screen.getByPlaceholderText('@username'), { target: { value: 'sdf' } });
    fireEvent.click(screen.getByTestId('adu-sources-next-btn'));
    await screen.findByText('Posting Time');
    fireEvent.click(screen.getByText('Start Automation'));
    await screen.findByText('Created 1 page.');
    expect(onCreated).toHaveBeenCalled();
    expect(postBodies).toHaveLength(1);
    const body = postBodies[0] as {
      items: { destinationId: string; sourcePlatform: string; sourceUsername: string }[];
      timezone: string;
      postsPerDay: number;
      scheduleType: string;
    };
    expect(body.items).toEqual([{ destinationId: 'p2', sourcePlatform: 'tiktok', sourceUsername: 'sdf' }]);
    expect(body.timezone).toBe('Asia/Karachi');
    expect(body.postsPerDay).toBe(1);
    expect(body.scheduleType).toBe('dailyrandom');
  });

  it('step 4 submits a never-imported page by discovered reference, not destination id', async () => {
    const postBodies: unknown[] = [];
    const { onCreated } = await openDialog(postBodies);
    await goToPagesStep();
    fireEvent.click(screen.getByTestId('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-107'));
    fireEvent.click(screen.getByTestId('adu-pages-next-btn'));
    await screen.findByText('Sources');

    fireEvent.change(screen.getByPlaceholderText('@username'), { target: { value: 'janhvi' } });
    fireEvent.click(screen.getByTestId('adu-sources-next-btn'));
    await screen.findByText('Posting Time');
    fireEvent.click(screen.getByText('Start Automation'));
    await screen.findByText('Created 1 page.');
    expect(onCreated).toHaveBeenCalled();
    expect(postBodies).toHaveLength(1);
    const body = postBodies[0] as {
      items: { discovered: { fbPageId: string; accountId: string }; sourcePlatform: string; sourceUsername: string }[];
    };
    expect(body.items).toEqual([
      { discovered: { fbPageId: 'fb-page-107', accountId: '11111111-1111-4111-8111-111111111111' }, sourcePlatform: 'tiktok', sourceUsername: 'janhvi' },
    ]);
  });

  it('step 3 shows sources only and its Next is gated on filled sources', async () => {
    const { onCreated } = await openDialog([]);
    await goToPagesStep();
    fireEvent.click(screen.getByTestId('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-102'));
    fireEvent.click(screen.getByTestId('adu-pages-next-btn'));
    await screen.findByText('Sources');
    expect(screen.getByText('Step 3 of 4: Sources')).toBeTruthy();
    // No schedule controls on the sources step, and no submit yet.
    expect(screen.queryByText('Posting Time')).toBeNull();
    expect(screen.queryByText('Random Posting Times')).toBeNull();
    expect(screen.queryByText('Posts Per Day')).toBeNull();
    expect(screen.queryByText('Start Automation')).toBeNull();
    // Next is blocked until every selected page has a source.
    expect((screen.getByTestId('adu-sources-next-btn') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText('@username'), { target: { value: 'sdf' } });
    expect((screen.getByTestId('adu-sources-next-btn') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId('adu-sources-next-btn'));
    await screen.findByText('Posting Time');
    expect(screen.getByText('Step 4 of 4: Posting Time')).toBeTruthy();
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('step 3 platform picker offers facebook, youtube, tiktok and instagram', async () => {
    const user = userEvent.setup();
    await openDialog([]);
    await goToPagesStep();
    fireEvent.click(screen.getByTestId('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-102'));
    fireEvent.click(screen.getByTestId('adu-pages-next-btn'));
    await screen.findByText('Sources');

    // Default platform for a new source row is still TikTok.
    expect(screen.getByRole('combobox')).toHaveTextContent('tiktok');

    await user.click(screen.getByRole('combobox'));
    const facebook = await screen.findByRole('option', { name: 'facebook' });
    const youtube = screen.getByRole('option', { name: 'youtube' });
    const tiktok = screen.getByRole('option', { name: 'tiktok' });
    const instagram = screen.getByRole('option', { name: 'instagram' });
    expect(facebook.getAttribute('data-disabled')).toBeNull();
    expect(youtube.getAttribute('data-disabled')).toBeNull();
    expect(tiktok.getAttribute('data-disabled')).toBeNull();
    expect(instagram.getAttribute('data-disabled')).toBeNull();
  });

  it('step 4 shows posting time only and Back keeps the sources and selection', async () => {
    await openDialog([]);
    await goToPagesStep();
    fireEvent.click(screen.getByTestId('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-102'));
    fireEvent.click(screen.getByTestId('adu-pages-next-btn'));
    await screen.findByText('Sources');
    fireEvent.change(screen.getByPlaceholderText('@username'), { target: { value: 'sdf' } });
    fireEvent.click(screen.getByTestId('adu-sources-next-btn'));
    await screen.findByText('Posting Time');
    // No source rows on the posting-time step.
    expect(screen.queryByPlaceholderText('@username')).toBeNull();
    expect(screen.queryByText('Sources')).toBeNull();
    // Back keeps the entered source.
    fireEvent.click(screen.getByTestId('adu-posting-back-btn'));
    await screen.findByText('Sources');
    expect((screen.getByPlaceholderText('@username') as HTMLInputElement).value).toBe('sdf');
    // Back again keeps the page selection.
    fireEvent.click(screen.getByTestId('adu-sources-back-btn'));
    await screen.findByTestId('adu-pages-list');
    expect(checkboxState('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-102')).toBe('checked');
  });

  it('step 4 Start Automation is blocked until separate schedules are complete', async () => {
    await openDialog([]);
    await goToPagesStep();
    fireEvent.click(screen.getByTestId('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-102'));
    fireEvent.click(screen.getByTestId('adu-pages-next-btn'));
    await screen.findByText('Sources');
    fireEvent.change(screen.getByPlaceholderText('@username'), { target: { value: 'sdf' } });
    fireEvent.click(screen.getByTestId('adu-sources-next-btn'));
    await screen.findByText('Posting Time');
    // The shared schedule is complete by default, so Start Automation
    // starts enabled — switching to per-page fixed times with empty
    // times blocks it until every page's times are filled.
    expect((screen.getByText('Start Automation') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByText('Set separately'));
    fireEvent.click(screen.getByText('Fixed Posting Times'));
    expect((screen.getByText('Start Automation') as HTMLButtonElement).disabled).toBe(true);
    const timeInput = document.querySelector('input[type="time"]') as HTMLInputElement;
    expect(timeInput).not.toBeNull();
    fireEvent.change(timeInput, { target: { value: '09:00' } });
    expect((screen.getByText('Start Automation') as HTMLButtonElement).disabled).toBe(false);
  });

  it('step 4 timezone is collapsed by default: a prominent summary, picker opens on Change', async () => {
    const postBodies: unknown[] = [];
    const { onCreated } = await goToPostingStep(postBodies);
    // No free-text timezone input remains anywhere in step 4.
    expect(document.querySelector('#adu-timezone')).toBeNull();
    expect(document.querySelector('#adu-bulk-11111111-1111-4111-8111-111111111111-fb-page-102-timezone')).toBeNull();
    // Collapsed by default: the summary shows the selected zone
    // prominently, and no picker list is rendered at all.
    const summary = screen.getByTestId('adu-timezone-summary');
    expect(summary.textContent).toMatch(/Posting Timezone/);
    expect(summary.textContent).toMatch(/Karachi/);
    expect(summary.textContent).toMatch(/Pakistan/);
    expect(summary.textContent).toMatch(/Asia\/Karachi/);
    expect(summary.textContent).toMatch(/UTC\+05:00/);
    expect(screen.queryByTestId('add-page-timezone-search-input')).toBeNull();
    expect(screen.queryByTestId('add-page-timezone-note')).toBeNull();
    // The shortened note, with no 5-hour promise.
    expect(screen.getByText('Balanced random times will be automatically generated upon saving.')).toBeTruthy();
    expect(screen.queryByText(/5-hour/)).toBeNull();
    // Change opens the full Pages picker; picking another zone
    // updates the summary and closes the list.
    fireEvent.click(screen.getByTestId('adu-timezone-change-btn'));
    const note = await screen.findByTestId('add-page-timezone-note');
    expect(note.textContent).toMatch(/Karachi/);
    fireEvent.change(screen.getByTestId('add-page-timezone-search-input'), { target: { value: 'Tokyo' } });
    fireEvent.click(await screen.findByTestId('add-page-timezone-option-Asia/Tokyo'));
    expect(screen.queryByTestId('add-page-timezone-search-input')).toBeNull();
    expect(screen.queryByTestId('add-page-timezone-note')).toBeNull();
    const updated = screen.getByTestId('adu-timezone-summary');
    expect(updated.textContent).toMatch(/Tokyo/);
    expect(updated.textContent).toMatch(/Japan/);
    expect(updated.textContent).toMatch(/Asia\/Tokyo/);
    fireEvent.click(screen.getByText('Start Automation'));
    await screen.findByText('Created 1 page.');
    expect(onCreated).toHaveBeenCalled();
    const body = postBodies[0] as { timezone: string; postsPerDay: number; scheduleType: string };
    expect(body.timezone).toBe('Asia/Tokyo');
    expect(body.postsPerDay).toBe(1);
    expect(body.scheduleType).toBe('dailyrandom');
  });

  it('step 4 closing the timezone picker without picking keeps the previous selection', async () => {
    await goToPostingStep();
    expect(screen.queryByTestId('add-page-timezone-search-input')).toBeNull();
    // Open, narrow the search, then close without picking.
    fireEvent.click(screen.getByTestId('adu-timezone-change-btn'));
    await screen.findByTestId('add-page-timezone-search-input');
    fireEvent.change(screen.getByTestId('add-page-timezone-search-input'), { target: { value: 'Tokyo' } });
    await screen.findByTestId('add-page-timezone-option-Asia/Tokyo');
    fireEvent.click(screen.getByTestId('adu-timezone-change-btn'));
    expect(screen.queryByTestId('add-page-timezone-search-input')).toBeNull();
    expect(screen.queryByTestId('add-page-timezone-note')).toBeNull();
    // The summary still shows the previous selection, and the
    // reopened picker is unfiltered.
    expect(screen.getByTestId('adu-timezone-summary').textContent).toMatch(/Asia\/Karachi/);
    fireEvent.click(screen.getByTestId('adu-timezone-change-btn'));
    await screen.findByTestId('add-page-timezone-search-input');
    expect(screen.getByTestId('add-page-timezone-option-Asia/Karachi')).toBeTruthy();
  });

  it('step 4 separate-scope timezone pickers open independently', async () => {
    await openDialog();
    // Two accounts, two pages — one per account.
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(screen.getByText('Example Account'));
    fireEvent.click(screen.getByTestId('adu-accounts-next-btn'));
    await screen.findByTestId('adu-pages-list');
    fireEvent.click(screen.getByTestId('adu-page-checkbox-11111111-1111-4111-8111-111111111111-fb-page-102'));
    fireEvent.click(screen.getByTestId('adu-page-checkbox-22222222-2222-4222-8222-222222222222-fb-page-103'));
    fireEvent.click(screen.getByTestId('adu-pages-next-btn'));
    await screen.findByText('Sources');
    for (const input of screen.getAllByPlaceholderText('@username')) {
      fireEvent.change(input, { target: { value: 'sdf' } });
    }
    fireEvent.click(screen.getByTestId('adu-sources-next-btn'));
    await screen.findByText('Posting Time');
    fireEvent.click(screen.getByText('Set separately'));
    const firstKey = '11111111-1111-4111-8111-111111111111:fb-page-102';
    const secondKey = '22222222-2222-4222-8222-222222222222:fb-page-103';
    // Both cards start collapsed: two summaries, no picker list —
    // the dialogue stays short even with many pages.
    expect(screen.getByTestId(`adu-timezone-${firstKey}-summary`).textContent).toMatch(/Asia\/Karachi/);
    expect(screen.getByTestId(`adu-timezone-${secondKey}-summary`).textContent).toMatch(/Asia\/Karachi/);
    expect(screen.queryByTestId('add-page-timezone-search-input')).toBeNull();
    expect(screen.queryByTestId('add-page-timezone-note')).toBeNull();
    // Opening the first card's picker leaves the second collapsed.
    fireEvent.click(screen.getByTestId(`adu-timezone-${firstKey}-change-btn`));
    await screen.findByTestId('add-page-timezone-search-input');
    expect(screen.getAllByTestId('add-page-timezone-search-input')).toHaveLength(1);
    expect(screen.getByTestId(`adu-timezone-${secondKey}-summary`).textContent).toMatch(/Asia\/Karachi/);
    // Picking in the first card updates only its summary and closes it.
    fireEvent.change(screen.getByTestId('add-page-timezone-search-input'), { target: { value: 'Tokyo' } });
    fireEvent.click(await screen.findByTestId('add-page-timezone-option-Asia/Tokyo'));
    expect(screen.queryByTestId('add-page-timezone-search-input')).toBeNull();
    expect(screen.getByTestId(`adu-timezone-${firstKey}-summary`).textContent).toMatch(/Asia\/Tokyo/);
    expect(screen.getByTestId(`adu-timezone-${secondKey}-summary`).textContent).toMatch(/Asia\/Karachi/);
  });

  it('step 4 Posts Per Day is a 1–12 dropdown that resizes the fixed times', async () => {
    const user = userEvent.setup();
    await goToPostingStep();
    fireEvent.click(screen.getByText('Fixed Posting Times'));
    // One time input for the default 1 post per day.
    expect(screen.getAllByTestId(/^adu-fixed-time-/)).toHaveLength(1);
    // The dropdown lists 1–12; picking 3 resizes the times to 3.
    await user.click(screen.getByTestId('adu-posts-per-day-select'));
    expect(screen.getByRole('option', { name: '12' })).toBeTruthy();
    await user.click(screen.getByRole('option', { name: '3' }));
    expect(screen.getByTestId('adu-posts-per-day-select').textContent).toContain('3');
    expect(screen.getAllByTestId(/^adu-fixed-time-/)).toHaveLength(3);
    // And back to 1 — a dropdown cannot be cleared or jump values.
    await user.click(screen.getByTestId('adu-posts-per-day-select'));
    await user.click(screen.getByRole('option', { name: '1' }));
    expect(screen.getByTestId('adu-posts-per-day-select').textContent).toContain('1');
    expect(screen.getAllByTestId(/^adu-fixed-time-/)).toHaveLength(1);
  });

  it('step 4 fixed times show a 12-hour preview and a duplicate warning', async () => {
    const user = userEvent.setup();
    await goToPostingStep();
    fireEvent.click(screen.getByText('Fixed Posting Times'));
    // The default 09:00 previews in 12-hour form.
    expect(screen.getByText('Posts will go out at 09:00 AM.')).toBeTruthy();
    // Two posts a day both default to 09:00 — both warn.
    await user.click(screen.getByTestId('adu-posts-per-day-select'));
    await user.click(screen.getByRole('option', { name: '2' }));
    expect(screen.getAllByText('Choose a different time for each posting time.')).toHaveLength(2);
    // Changing one clears the warning and updates its preview.
    fireEvent.change(screen.getByTestId('adu-fixed-time-1'), { target: { value: '10:00' } });
    expect(screen.queryByText('Choose a different time for each posting time.')).toBeNull();
    expect(screen.getByText('Posts will go out at 10:00 AM.')).toBeTruthy();
    expect(screen.getByText('Posts will go out at 09:00 AM.')).toBeTruthy();
  });

  it('step 4 separate scope uses the same pickers per page', async () => {
    const user = userEvent.setup();
    const postBodies: unknown[] = [];
    const { onCreated } = await goToPostingStep(postBodies);
    fireEvent.click(screen.getByText('Set separately'));
    // The shortened note, with no 5-hour promise.
    expect(screen.getByText('Balanced random times will be automatically generated upon saving.')).toBeTruthy();
    expect(screen.queryByText(/5-hour/)).toBeNull();
    const pageKey = '11111111-1111-4111-8111-111111111111:fb-page-102';
    // One collapsed timezone summary for the one selected page,
    // preselected — no picker list rendered by default.
    const summary = screen.getByTestId(`adu-timezone-${pageKey}-summary`);
    expect(summary.textContent).toMatch(/Karachi/);
    expect(summary.textContent).toMatch(/Asia\/Karachi/);
    expect(screen.queryByTestId('add-page-timezone-note')).toBeNull();
    expect(screen.queryByTestId('add-page-timezone-search-input')).toBeNull();
    // Open the per-page picker and pick Tokyo: the summary updates
    // and the list closes.
    fireEvent.click(screen.getByTestId(`adu-timezone-${pageKey}-change-btn`));
    await screen.findByTestId('add-page-timezone-search-input');
    fireEvent.change(screen.getByTestId('add-page-timezone-search-input'), { target: { value: 'Tokyo' } });
    fireEvent.click(await screen.findByTestId('add-page-timezone-option-Asia/Tokyo'));
    expect(screen.queryByTestId('add-page-timezone-search-input')).toBeNull();
    expect(screen.getByTestId(`adu-timezone-${pageKey}-summary`).textContent).toMatch(/Asia\/Tokyo/);
    // Per-page Posts Per Day is a dropdown; picking 2 gives two
    // fixed-time fields for that page.
    fireEvent.click(screen.getByText('Fixed Posting Times'));
    await user.click(screen.getByTestId(`adu-posts-per-day-select-${pageKey}`));
    await user.click(screen.getByRole('option', { name: '2' }));
    expect(screen.getAllByTestId(new RegExp(`^adu-fixed-time-${pageKey.replace(/:/g, '\\:')}-`))).toHaveLength(2);
    // Fill both times and submit: the per-page schedule carries the
    // picked timezone, count, and times.
    fireEvent.change(screen.getByTestId(`adu-fixed-time-${pageKey}-0`), { target: { value: '09:00' } });
    fireEvent.change(screen.getByTestId(`adu-fixed-time-${pageKey}-1`), { target: { value: '10:00' } });
    fireEvent.click(screen.getByText('Start Automation'));
    await screen.findByText('Created 1 page.');
    expect(onCreated).toHaveBeenCalled();
    const body = postBodies[0] as {
      items: { schedule: { timezone: string; postsPerDay: number; postingTimes: string[] } }[];
    };
    expect(body.items[0]?.schedule).toEqual({
      timezone: 'Asia/Tokyo',
      postsPerDay: 2,
      postingTimes: ['09:00', '10:00'],
    });
  });

  // Spec 343: clicking Next swaps the account list for the discover
  // progress view; the count ticks as accounts settle, Next is
  // disabled, and the subtitle stays on step 1 until step 2 opens.
  it('discover progress view replaces the account list and counts settled accounts', async () => {
    await openDialog([], DISCOVER, {
      '11111111-1111-4111-8111-111111111111': 200,
      '22222222-2222-4222-8222-222222222222': 700,
    });
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(screen.getByText('Example Account'));
    fireEvent.click(screen.getByTestId('adu-accounts-next-btn'));

    expect(await screen.findByText('Loading pages from 0 of 2 accounts…')).toBeTruthy();
    expect(screen.getByText('Pages from every selected account are loaded together.')).toBeTruthy();
    expect(screen.getByText('Step 1 of 4: Select Accounts')).toBeTruthy();
    // The account list is replaced, not kept visible.
    expect(screen.queryByTestId('adu-accounts-list')).toBeNull();
    expect(screen.queryByText('Shahzeb Malik')).toBeNull();
    expect((screen.getByTestId('adu-accounts-next-btn') as HTMLButtonElement).disabled).toBe(true);
    const bar = screen.getByTestId('adu-discover-progress-bar');
    expect(bar.getAttribute('aria-valuenow')).toBe('0');
    expect(bar.getAttribute('aria-valuemax')).toBe('2');

    // One account settled, one still loading: the count moves and
    // step 2 has not opened on the partial list.
    expect(await screen.findByText('Loading pages from 1 of 2 accounts…')).toBeTruthy();
    expect(screen.getByTestId('adu-discover-progress-bar').getAttribute('aria-valuenow')).toBe('1');
    expect(screen.queryByTestId('adu-pages-list')).toBeNull();

    // All settled: step 2 opens and the progress view is gone.
    await screen.findByTestId('adu-pages-list');
    expect(screen.getByText('Step 2 of 4: Select Pages')).toBeTruthy();
    expect(screen.queryByTestId('adu-discover-progress')).toBeNull();
  });

  it('a failed account counts toward the progress total and still errors on step 2', async () => {
    // Account B fails auth-dead (403, never retried) at once; A is
    // still loading, so the count reaching 1 of 2 can only be B.
    await openDialog(
      [],
      DISCOVER,
      { '11111111-1111-4111-8111-111111111111': 500 },
      { '22222222-2222-4222-8222-222222222222': 403 },
    );
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(screen.getByText('Example Account'));
    fireEvent.click(screen.getByTestId('adu-accounts-next-btn'));

    expect(await screen.findByText('Loading pages from 1 of 2 accounts…')).toBeTruthy();
    expect(screen.queryByTestId('adu-pages-list')).toBeNull();

    await screen.findByTestId('adu-pages-list');
    expect(screen.getByTestId('adu-discover-error-22222222-2222-4222-8222-222222222222')).toBeTruthy();
    expect(screen.getByTestId('adu-discover-retry-22222222-2222-4222-8222-222222222222')).toBeTruthy();
    // The healthy account's pages stay listed.
    expect(screen.getByText('Ellie Blossom')).toBeTruthy();
  });

  it('one account selected still shows the progress view (0 of 1)', async () => {
    await openDialog([], DISCOVER, { '11111111-1111-4111-8111-111111111111': 400 });
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(screen.getByTestId('adu-accounts-next-btn'));

    expect(await screen.findByText('Loading pages from 0 of 1 accounts…')).toBeTruthy();
    expect(screen.queryByTestId('adu-accounts-list')).toBeNull();
    expect((screen.getByTestId('adu-accounts-next-btn') as HTMLButtonElement).disabled).toBe(true);

    await screen.findByTestId('adu-pages-list');
    expect(screen.queryByTestId('adu-discover-progress')).toBeNull();
  });
});
