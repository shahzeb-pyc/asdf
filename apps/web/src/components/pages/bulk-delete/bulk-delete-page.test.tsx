/**
 * Bulk Delete Posts shell (spec 213, rebuilt as a wizard in spec 218):
 * step gating and navigation, discovery, preview pre-select, inline
 * partial failure, clear-on-retry, and the client-driven delete run —
 * against the mocked API client. Fake timers drive the 60-second
 * pause between batches; the clock advances only when the test says
 * so, so the pause is proven rather than waited out. Async UI is
 * awaited by advancing the clock, never by real time.
 */
import React, { act } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { BulkDeletePage } from './bulk-delete-page';
import { ApiError } from '@/lib/api/errors';

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const EXPIRED_ID = '22222222-2222-4222-8222-222222222222';

const accountsResponse = {
  accounts: [
    {
      id: ACCOUNT_ID,
      fbAccountId: 'fb-acc-1',
      displayName: 'Shahzeb Malik',
      profilePictureUrl: null,
      gender: null,
      accountLink: null,
      status: 'active',
      tokenExpiresAt: null,
      totalConnectedPagesCount: 1,
      totalConnectedPages: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: EXPIRED_ID,
      fbAccountId: 'fb-acc-2',
      displayName: 'Old Account',
      profilePictureUrl: null,
      gender: null,
      accountLink: null,
      status: 'expired',
      tokenExpiresAt: '2025-01-01T00:00:00.000Z',
      totalConnectedPagesCount: 0,
      totalConnectedPages: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ],
  total: 2,
};

const discoverResponse = {
  accountId: ACCOUNT_ID,
  accountDisplayName: 'Shahzeb Malik',
  pages: [
    {
      fbPageId: '111',
      pageName: 'Morning Recipes',
      profilePictureUrl: null,
      category: null,
      currentFollowers: 100,
      followersCount: 100,
      tasks: [],
      isImported: false,
    },
  ],
  total: 1,
};

function candidates(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `111_${i + 1}`,
    type: 'posts' as const,
    title: `Post ${i + 1}`,
    createdTime: '2026-01-01T00:00:00+0000',
    permalinkUrl: null,
    previewImageUrl: null,
  }));
}

const apiMocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
}));
const apiGet = apiMocks.get;
const apiPost = apiMocks.post;
const reportErrorMock = vi.hoisted(() => vi.fn());

// The component classifies discover errors through the real
// `isApiError` (spec 226: a mocked `() => false` would make every
// error unretryable), while `api` itself stays mocked.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    api: apiMocks,
    buildTenantApiPath: (subdomain: string, path: string) => `/api/tenant/${subdomain}${path}`,
  };
});

vi.mock('@/lib/report-error', () => ({
  reportError: reportErrorMock,
}));

vi.mock('@/components/shared/ui/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock('next/image', () => ({
  default: () => null,
}));

vi.mock('next/link', () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <BulkDeletePage subdomain="acme" />
    </QueryClientProvider>,
  );
}

/** Flush pending queries/mutations by advancing the fake clock. */
async function tick(ms = 100) {
  // Fake timers: waitFor would deadlock, and state updates from the
  // async delete run happen outside fireEvent's act() scope — the clock
  // advance itself must be act-wrapped or React never flushes them.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** Walk the wizard to Step 3 with one page selected. */
async function goToPreview() {
  fireEvent.click(screen.getByText('Shahzeb Malik'));
  fireEvent.click(screen.getByRole('button', { name: /Continue \(1 account\)/ }));
  await tick();
  fireEvent.click(screen.getByText('Morning Recipes'));
  fireEvent.click(screen.getByRole('button', { name: /Continue \(1 page\)/ }));
  expect(screen.getByText('Smart Filter')).toBeInTheDocument();
}

beforeEach(() => {
  vi.useFakeTimers();
  apiGet.mockImplementation(async (path: string) => {
    if (path.includes('/pages/discover')) return discoverResponse;
    if (path.includes('/bulk-delete/content')) {
      return { items: candidates(25), paging: { after: null } };
    }
    return accountsResponse;
  });
  apiPost.mockImplementation(async (path: string, body: unknown) => {
    if (path.includes('/bulk-delete/preview')) {
      return { total: 25, candidates: candidates(25) };
    }
    if (path.includes('/bulk-delete/batch-delete')) {
      const ids = (body as { contentIds: string[] }).contentIds;
      const results = ids.map((id) => {
        if (id === '111_25') return { id, success: false, error: 'Failed to delete' };
        if (id === '111_24') return { id, success: true, alreadyDeleted: true };
        return { id, success: true };
      });
      return {
        total: ids.length,
        succeeded: results.filter((r) => r.success).length,
        failed: results.filter((r) => !r.success).length,
        results,
      };
    }
    throw new Error(`unexpected POST ${path}`);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('BulkDeletePage', () => {
  it('gates each step: Continue is disabled until something is selected', async () => {
    renderPage();
    await tick();
    // Step 1: nothing selected yet — Continue is disabled.
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    expect(screen.getByRole('button', { name: /Continue \(1 account\)/ })).not.toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /Continue \(1 account\)/ }));
    await tick();
    // Step 2: no page selected yet — Continue is disabled again.
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    fireEvent.click(screen.getByText('Morning Recipes'));
    expect(screen.getByRole('button', { name: /Continue \(1 page\)/ })).not.toBeDisabled();
  });

  it('moves between steps without losing the selection', async () => {
    renderPage();
    await tick();
    await goToPreview();
    fireEvent.click(screen.getByRole('button', { name: 'Preview Targets' }));
    await tick();
    expect(screen.getByText('Items Found')).toBeInTheDocument();
    // Stepper back to Pages: the page is still selected.
    fireEvent.click(screen.getByRole('button', { name: /Pages/ }));
    expect(screen.getByText('Morning Recipes')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Continue \(1 page\)/ })).not.toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /Continue \(1 page\)/ }));
    expect(screen.getByText('Smart Filter')).toBeInTheDocument();
    // The preview is still there — no re-preview was needed.
    expect(screen.getByText('Items Found')).toBeInTheDocument();
    // Change selection returns to Step 1 with the account still selected.
    fireEvent.click(screen.getByRole('button', { name: 'Change selection' }));
    expect(screen.getByRole('button', { name: /Continue \(1 account\)/ })).not.toBeDisabled();
  });

  it('discovers pages, previews with everything pre-selected, and shows no dialog', async () => {
    renderPage();
    await tick();
    expect(screen.getByText('Shahzeb Malik')).toBeInTheDocument();
    // Expired accounts render in the needs-attention section, not in
    // the picker — and are not selectable (no checkbox).
    expect(screen.getByText('Old Account')).toBeInTheDocument();
    expect(screen.getByText('Session expired')).toBeInTheDocument();
    expect(screen.getByText('Needs attention')).toBeInTheDocument();

    await goToPreview();

    fireEvent.click(screen.getByRole('button', { name: 'Preview Targets' }));
    await tick();
    expect(screen.getByText('Items Found')).toBeInTheDocument();
    expect(screen.getByText('25 items selected')).toBeInTheDocument();
    // No confirmation dialog anywhere before deleting.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText(/are you sure/i)).not.toBeInTheDocument();
  });

  it('preview survives a failing page: the other page still loads, pre-selected, and the failed page is named', async () => {
    const twoPageDiscover = {
      ...discoverResponse,
      pages: [
        ...discoverResponse.pages,
        {
          fbPageId: '222',
          pageName: 'Evening Bakes',
          profilePictureUrl: null,
          category: null,
          currentFollowers: 50,
          followersCount: 50,
          tasks: [],
          isImported: false,
        },
      ],
      total: 2,
    };
    apiGet.mockImplementation(async (path: string) => {
      if (path.includes('/pages/discover')) return twoPageDiscover;
      if (path.includes('/bulk-delete/content')) {
        return { items: candidates(25), paging: { after: null } };
      }
      return accountsResponse;
    });
    apiPost.mockImplementation(async (path: string, body: unknown) => {
      if (path.includes('/bulk-delete/preview')) {
        if ((body as { pageId: string }).pageId === '222') {
          throw new Error('Page access token has expired.');
        }
        return { total: 25, candidates: candidates(25) };
      }
      throw new Error(`unexpected POST ${path}`);
    });

    renderPage();
    await tick();
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(screen.getByRole('button', { name: /Continue \(1 account\)/ }));
    await tick();
    fireEvent.click(screen.getByText('Morning Recipes'));
    fireEvent.click(screen.getByText('Evening Bakes'));
    fireEvent.click(screen.getByRole('button', { name: /Continue \(2 pages\)/ }));
    expect(screen.getByText('Smart Filter')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Preview Targets' }));
    await tick();

    // The working page's candidates still render, pre-selected —
    // 25, not 50, so the failed page contributed nothing.
    expect(screen.getByText('Items Found')).toBeInTheDocument();
    expect(screen.getByText('Post 1')).toBeInTheDocument();
    expect(screen.getByText('25 items selected')).toBeInTheDocument();
    // The failed page is named with its reason, and there is no
    // generic all-failed error.
    expect(
      screen.getByText(/Evening Bakes.*Page access token has expired/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't preview posts to delete/)).not.toBeInTheDocument();
  });

  it('an all-fail Preview Targets re-run clears the stale preview', async () => {
    renderPage();
    await tick();
    await goToPreview();
    fireEvent.click(screen.getByRole('button', { name: 'Preview Targets' }));
    await tick();
    expect(screen.getByText('Post 1')).toBeInTheDocument();
    expect(screen.getByText('25 items selected')).toBeInTheDocument();

    // Now every page fails.
    apiPost.mockImplementation(async (path: string) => {
      if (path.includes('/bulk-delete/preview')) {
        throw new Error('Page access token has expired.');
      }
      throw new Error(`unexpected POST ${path}`);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Preview Targets' }));
    await tick();

    // No stale results under the generic error, and the failed page
    // is still named.
    expect(screen.queryByText('Post 1')).not.toBeInTheDocument();
    expect(screen.queryByText('25 items selected')).not.toBeInTheDocument();
    expect(screen.getByText(/Couldn't preview posts to delete/)).toBeInTheDocument();
    expect(
      screen.getByText(/Morning Recipes.*Page access token has expired/),
    ).toBeInTheDocument();
  });

  it('deletes in batches of 20 with a 60s pause, and already-deleted counts as success', async () => {
    renderPage();
    await tick();
    await goToPreview();
    fireEvent.click(screen.getByRole('button', { name: 'Preview Targets' }));
    await tick();
    expect(screen.getByText('Items Found')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Delete Selected/ }));
    expect(screen.getByText('Executing Deletion')).toBeInTheDocument();

    // First batch (20) runs, then the pause countdown shows.
    await tick();
    expect(screen.getByText(/Waiting 60s/)).toBeInTheDocument();
    const batchCalls = () =>
      apiPost.mock.calls.filter(([path]) => String(path).includes('/bulk-delete/batch-delete'));
    expect(batchCalls()).toHaveLength(1);
    expect((batchCalls()[0]?.[1] as { contentIds: string[] }).contentIds).toHaveLength(20);
    // The batch carries the page the ids belong to (spec 218).
    expect((batchCalls()[0]?.[1] as { pageId: string }).pageId).toBe('111');

    // Advancing the clock through the pause runs the last batch of 5.
    await tick(60_000);
    await tick();
    expect(screen.getByText('Deletion complete')).toBeInTheDocument();
    expect(batchCalls()).toHaveLength(2);
    expect((batchCalls()[1]?.[1] as { contentIds: string[] }).contentIds).toHaveLength(5);

    // 24 succeeded (one of them already-deleted), 1 failed.
    expect(screen.getByText('24 deleted, 1 failed.')).toBeInTheDocument();
    expect(screen.getByText('Failed to delete')).toBeInTheDocument();
    expect(screen.getByText('111_25')).toBeInTheDocument();
    // The already-deleted id is NOT listed as a failure.
    expect(screen.queryByText('111_24')).not.toBeInTheDocument();

    // Closing the overlay leaves only the failed id selected, for retry.
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.getByText('1 items selected')).toBeInTheDocument();
  });

  it('manual curation loads live content and selection is shared', async () => {
    renderPage();
    await tick();
    await goToPreview();
    // Radix Tabs activate on focus (automatic mode); a bare fireEvent.click
    // never focuses the trigger, so the tab stays unselected. Focus first,
    // as a real mouse click would, then click.
    const manualTab = screen.getByRole('tab', { name: 'Manual Curation' });
    fireEvent.focus(manualTab);
    fireEvent.click(manualTab);
    await tick();
    expect(screen.getByText('Post 1')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Post 1'));
    expect(screen.getByText('1 items selected')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
    expect(screen.getByText('25 items selected')).toBeInTheDocument();
  });

  it('the floating delete bar shows only on the preview step', async () => {
    renderPage();
    await tick();
    await goToPreview();
    fireEvent.click(screen.getByRole('button', { name: 'Preview Targets' }));
    await tick();
    expect(screen.getByText('25 items selected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Delete Selected/ })).toBeInTheDocument();

    // Stepper back to Pages: the selection is kept, but the bar — and
    // its working Delete Selected button — must not follow.
    fireEvent.click(screen.getByRole('button', { name: /Pages/ }));
    expect(screen.queryByText(/items selected/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Delete Selected/ })).not.toBeInTheDocument();

    // Stepper back to Accounts too.
    fireEvent.click(screen.getByRole('button', { name: /Accounts/ }));
    expect(screen.queryByText(/items selected/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Delete Selected/ })).not.toBeInTheDocument();

    // Forward again: Continue from Accounts re-runs discovery (which
    // clears the page selection), so re-select the page and re-preview
    // — the bar returns.
    fireEvent.click(screen.getByRole('button', { name: /Continue \(1 account\)/ }));
    await tick();
    fireEvent.click(screen.getByText('Morning Recipes'));
    fireEvent.click(screen.getByRole('button', { name: /Continue \(1 page\)/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Preview Targets' }));
    await tick();
    expect(screen.getByText('Items Found')).toBeInTheDocument();
    expect(screen.getByText('25 items selected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Delete Selected/ })).toBeInTheDocument();
  });

  it('hides the floating bar when nothing is selected', async () => {
    renderPage();
    await tick();
    await goToPreview();
    fireEvent.click(screen.getByRole('button', { name: 'Preview Targets' }));
    await tick();
    expect(screen.getByText('25 items selected')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Clear selection'));
    expect(screen.queryByText(/items selected/)).not.toBeInTheDocument();
  });

  it('picker lists stay bounded with many accounts and pages (spec 219)', async () => {
    const manyAccounts = {
      accounts: Array.from({ length: 17 }, (_, i) => ({
        id: `00000000-0000-4000-8000-0000000000${String(i + 1).padStart(2, '0')}`,
        fbAccountId: `fb-acc-${i + 1}`,
        displayName: `Account ${i + 1}`,
        profilePictureUrl: null,
        gender: null,
        accountLink: null,
        status: 'active',
        tokenExpiresAt: null,
        totalConnectedPagesCount: 1,
        totalConnectedPages: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      })),
      total: 17,
    };
    const manyPagesDiscover = {
      ...discoverResponse,
      pages: Array.from({ length: 12 }, (_, i) => ({
        fbPageId: `10${i + 1}`,
        pageName: `Page ${i + 1}`,
        profilePictureUrl: null,
        category: null,
        currentFollowers: 100,
        followersCount: 100,
        tasks: [],
        isImported: false,
      })),
      total: 12,
    };
    apiGet.mockImplementation(async (path: string) => {
      if (path.includes('/pages/discover')) return manyPagesDiscover;
      if (path.includes('/bulk-delete/content')) {
        return { items: candidates(25), paging: { after: null } };
      }
      return manyAccounts;
    });

    renderPage();
    await tick();

    // All 17 accounts render — the list scrolls, it does not page.
    expect(screen.getByText('Account 17')).toBeInTheDocument();
    const accountsList = screen.getByTestId('bulk-delete-accounts-list');
    expect(accountsList.classList.contains('max-h-72')).toBe(true);
    expect(accountsList.classList.contains('overflow-y-auto')).toBe(true);

    // Step 2: the pages list is bounded the same way.
    fireEvent.click(screen.getByText('Account 1'));
    fireEvent.click(screen.getByRole('button', { name: /Continue \(1 account\)/ }));
    await tick();
    expect(screen.getByText('Page 12')).toBeInTheDocument();
    const pagesList = screen.getByTestId('bulk-delete-pages-list');
    expect(pagesList.classList.contains('max-h-72')).toBe(true);
    expect(pagesList.classList.contains('overflow-y-auto')).toBe(true);
  });

  it('a short picker list keeps the max cap but gets no fixed height (spec 219)', async () => {
    renderPage();
    await tick();
    // Default fixture: one selectable account. The cap is a max, not a
    // fixed height — the list stays content-sized, with no dead space.
    const accountsList = screen.getByTestId('bulk-delete-accounts-list');
    expect(accountsList.classList.contains('max-h-72')).toBe(true);
    expect(accountsList.classList.contains('h-72')).toBe(false);
  });

  it('a discover 429 recovers on retry and shows the pages, with no error (spec 226)', async () => {
    let discoverCalls = 0;
    apiGet.mockImplementation(async (path: string) => {
      if (path.includes('/pages/discover')) {
        discoverCalls += 1;
        if (discoverCalls === 1) {
          throw new ApiError(
            'http',
            'Too many requests. Please wait 1 seconds before trying again.',
            { status: 429, cause: { retryAfterSeconds: 1 } },
          );
        }
        return discoverResponse;
      }
      if (path.includes('/bulk-delete/content')) {
        return { items: candidates(25), paging: { after: null } };
      }
      return accountsResponse;
    });

    renderPage();
    await tick();
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(screen.getByRole('button', { name: /Continue \(1 account\)/ }));
    // The 429's Retry-After is 1s: advance the clock through the
    // retry, then flush — Step 2 renders only after the retry
    // settles, with the recovered pages.
    await tick(1000);
    await tick();
    expect(screen.getByText('Morning Recipes')).toBeInTheDocument();
    expect(screen.queryByText(/check the account connection/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Facebook was busy/)).not.toBeInTheDocument();
    expect(discoverCalls).toBe(2);
    // A transient that recovers is not an error: nothing reported.
    expect(reportErrorMock).not.toHaveBeenCalled();
  });

  it('an auth-dead 403 is not retried and keeps the connection message (spec 226)', async () => {
    let discoverCalls = 0;
    apiGet.mockImplementation(async (path: string) => {
      if (path.includes('/pages/discover')) {
        discoverCalls += 1;
        throw new ApiError('http', 'Forbidden', { status: 403 });
      }
      if (path.includes('/bulk-delete/content')) {
        return { items: candidates(25), paging: { after: null } };
      }
      return accountsResponse;
    });

    renderPage();
    await tick();
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(screen.getByRole('button', { name: /Continue \(1 account\)/ }));
    await tick();
    // A dead token is tried exactly once — retrying it cannot help.
    expect(discoverCalls).toBe(1);
    expect(screen.getByText(/check the account connection/)).toBeInTheDocument();
    expect(screen.queryByText(/Facebook was busy/)).not.toBeInTheDocument();
    expect(screen.getByText('Retry finding pages →')).toBeInTheDocument();
    expect(reportErrorMock).toHaveBeenCalledTimes(1);
  });

  it('a 429 that never clears ends in the busy message, not the connection message (spec 226)', async () => {
    let discoverCalls = 0;
    apiGet.mockImplementation(async (path: string) => {
      if (path.includes('/pages/discover')) {
        discoverCalls += 1;
        throw new ApiError(
          'http',
          'Too many requests. Please wait 1 seconds before trying again.',
          { status: 429, cause: { retryAfterSeconds: 1 } },
        );
      }
      if (path.includes('/bulk-delete/content')) {
        return { items: candidates(25), paging: { after: null } };
      }
      return accountsResponse;
    });

    renderPage();
    await tick();
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(screen.getByRole('button', { name: /Continue \(1 account\)/ }));
    // Exactly three attempts: initial + two retries, each waiting
    // out the 1s Retry-After — then it stops.
    await tick(2000);
    await tick();
    expect(discoverCalls).toBe(3);
    expect(screen.getByText(/Facebook was busy/)).toBeInTheDocument();
    expect(screen.queryByText(/check the account connection/)).not.toBeInTheDocument();
    // The manual Retry is still there, and the failure is reported
    // once — not once per attempt.
    expect(screen.getByText('Retry finding pages →')).toBeInTheDocument();
    expect(reportErrorMock).toHaveBeenCalledTimes(1);
  });
});
