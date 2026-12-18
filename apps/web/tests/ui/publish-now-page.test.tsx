import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { PublishNowPage } from '@/components/pages/publish-now/publish-now-page';

/**
 * Publish Now page (PR #33) — wizard counts, selection controls,
 * no Page ID in cards, and the collapsed composer header. The API
 * is mocked; no Facebook or database call happens here.
 */

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
  }: {
    href: string;
    children: React.ReactNode;
  }) => <a href={href}>{children}</a>,
}));

vi.mock('next/image', () => ({
  default: (props: Record<string, unknown>) => {
    return <img alt={String(props.alt ?? '')} />;
  },
}));

vi.mock('@/components/pages/dedicated/create-posts/media-library-picker', () => ({
  MediaLibraryPicker: (props: {
    open: boolean;
    mode?: string;
    onSingleAttach: (media: unknown) => void;
    onMultiAttach?: (media: unknown[]) => void;
  }) =>
    props.open ? (
      props.mode === 'multi' ? (
        <button
          type="button"
          onClick={() =>
            props.onMultiAttach?.(
              ['one.jpg', 'two.jpg', 'three.jpg'].map((name, index) => ({
                id: `22222222-2222-4222-a222-22222222222${index}`,
                name,
                mediaType: 'image',
                aspectRatio: '4:5',
                thumbnailUrl: null,
                url: `https://media.example.com/${name}`,
                width: 1080,
                height: 1350,
                captionText: index === 0 ? 'First photo caption' : null,
              }))
            )
          }
        >
          Attach test photos
        </button>
      ) : (
        <button
          type="button"
          onClick={() =>
            props.onSingleAttach({
              id: '22222222-2222-4222-a222-222222222222',
              name: 'photo.jpg',
              mediaType: 'image',
              aspectRatio: '4:5',
              thumbnailUrl: null,
              url: 'https://media.example.com/photo.jpg',
              width: 1080,
              height: 1350,
              captionText: 'A photo caption',
            })
          }
        >
          Attach test photo
        </button>
      )
    ) : null,
}));

const ACCOUNTS = [
  {
    id: '11111111-1111-4111-a111-111111111111',
    fbAccountId: 'fb-acc-1',
    displayName: 'Shahzeb Malik',
    profilePictureUrl: null,
    status: 'active',
    tokenExpiresAt: null,
    totalConnectedPagesCount: 0,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
  },
  {
    id: '22222222-2222-4222-a222-222222222222',
    fbAccountId: 'fb-acc-2',
    displayName: 'Ayesha Khan',
    profilePictureUrl: null,
    status: 'active',
    tokenExpiresAt: null,
    totalConnectedPagesCount: 0,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
  },
  {
    id: '33333333-3333-4333-a333-333333333333',
    fbAccountId: 'fb-acc-3',
    displayName: 'Expired User',
    profilePictureUrl: null,
    status: 'expired',
    tokenExpiresAt: null,
    totalConnectedPagesCount: 0,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
  },
];

const DISCOVERED = [
  {
    fbPageId: 'page-111',
    pageName: 'Maddie Lippy',
    profilePictureUrl: null,
    category: 'Public figure',
    currentFollowers: 1200,
    followersCount: 1200,
    tasks: ['CREATE_CONTENT'],
    isImported: false,
  },
  {
    fbPageId: 'page-222',
    pageName: 'Sunnie James',
    profilePictureUrl: null,
    category: 'Public figure',
    currentFollowers: 800,
    followersCount: 800,
    tasks: ['CREATE_CONTENT'],
    isImported: false,
  },
];

import { api } from '@/lib/api';

let mockAccountsData: typeof ACCOUNTS = ACCOUNTS;
let mockDiscoverFailAccountIds: string[] = [];
// Spec 346: followers may be null (unknown) in a discover payload.
type MockDiscoveredPage = Omit<
  (typeof DISCOVERED)[number],
  'currentFollowers' | 'followersCount'
> & { currentFollowers: number | null; followersCount: number | null };
let mockDiscoverPages: MockDiscoveredPage[] = DISCOVERED;
let mockAccountsShouldFail = false;
// Spec 346: fail one accounts page (1-based) to prove a later
// page failing is an error, never a truncated list; and mark
// discovery incomplete (truncated/partial/dropped) per test.
let mockAccountsFailPage: number | null = null;
let mockDiscoverIncomplete = {
  truncated: false,
  partial: false,
  droppedCount: 0,
};
// Spec 226: per-account discover failures with an ApiError shape
// (kind/status/cause, as the typed client throws). `errorStatuses`
// fail every discover call for the account with that status;
// `transient` fails the first `times` calls with `status` (and,
// for a 429, `retryAfterSeconds`), then succeeds. Lets a test
// prove a transient failure recovers by retry instead of erroring,
// and that a failure that never clears is tried exactly
// DISCOVER_MAX_ATTEMPTS times.
let mockDiscoverErrorStatuses: Record<string, number> = {};
let mockDiscoverTransient: Record<
  string,
  { status: number; times: number; retryAfterSeconds?: number }
> = {};
let mockDiscoverCallCounts: Record<string, number> = {};

/** How many times the page called discover for one account. */
function discoverCallCount(accountId: string): number {
  return mockDiscoverCallCounts[accountId] ?? 0;
}

const DISCOVER_PATH = '/pages/discover';

/**
 * The live-discovery mocked answer (spec 180): one discover
 * response per account, built from the DISCOVERED pages. No
 * import happens — the picker calls GET /pages/discover per
 * selected account. Accounts listed in
 * `mockDiscoverFailAccountIds` throw instead, like a dead
 * account connection; the picker must show the other accounts'
 * pages and an empty group + banner for the failed one.
 */
function mockDiscoverResponse(accountId: string): {
  accountId: string;
  accountDisplayName: string;
  pages: MockDiscoveredPage[];
  total: number;
  truncated: boolean;
  partial: boolean;
  droppedCount: number;
} {
  return {
    accountId,
    accountDisplayName:
      mockAccountsData.find((account) => account.id === accountId)
        ?.displayName ?? 'Shahzeb Malik',
    pages: mockDiscoverPages,
    total: mockDiscoverPages.length,
    truncated: mockDiscoverIncomplete.truncated,
    partial: mockDiscoverIncomplete.partial,
    droppedCount: mockDiscoverIncomplete.droppedCount,
  };
}

vi.mock('@/lib/api', () => ({
  api: {
    get: async (
      path: string,
      options?: { query?: { page?: number; limit?: number } }
    ) => {
      if (path.includes('/settings/byoc')) {
        return { fbAppId: null, hasSecret: false };
      }
      if (path.includes(DISCOVER_PATH)) {
        const accountId = path.split('/accounts/')[1]?.split('/')[0] ?? '';
        mockDiscoverCallCounts[accountId] =
          (mockDiscoverCallCounts[accountId] ?? 0) + 1;
        const fail = mockDiscoverTransient[accountId];
        if (fail && (mockDiscoverCallCounts[accountId] ?? 0) <= fail.times) {
          throw mockApiError(fail.status, fail.retryAfterSeconds);
        }
        const errorStatus = mockDiscoverErrorStatuses[accountId];
        if (errorStatus) {
          throw mockApiError(errorStatus);
        }
        if (mockDiscoverFailAccountIds.includes(accountId)) {
          throw new Error('discover failed');
        }
        return mockDiscoverResponse(accountId);
      }
      if (path.includes('/accounts')) {
        if (mockAccountsShouldFail) {
          throw new Error('accounts failed');
        }
        // Spec 346: answer like the real route — one page of at
        // most `limit`, with the full total, so the component
        // must page through to see accounts past the first 50.
        const page = options?.query?.page ?? 1;
        const limit = options?.query?.limit ?? 50;
        if (mockAccountsFailPage === page) {
          throw new Error(`accounts page ${page} failed`);
        }
        const total = mockAccountsData.length;
        return {
          accounts: mockAccountsData.slice((page - 1) * limit, page * limit),
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        };
      }
      throw new Error(`unexpected api.get path: ${path}`);
    },
    post: vi.fn(async (path: string, body: unknown) => {
      throw new Error(`unexpected api.post path: ${path}`);
    }),
    patch: vi.fn(),
    delete: vi.fn(),
  },
  buildTenantApiPath: (subdomain: string, path: string) =>
    `/api/tenant/${subdomain}${path}`,
  // The component's `isApiError` is `instanceof ApiError`; the mock
  // answers structurally on the same shape `apiError` builds below,
  // so the retry classification under test sees the real taxonomy.
  isApiError: (error: unknown) =>
    error instanceof Error &&
    (error as { name?: unknown }).name === 'ApiError' &&
    typeof (error as { kind?: unknown }).kind === 'string',
}));

/**
 * A typed-client-shaped discover failure: an Error carrying the
 * ApiError fields the component's retry classification reads
 * (`kind`, `status`, and the server body's `retryAfterSeconds` on
 * the error's cause). The `mock` prefix is what lets the hoisted
 * `vi.mock` factory above reference it.
 */
function mockApiError(status: number, retryAfterSeconds?: number): Error {
  const error = new Error(
    status === 429
      ? 'Too many requests. Please wait 1 seconds before trying again.'
      : `Request failed with status ${status}`
  ) as Error & { kind: string; status: number; cause?: unknown };
  error.name = 'ApiError';
  error.kind = 'http';
  error.status = status;
  if (retryAfterSeconds !== undefined) {
    error.cause = { retryAfterSeconds };
  }
  return error;
}

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <PublishNowPage subdomain="acme" />
    </QueryClientProvider>
  );
}

describe('PublishNowPage wizard', () => {
  it('shows the account count, selected count, and Select All / Deselect All', async () => {
    renderPage();
    await waitFor(
      () => expect(screen.getByText(/3 accounts/)).toBeTruthy(),
      { timeout: 5000 }
    );
    expect(screen.getByText(/0 of 2 accounts selected/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
    expect(screen.getByText(/2 of 2 accounts selected/)).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Deselect All' })
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Deselect All' }));
    expect(screen.getByText(/0 of 2 accounts selected/)).toBeTruthy();
  });

  it('shows the page count without Page IDs, then collapses the composer header', async () => {
    renderPage();
    await waitFor(
      () => expect(screen.getByText(/3 accounts/)).toBeTruthy(),
      { timeout: 5000 }
    );
    // Select the first account only, then continue to the pages step.
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(
      screen.getByRole('button', { name: /Continue \(1 account\)/ })
    );
    await waitFor(
      () => expect(screen.getByText(/2 pages found/)).toBeTruthy(),
      { timeout: 5000 }
    );
    expect(screen.getByText(/0 of 2 pages selected/)).toBeTruthy();
    // Cards show names and categories only — never a Page ID.
    expect(screen.queryByText(/Page ID/)).toBeNull();
    fireEvent.click(screen.getByText('Maddie Lippy'));
    fireEvent.click(screen.getByText('Sunnie James'));
    expect(screen.getByText(/2 of 2 pages selected/)).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: /Continue \(2 pages\)/ })
    );
    await waitFor(
      () =>
        expect(
          screen.getByRole('heading', { name: 'Maddie Lippy + 1 more' })
        ).toBeTruthy(),
      { timeout: 5000 }
    );
    // The header names only the first page; the rest are collapsed.
    expect(screen.queryByText('Sunnie James')).toBeNull();
    expect(screen.getByText(/via Shahzeb Malik/)).toBeTruthy();
  });

  it('publishes, shows per-page results, and retries only the failed page', { timeout: 15000 }, async () => {
    const publishCalls: Array<{ path: string; body: unknown }> = [];
    const firstRun = [
      {
        accountId: '11111111-1111-4111-a111-111111111111',
        fbPageId: 'page-111',
        pageName: 'Maddie Lippy',
        status: 'published',
        postId: 'post-111',
        reason: null,
        graphCode: null,
        graphSubcode: null,
        step: null,
        httpStatus: null,
        fbtraceId: null,
        firstCommentFailed: true,
        firstCommentReason: 'Comment failed',
      },
      {
        accountId: '11111111-1111-4111-a111-111111111111',
        fbPageId: 'page-222',
        pageName: 'Sunnie James',
        status: 'failed',
        postId: null,
        reason: 'Facebook is busy',
        graphCode: 1,
        graphSubcode: null,
        step: 'feed',
        httpStatus: 400,
        fbtraceId: null,
        firstCommentFailed: null,
        firstCommentReason: null,
      },
    ];
    const retryRun = [
      {
        ...firstRun[1],
        status: 'published',
        postId: 'post-222',
        reason: null,
        graphCode: null,
        step: null,
        httpStatus: null,
      },
    ];
    (api.post as unknown as { mockImplementation: (fn: unknown) => void })
      .mockImplementation(async (path: string, body: unknown) => {
        publishCalls.push({ path, body });
        return {
          results: publishCalls.length === 1 ? firstRun : retryRun,
        };
      });

    renderPage();
    await waitFor(
      () => expect(screen.getByText(/3 accounts/)).toBeTruthy(),
      { timeout: 5000 }
    );
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(
      screen.getByRole('button', { name: /Continue \(1 account\)/ })
    );
    await waitFor(
      () => expect(screen.getByText(/2 pages found/)).toBeTruthy(),
      { timeout: 5000 }
    );
    fireEvent.click(screen.getByText('Maddie Lippy'));
    fireEvent.click(screen.getByText('Sunnie James'));
    fireEvent.click(
      screen.getByRole('button', { name: /Continue \(2 pages\)/ })
    );
    await waitFor(
      () =>
        expect(
          screen.getByRole('heading', { name: 'Maddie Lippy + 1 more' })
        ).toBeTruthy(),
      { timeout: 5000 }
    );

    fireEvent.change(screen.getByPlaceholderText("What's on your mind?"), {
      target: { value: 'Hello' },
    });
    fireEvent.change(screen.getByPlaceholderText('Write a comment...'), {
      target: { value: 'Nice!' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Publish Now' }));

    await waitFor(
      () => expect(screen.getByText('Published')).toBeTruthy(),
      { timeout: 5000 }
    );
    expect(screen.getByText('Facebook is busy')).toBeTruthy();
    expect(
      screen.getByText(/First comment could not be posted/)
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Retry failed only' })
    ).toBeTruthy();

    // Retry sends only the failed page, never the published one.
    fireEvent.click(screen.getByRole('button', { name: 'Retry failed only' }));
    await waitFor(
      () => expect(publishCalls.length).toBe(2),
      { timeout: 5000 }
    );
    const retryBody = publishCalls[1].body as {
      targets: Array<{ fbPageId: string }>;
      keepMedia?: boolean;
    };
    // Single-batch publish and retry send no keepMedia flag —
    // the route's existing cleanup behaviour is unchanged.
    expect(
      (publishCalls[0].body as { keepMedia?: boolean }).keepMedia
    ).toBeUndefined();
    expect(retryBody.keepMedia).toBeUndefined();
    expect(retryBody.targets).toHaveLength(1);
    expect(retryBody.targets[0].fbPageId).toBe('page-222');
    await waitFor(
      () => expect(screen.queryByText('Facebook is busy')).toBeNull(),
      { timeout: 5000 }
    );
    expect(screen.queryByRole('button', { name: 'Retry failed only' })).toBeNull();

    // Start over returns to the wizard with a clean slate.
    fireEvent.click(screen.getByRole('button', { name: 'Start over' }));
    await waitFor(
      () => expect(screen.getByText(/3 accounts/)).toBeTruthy(),
      { timeout: 5000 }
    );
  });

  it('does not re-publish already published pages on a second Publish, but publishes a newly added page', { timeout: 15000 }, async () => {
    const publishCalls: Array<{ path: string; body: unknown }> = [];
    (api.post as unknown as { mockImplementation: (fn: unknown) => void })
      .mockImplementation(async (path: string, body: unknown) => {
        publishCalls.push({ path, body });
        const targets = (body as { targets: Array<{ fbPageId: string; pageName: string }> }).targets;
        return {
          results: targets.map((target) => ({
            accountId: '11111111-1111-4111-a111-111111111111',
            fbPageId: target.fbPageId,
            pageName: target.pageName,
            status: 'published',
            postId: `post-${target.fbPageId}`,
            reason: null,
            graphCode: null,
            graphSubcode: null,
            step: null,
            httpStatus: null,
            fbtraceId: null,
            firstCommentFailed: null,
            firstCommentReason: null,
          })),
        };
      });

    renderPage();
    await waitFor(
      () => expect(screen.getByText(/3 accounts/)).toBeTruthy(),
      { timeout: 5000 }
    );
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(
      screen.getByRole('button', { name: /Continue \(1 account\)/ })
    );
    await waitFor(
      () => expect(screen.getByText(/2 pages found/)).toBeTruthy(),
      { timeout: 5000 }
    );
    // First run: only Maddie Lippy.
    fireEvent.click(screen.getByText('Maddie Lippy'));
    fireEvent.click(
      screen.getByRole('button', { name: /Continue \(1 page\)/ })
    );
    await waitFor(
      () =>
        expect(
          screen.getByRole('heading', { name: 'Maddie Lippy' })
        ).toBeTruthy(),
      { timeout: 5000 }
    );
    fireEvent.change(screen.getByPlaceholderText("What's on your mind?"), {
      target: { value: 'Hello' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Publish Now' }));
    await waitFor(
      () => expect(screen.getByText('Published')).toBeTruthy(),
      { timeout: 5000 }
    );
    expect(publishCalls).toHaveLength(1);

    // The skipped-page note shows, and Publish is guarded while
    // every selected page is already published in this run.
    expect(
      screen.getByText(
        'Page already published in this run will not be published again.'
      )
    ).toBeTruthy();
    const publishButton = screen.getByRole('button', {
      name: 'Publish Now',
    }) as HTMLButtonElement;
    expect(publishButton.disabled).toBe(true);
    fireEvent.click(publishButton);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(publishCalls).toHaveLength(1);

    // Add Sunnie James via Change selection (caption is kept),
    // then Publish again: only the new page is sent.
    fireEvent.click(
      screen.getByRole('button', { name: 'Change selection' })
    );
    await waitFor(
      () => expect(screen.getByText(/2 pages found/)).toBeTruthy(),
      { timeout: 5000 }
    );
    fireEvent.click(screen.getByText('Sunnie James'));
    fireEvent.click(
      screen.getByRole('button', { name: /Continue \(2 pages\)/ })
    );
    await waitFor(
      () =>
        expect(
          screen.getByRole('heading', { name: 'Maddie Lippy + 1 more' })
        ).toBeTruthy(),
      { timeout: 5000 }
    );
    expect(
      screen.getByRole('button', { name: 'Publish Now' })
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Publish Now' }));
    await waitFor(
      () => expect(publishCalls).toHaveLength(2),
      { timeout: 5000 }
    );
    const secondBody = publishCalls[1].body as {
      targets: Array<{ fbPageId: string }>;
    };
    expect(secondBody.targets).toHaveLength(1);
    expect(secondBody.targets[0].fbPageId).toBe('page-222');

    // Results merge: both pages still show Published, nothing
    // from the first run is lost by the second publish.
    await waitFor(
      () => expect(screen.getByText(/2 of 2 pages published/)).toBeTruthy(),
      { timeout: 5000 }
    );
    expect(screen.getAllByText('Published')).toHaveLength(2);
  });

  it('attaches library media, prefills its caption, and clears it on type switch', { timeout: 15000 }, async () => {
    const publishCalls: Array<{ path: string; body: unknown }> = [];
    const copyKey =
      'users/user-1/post-media/aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa/photo.jpg';
    // Library picks are copied server-side before attaching, so
    // the copy endpoint must answer with a post-owned key.
    (api.post as unknown as { mockImplementation: (fn: unknown) => void })
      .mockImplementation(async (path: string, body: unknown) => {
        if (typeof path === 'string' && path.includes('copy-library-media')) {
          return {
            storageKey: copyKey,
            url: `https://media.example.com/${copyKey}`,
            mediaType: 'image',
            thumbnailUrl: null,
          };
        }
        publishCalls.push({ path, body });
        return {
          results: [
            {
              accountId: '11111111-1111-4111-a111-111111111111',
              fbPageId: 'page-111',
              pageName: 'Maddie Lippy',
              status: 'published',
              postId: 'photo-post-111',
              reason: null,
              graphCode: null,
              graphSubcode: null,
              step: null,
              httpStatus: null,
              fbtraceId: null,
              firstCommentFailed: null,
              firstCommentReason: null,
            },
          ],
        };
      });
    // Run cleanup (Remove / replace) fires a DELETE fetch for the
    // post-owned key; the test answers it as deleted.
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));

    await reachComposer();
    fireEvent.click(screen.getByRole('button', { name: 'Image' }));
    fireEvent.click(
      screen.getByRole('button', { name: 'Attach from Media Library' })
    );
    fireEvent.click(screen.getByRole('button', { name: 'Attach test photo' }));
    // The attach awaits the server-side copy, so it lands async.
    await waitFor(() => expect(screen.getByText('photo.jpg')).toBeTruthy());
    expect(screen.getByText(/from Media Library/)).toBeTruthy();
    // The library caption prefills an empty composer.
    expect(
      (
        screen.getByPlaceholderText(
          "What's on your mind?"
        ) as HTMLTextAreaElement
      ).value
    ).toBe('A photo caption');

    // Removing clears the preview; switching type clears attached media.
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(screen.queryByText('photo.jpg')).toBeNull();
    fireEvent.click(
      screen.getByRole('button', { name: 'Attach from Media Library' })
    );
    fireEvent.click(screen.getByRole('button', { name: 'Attach test photo' }));
    await waitFor(() => expect(screen.getByText('photo.jpg')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Video' }));
    expect(screen.queryByText('photo.jpg')).toBeNull();

    // Re-attach as an image and publish: the request carries
    // post-owned media, never a library row reference.
    fireEvent.click(screen.getByRole('button', { name: 'Image' }));
    fireEvent.click(
      screen.getByRole('button', { name: 'Attach from Media Library' })
    );
    fireEvent.click(screen.getByRole('button', { name: 'Attach test photo' }));
    await waitFor(() => expect(screen.getByText('photo.jpg')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Publish Now' }));
    await waitFor(() => expect(publishCalls.length).toBe(1), {
      timeout: 5000,
    });
    const body = publishCalls[0].body as {
      postType: string;
      media: { source: string; mediaId: string | null; postOwnedKey: string };
    };
    expect(body.postType).toBe('image');
    expect(body.media.source).toBe('post-owned');
    expect(body.media.mediaId).toBeNull();
    expect(body.media.postOwnedKey).toBe(copyKey);
    vi.unstubAllGlobals();
  });

  it('shows restriction results, diagnostics, and a disabled retry', { timeout: 15000 }, async () => {
    const restricted = (fbPageId: string, pageName: string) => ({
      accountId: '11111111-1111-4111-a111-111111111111',
      fbPageId,
      pageName,
      status: 'failed',
      postId: null,
      reason:
        'Facebook has restricted this account from posting. Check Account Status on Facebook for the reason and to appeal — retrying won\'t work until the restriction is lifted.',
      graphCode: 1,
      graphSubcode: 2424009,
      step: 'feed',
      httpStatus: 400,
      fbtraceId: 'trace-9',
      firstCommentFailed: null,
      firstCommentReason: null,
    });
    (api.post as unknown as { mockImplementation: (fn: unknown) => void })
      .mockImplementation(async (path: string, body: unknown) => {
        return {
          results: [
            restricted('page-111', 'Maddie Lippy'),
            restricted('page-222', 'Sunnie James'),
          ],
        };
      });

    await reachComposer();
    fireEvent.change(screen.getByPlaceholderText("What's on your mind?"), {
      target: { value: 'Hello' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Publish Now' }));
    await waitFor(
      () =>
        expect(
          screen.getByText(/One or more accounts are restricted by Facebook/)
        ).toBeTruthy(),
      { timeout: 5000 }
    );
    expect(screen.getByText(/Retry is disabled/)).toBeTruthy();
    const retry = screen.getByRole('button', { name: 'Retry failed only' });
    expect((retry as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(
      screen.getAllByRole('button', { name: 'View details' })[0]
    );
    expect(screen.getByText(/Facebook error #1/)).toBeTruthy();
    expect(screen.getByText(/trace: trace-9/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Hide details' }));
    expect(screen.queryByText(/trace: trace-9/)).toBeNull();
  });

  it('keeps the caption when changing the selection', { timeout: 15000 }, async () => {
    await reachComposer();
    fireEvent.change(screen.getByPlaceholderText("What's on your mind?"), {
      target: { value: 'Keep me' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Change selection' }));
    await waitFor(
      () => expect(screen.getByText(/2 pages found/)).toBeTruthy(),
      { timeout: 5000 }
    );
    fireEvent.click(
      screen.getByRole('button', { name: /Continue \(2 pages\)/ })
    );
    await waitFor(
      () =>
        expect(
          screen.getByRole('heading', { name: 'Maddie Lippy + 1 more' })
        ).toBeTruthy(),
      { timeout: 5000 }
    );
    expect(
      (
        screen.getByPlaceholderText(
          "What's on your mind?"
        ) as HTMLTextAreaElement
      ).value
    ).toBe('Keep me');
  });

  it('shows expired accounts as non-selectable and the empty state', async () => {
    renderPage();
    await waitFor(
      () => expect(screen.getByText(/3 accounts/)).toBeTruthy(),
      { timeout: 5000 }
    );
    expect(screen.getByText('Expired User')).toBeTruthy();
    expect(screen.getByText('Session expired')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Reconnect' })
    ).toBeTruthy();

    mockAccountsData = [];
    renderPage();
    await waitFor(
      () =>
        expect(
          screen.getByText('No Facebook accounts connected')
        ).toBeTruthy(),
      { timeout: 5000 }
    );
    expect(
      screen.getByRole('link', { name: 'Go to Facebook Accounts' })
    ).toBeTruthy();
    mockAccountsData = ACCOUNTS;
  });

  it('filters accounts and pages, selects all pages, and goes back', { timeout: 15000 }, async () => {
    renderPage();
    await waitFor(
      () => expect(screen.getByText(/3 accounts/)).toBeTruthy(),
      { timeout: 5000 }
    );
    fireEvent.change(screen.getByLabelText('Search accounts'), {
      target: { value: 'ayesha' },
    });
    expect(screen.getByText('Ayesha Khan')).toBeTruthy();
    expect(screen.queryByText('Shahzeb Malik')).toBeNull();
    fireEvent.change(screen.getByLabelText('Search accounts'), {
      target: { value: 'zzz' },
    });
    expect(screen.getByText('No accounts match your search')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Search accounts'), {
      target: { value: '' },
    });
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(
      screen.getByRole('button', { name: /Continue \(1 account\)/ })
    );
    await waitFor(
      () => expect(screen.getByText(/2 pages found/)).toBeTruthy(),
      { timeout: 5000 }
    );
    fireEvent.change(screen.getByLabelText('Filter pages'), {
      target: { value: 'sunnie' },
    });
    expect(screen.getByText('Sunnie James')).toBeTruthy();
    expect(screen.queryByText('Maddie Lippy')).toBeNull();
    fireEvent.change(screen.getByLabelText('Filter pages'), {
      target: { value: '' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
    expect(screen.getByText(/2 of 2 pages selected/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Deselect All' }));
    expect(screen.getByText(/0 of 2 pages selected/)).toBeTruthy();
    fireEvent.click(
      screen.getAllByRole('button', { name: 'Back' })[0]
    );
    await waitFor(
      () =>
        expect(
          screen.getByRole('heading', { name: 'Select accounts' })
        ).toBeTruthy(),
      { timeout: 5000 }
    );
  });

  it('shows plain banners when publishing and retrying fail', { timeout: 15000 }, async () => {
    const failed = [
      {
        accountId: '11111111-1111-4111-a111-111111111111',
        fbPageId: 'page-111',
        pageName: 'Maddie Lippy',
        status: 'failed',
        postId: null,
        reason: 'Facebook is busy',
        graphCode: null,
        graphSubcode: null,
        step: null,
        httpStatus: null,
        fbtraceId: null,
        firstCommentFailed: null,
        firstCommentReason: null,
      },
    ];
    const postMock = api.post as unknown as {
      mockImplementation: (fn: unknown) => void;
      mockRejectedValueOnce: (error: unknown) => void;
      mockResolvedValueOnce: (value: unknown) => void;
    };
    // The once-queue is armed AFTER reachComposer: the import POST
    // runs during the wizard, and the queued failures are for the
    // publish calls below, not the import.
    await reachComposer();
    postMock.mockRejectedValueOnce(new Error('Network down'));
    fireEvent.change(screen.getByPlaceholderText("What's on your mind?"), {
      target: { value: 'Hello' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Publish Now' }));
    await waitFor(
      () => expect(screen.getByText('Network down')).toBeTruthy(),
      { timeout: 5000 }
    );
    postMock.mockResolvedValueOnce({ results: failed });
    fireEvent.click(screen.getByRole('button', { name: 'Publish Now' }));
    await waitFor(
      () => expect(screen.getByText('Facebook is busy')).toBeTruthy(),
      { timeout: 5000 }
    );
    postMock.mockRejectedValueOnce(new Error('Retry boom'));
    fireEvent.click(screen.getByRole('button', { name: 'Retry failed only' }));
    // The banner shows the error's own message when it has one.
    await waitFor(
      () => expect(screen.getByText('Retry boom')).toBeTruthy(),
      { timeout: 5000 }
    );
  });

  it('guards over-limit text and mismatched device and library media', { timeout: 15000 }, async () => {
    const publishCalls: Array<unknown> = [];
    (api.post as unknown as { mockImplementation: (fn: unknown) => void })
      .mockImplementation(async (path: string, body: unknown) => {
        publishCalls.push(body);
        return { results: [] };
      });
    await reachComposer();
    // Over-limit reel text never reaches the server.
    fireEvent.click(screen.getByRole('button', { name: 'Reel' }));
    fireEvent.change(screen.getByPlaceholderText("What's on your mind?"), {
      target: { value: 'x'.repeat(2201) },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Publish Now' }));
    expect(publishCalls).toHaveLength(0);

    // Device file of the wrong kind, then of an unsupported type.
    fireEvent.click(screen.getByRole('button', { name: 'Image' }));
    const fileInput = screen.getByLabelText('Upload file from device');
    fireEvent.change(fileInput, {
      target: {
        files: [new File(['x'], 'clip.mp4', { type: 'video/mp4' })],
      },
    });
    await waitFor(
      () =>
        expect(
          screen.getByText(/This is a video, but the post type is Image/)
        ).toBeTruthy(),
      { timeout: 5000 }
    );
    fireEvent.change(fileInput, {
      target: {
        files: [new File(['x'], 'doc.pdf', { type: 'application/pdf' })],
      },
    });
    await waitFor(
      () =>
        expect(
          screen.getByText(/This file type is not supported/)
        ).toBeTruthy(),
      { timeout: 5000 }
    );

    // Library photo attached while the type is Video mismatches.
    fireEvent.click(screen.getByRole('button', { name: 'Video' }));
    fireEvent.click(
      screen.getByRole('button', { name: 'Attach from Media Library' })
    );
    fireEvent.click(screen.getByRole('button', { name: 'Attach test photo' }));
    await waitFor(
      () =>
        expect(
          screen.getByText(/This is a photo, but the post type is Video/)
        ).toBeTruthy(),
      { timeout: 5000 }
    );
    expect(screen.queryByText('photo.jpg')).toBeNull();
  });

  it('shows a plain error when accounts fail to load', async () => {
    mockAccountsShouldFail = true;
    try {
      renderPage();
      await waitFor(
        () =>
          expect(
            screen.getByText(/Couldn't load your Facebook accounts/)
          ).toBeTruthy(),
        { timeout: 5000 }
      );
    } finally {
      mockAccountsShouldFail = false;
    }
  });

  it('shows a plain error when live discovery fails for the account', async () => {
    mockDiscoverFailAccountIds = ['11111111-1111-4111-a111-111111111111'];
    try {
      renderPage();
      await waitFor(
        () => expect(screen.getByText(/3 accounts/)).toBeTruthy(),
        { timeout: 5000 }
      );
      fireEvent.click(screen.getByText('Shahzeb Malik'));
      fireEvent.click(
        screen.getByRole('button', { name: /Continue \(1 account\)/ })
      );
      await waitFor(
        () =>
          expect(
            screen.getByText(/Couldn't load pages from this Facebook account/)
          ).toBeTruthy(),
        { timeout: 5000 }
      );
    } finally {
      mockDiscoverFailAccountIds = [];
    }
  });

  it('shows the other account’s pages when one account’s discovery fails', async () => {
    mockDiscoverFailAccountIds = ['11111111-1111-4111-a111-111111111111'];
    try {
      renderPage();
      await waitFor(
        () => expect(screen.getByText(/3 accounts/)).toBeTruthy(),
        { timeout: 5000 }
      );
      fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
      fireEvent.click(
        screen.getByRole('button', { name: /Continue \(2 accounts\)/ })
      );
      await waitFor(
        () => expect(screen.getByText(/2 pages found/)).toBeTruthy(),
        { timeout: 5000 }
      );
      expect(
        screen.getByText(/Couldn't load pages from this Facebook account/)
      ).toBeTruthy();
      expect(screen.getByText('Maddie Lippy')).toBeTruthy();
      expect(screen.getByText('Sunnie James')).toBeTruthy();
    } finally {
      mockDiscoverFailAccountIds = [];
    }
  });

  it('a 429 on one account retries and loads its pages instead of erroring (spec 226)', async () => {
    const flakyAccount = '22222222-2222-4222-a222-222222222222';
    mockDiscoverTransient = {
      [flakyAccount]: { status: 429, times: 1, retryAfterSeconds: 1 },
    };
    mockDiscoverCallCounts = {};
    try {
      renderPage();
      await waitFor(
        () => expect(screen.getByText(/3 accounts/)).toBeTruthy(),
        { timeout: 5000 }
      );
      fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
      fireEvent.click(
        screen.getByRole('button', { name: /Continue \(2 accounts\)/ })
      );
      // The 429'd account recovers on retry: its pages join the
      // list, no error renders, and the step still advances — one
      // failure never blocks the others.
      await waitFor(
        () => expect(screen.getByText(/2 pages found/)).toBeTruthy(),
        { timeout: 5000 }
      );
      expect(screen.getByText('Maddie Lippy')).toBeTruthy();
      expect(screen.getByText('Sunnie James')).toBeTruthy();
      expect(
        screen.queryByText(/Couldn't load pages from this Facebook account/)
      ).toBeNull();
      expect(screen.queryByText(/Facebook was busy/)).toBeNull();
      // Exactly two discover calls: the failed first attempt + the retry.
      expect(discoverCallCount(flakyAccount)).toBe(2);
    } finally {
      mockDiscoverTransient = {};
    }
  });

  it('a transient 500 on one account retries and loads its pages (spec 226)', async () => {
    const flakyAccount = '22222222-2222-4222-a222-222222222222';
    mockDiscoverTransient = {
      [flakyAccount]: { status: 500, times: 1 },
    };
    mockDiscoverCallCounts = {};
    try {
      renderPage();
      await waitFor(
        () => expect(screen.getByText(/3 accounts/)).toBeTruthy(),
        { timeout: 5000 }
      );
      fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
      fireEvent.click(
        screen.getByRole('button', { name: /Continue \(2 accounts\)/ })
      );
      await waitFor(
        () => expect(screen.getByText(/2 pages found/)).toBeTruthy(),
        { timeout: 5000 }
      );
      expect(screen.getByText('Maddie Lippy')).toBeTruthy();
      expect(
        screen.queryByText(/Couldn't load pages from this Facebook account/)
      ).toBeNull();
      expect(screen.queryByText(/Facebook was busy/)).toBeNull();
      expect(discoverCallCount(flakyAccount)).toBe(2);
    } finally {
      mockDiscoverTransient = {};
    }
  });

  it('an auth-dead 403 is not retried and keeps the connection message (spec 226)', async () => {
    const deadAccount = '22222222-2222-4222-a222-222222222222';
    mockDiscoverErrorStatuses = { [deadAccount]: 403 };
    mockDiscoverCallCounts = {};
    try {
      renderPage();
      await waitFor(
        () => expect(screen.getByText(/3 accounts/)).toBeTruthy(),
        { timeout: 5000 }
      );
      fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
      fireEvent.click(
        screen.getByRole('button', { name: /Continue \(2 accounts\)/ })
      );
      await waitFor(
        () =>
          expect(
            screen.getByText(/Couldn't load pages from this Facebook account/)
          ).toBeTruthy(),
        { timeout: 5000 }
      );
      // A dead token is tried exactly once — retrying it cannot help.
      expect(discoverCallCount(deadAccount)).toBe(1);
      // The healthy account's pages stay listed.
      expect(screen.getByText('Maddie Lippy')).toBeTruthy();
      expect(screen.getByText('Sunnie James')).toBeTruthy();
    } finally {
      mockDiscoverErrorStatuses = {};
    }
  });

  it('a 429 that never clears ends in the busy message, not the connection message (spec 226)', async () => {
    const busyAccount = '22222222-2222-4222-a222-222222222222';
    mockDiscoverTransient = {
      [busyAccount]: { status: 429, times: 5, retryAfterSeconds: 1 },
    };
    mockDiscoverCallCounts = {};
    try {
      renderPage();
      await waitFor(
        () => expect(screen.getByText(/3 accounts/)).toBeTruthy(),
        { timeout: 5000 }
      );
      fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
      fireEvent.click(
        screen.getByRole('button', { name: /Continue \(2 accounts\)/ })
      );
      await waitFor(
        () =>
          expect(
            screen.getByText(/Facebook was busy and couldn't load/)
          ).toBeTruthy(),
        { timeout: 8000 }
      );
      expect(
        screen.queryByText(/Couldn't load pages from this Facebook account/)
      ).toBeNull();
      // The healthy account's pages stay listed.
      expect(screen.getByText('Maddie Lippy')).toBeTruthy();
      expect(screen.getByText('Sunnie James')).toBeTruthy();
      // Exactly three attempts: initial + two retries, then it stops.
      expect(discoverCallCount(busyAccount)).toBe(3);
    } finally {
      mockDiscoverTransient = {};
    }
  });

  it('de-duplicates the same page discovered under two accounts', async () => {
    renderPage();
    await waitFor(
      () => expect(screen.getByText(/3 accounts/)).toBeTruthy(),
      { timeout: 5000 }
    );
    fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
    fireEvent.click(
      screen.getByRole('button', { name: /Continue \(2 accounts\)/ })
    );
    await waitFor(
      () => expect(screen.getByText(/2 pages found/)).toBeTruthy(),
      { timeout: 5000 }
    );
    // Two accounts × the same 2 pages would be 4 without dedupe.
    expect(screen.getAllByText('Maddie Lippy')).toHaveLength(1);
    expect(screen.getAllByText('Sunnie James')).toHaveLength(1);
  });

  it('still lists pages already imported in another section', async () => {
    mockDiscoverPages = DISCOVERED.map((page) => ({ ...page, isImported: true }));
    try {
      await reachComposer();
      expect(
        screen.getByRole('heading', { name: 'Maddie Lippy + 1 more' })
      ).toBeTruthy();
    } finally {
      mockDiscoverPages = DISCOVERED;
    }
  });
});

describe('PublishNowPage carousel (spec 328)', () => {
  function mockCarouselApi(
    publishResults: unknown[],
    publishCalls: Array<{ path: string; body: unknown }>
  ) {
    (api.post as unknown as { mockImplementation: (fn: unknown) => void })
      .mockImplementation(async (path: string, body: unknown) => {
        if (typeof path === 'string' && path.includes('copy-library-media')) {
          const mediaId = (body as { mediaId: string }).mediaId;
          return {
            storageKey: `users/user-1/post-media/${mediaId}/photo.jpg`,
            url: `https://media.example.com/${mediaId}.jpg`,
            mediaType: 'image',
            thumbnailUrl: null,
          };
        }
        if (typeof path === 'string' && path.includes('temp-media')) {
          const fileName = (body as { fileName: string }).fileName;
          return {
            key: `users/user-1/publish-now-temp/abc/${fileName}`,
            uploadUrl: 'https://upload.example.com/put',
            publicUrl: `https://media.example.com/${fileName}`,
            expiresInSeconds: 3600,
          };
        }
        publishCalls.push({ path, body });
        return { results: publishResults };
      });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));
  }

  const publishedResult = (overrides: Record<string, unknown> = {}) => ({
    accountId: '11111111-1111-4111-a111-111111111111',
    fbPageId: 'page-111',
    pageName: 'Maddie Lippy',
    status: 'published',
    postId: 'post-111',
    reason: null,
    graphCode: null,
    graphSubcode: null,
    step: null,
    httpStatus: null,
    fbtraceId: null,
    firstCommentFailed: null,
    firstCommentReason: null,
    publishedPhotoCount: 3,
    requestedPhotoCount: 3,
    aiLabelFailed: null,
    aiLabelReason: null,
    ...overrides,
  });

  it('carousel strip: add, count, prefill, reorder, remove, below-2 disables publish', { timeout: 15000 }, async () => {
    const publishCalls: Array<{ path: string; body: unknown }> = [];
    mockCarouselApi([publishedResult()], publishCalls);
    await reachComposer();
    fireEvent.click(screen.getByRole('button', { name: 'Carousel' }));
    // Below 2 photos: publish disabled with the note.
    expect(screen.getByText(/Add at least 2 photos/)).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Publish Now' }) as HTMLButtonElement)
        .disabled
    ).toBe(true);
    // AI toggle is present for Carousel.
    expect(
      screen.getByRole('switch', { name: 'Label as AI-generated content' })
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole('button', { name: 'Attach from Media Library' })
    );
    fireEvent.click(screen.getByRole('button', { name: 'Attach test photos' }));
    await waitFor(() => expect(screen.getByText('one.jpg')).toBeTruthy());
    expect(screen.getByText(/3 \/ 10/)).toBeTruthy();
    // First photo's saved caption prefills the empty caption box.
    expect(
      (screen.getByPlaceholderText("What's on your mind?") as HTMLTextAreaElement)
        .value
    ).toBe('First photo caption');

    // Reorder: move one.jpg later; strip order follows.
    fireEvent.click(screen.getByRole('button', { name: 'Move one.jpg later' }));
    const strip = screen.getByTestId('carousel-photo-strip');
    const stripText = strip.textContent ?? '';
    expect(stripText.indexOf('two.jpg')).toBeLessThan(
      stripText.indexOf('one.jpg')
    );
    // Remove two photos: back below the minimum, publish disabled.
    fireEvent.click(screen.getByRole('button', { name: 'Remove two.jpg' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove three.jpg' }));
    await waitFor(() => expect(screen.getByText(/1 \/ 10/)).toBeTruthy());
    expect(
      (screen.getByRole('button', { name: 'Publish Now' }) as HTMLButtonElement)
        .disabled
    ).toBe(true);
    vi.unstubAllGlobals();
  });

  it('add more up to the 10 cap, then refuses extras with a message', { timeout: 15000 }, async () => {
    const publishCalls: Array<{ path: string; body: unknown }> = [];
    mockCarouselApi([publishedResult()], publishCalls);
    await reachComposer();
    fireEvent.click(screen.getByRole('button', { name: 'Carousel' }));
    for (let round = 0; round < 4; round++) {
      fireEvent.click(
        screen.getByRole('button', { name: 'Attach from Media Library' })
      );
      fireEvent.click(
        screen.getByRole('button', { name: 'Attach test photos' })
      );
      await waitFor(() =>
        expect(
          screen.getByText(new RegExp(`${Math.min(10, (round + 1) * 3)} \\/ 10`))
        ).toBeTruthy()
      );
    }
    expect(screen.getByText(/at most 10 photos/)).toBeTruthy();
    vi.unstubAllGlobals();
  });

  it('publishes carousel with mediaList + AI label and shows thumbnail badge and partial warning', { timeout: 15000 }, async () => {
    const publishCalls: Array<{ path: string; body: unknown }> = [];
    mockCarouselApi(
      [
        publishedResult({
          publishedPhotoCount: 2,
          requestedPhotoCount: 3,
          aiLabelFailed: true,
          aiLabelReason: 'Label rejected',
        }),
        publishedResult({
          fbPageId: 'page-222',
          pageName: 'Sunnie James',
          postId: null,
          status: 'failed',
          reason: 'Facebook is busy',
          publishedPhotoCount: null,
          requestedPhotoCount: 3,
        }),
      ],
      publishCalls
    );
    await reachComposer();
    fireEvent.click(screen.getByRole('button', { name: 'Carousel' }));
    fireEvent.click(
      screen.getByRole('button', { name: 'Attach from Media Library' })
    );
    fireEvent.click(screen.getByRole('button', { name: 'Attach test photos' }));
    await waitFor(() => expect(screen.getByText('one.jpg')).toBeTruthy());
    fireEvent.click(
      screen.getByRole('switch', { name: 'Label as AI-generated content' })
    );
    fireEvent.click(screen.getByRole('button', { name: 'Publish Now' }));
    await waitFor(() => expect(publishCalls.length).toBe(1), { timeout: 5000 });
    const body = publishCalls[0].body as {
      postType: string;
      aiGeneratedLabel?: boolean;
      media: unknown;
      mediaList: Array<{ name: string; source: string }>;
    };
    expect(body.postType).toBe('carousel');
    expect(body.aiGeneratedLabel).toBe(true);
    expect(body.media).toBeNull();
    expect(body.mediaList.map((item) => item.name)).toEqual([
      'one.jpg',
      'two.jpg',
      'three.jpg',
    ]);
    await waitFor(
      () => expect(screen.getByText(/Published with 2 of 3 photos/)).toBeTruthy(),
      { timeout: 5000 }
    );
    // Surviving-count badge on the published row, requested on failed.
    expect(screen.getByText('×2')).toBeTruthy();
    expect(screen.getByText('×3')).toBeTruthy();
    expect(screen.getByText(/AI-generated label could not be/)).toBeTruthy();
    // Tick/cross circles, never dots.
    expect(screen.getByText('✓')).toBeTruthy();
    expect(screen.getAllByText('×').length).toBeGreaterThan(0);
    expect(
      screen.getByRole('button', { name: 'Retry failed only' })
    ).toBeTruthy();
    vi.unstubAllGlobals();
  });

  it('AI toggle only on Image and Carousel; oversize device photo warns at pick', { timeout: 15000 }, async () => {
    const publishCalls: Array<{ path: string; body: unknown }> = [];
    mockCarouselApi([publishedResult()], publishCalls);
    await reachComposer();
    expect(
      screen.queryByRole('switch', { name: 'Label as AI-generated content' })
    ).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Image' }));
    expect(
      screen.getByRole('switch', { name: 'Label as AI-generated content' })
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Video' }));
    expect(
      screen.queryByRole('switch', { name: 'Label as AI-generated content' })
    ).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Carousel' }));
    // jsdom never loads blob images; answer dimensions immediately.
    vi.stubGlobal(
      'Image',
      class {
        naturalWidth = 100;
        naturalHeight = 100;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_value: string) {
          this.onload?.();
        }
      }
    );
    URL.createObjectURL = vi.fn(() => 'blob:test');
    URL.revokeObjectURL = vi.fn();
    const input = screen.getByLabelText('Upload photos from device');
    const big = new File(['x'], 'big.jpg', { type: 'image/jpeg' });
    Object.defineProperty(big, 'size', { value: 31_000_000 });
    const small = new File(['y'], 'small.jpg', { type: 'image/jpeg' });
    fireEvent.change(input, { target: { files: [big, small] } });
    await waitFor(
      () =>
        expect(screen.getByTestId('publish-now-pick-warning')).toBeTruthy(),
      { timeout: 5000 }
    );
    expect(screen.getAllByText(/over 30 MB/).length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.getByText(/2 \/ 10/)).toBeTruthy());
    vi.unstubAllGlobals();
  });
});

describe('PublishNowPage count honesty + batched publish (spec 346)', () => {
  const ACCOUNT_ID = '11111111-1111-4111-a111-111111111111';

  function makeAccounts(total: number, expired: number) {
    return Array.from({ length: total }, (_, index) => ({
      id: `11111111-1111-4111-a111-${String(index + 1).padStart(12, '0')}`,
      fbAccountId: `fb-acc-${index + 1}`,
      displayName: `Account ${String(index + 1).padStart(3, '0')}`,
      profilePictureUrl: null,
      status: index >= total - expired ? 'expired' : 'active',
      tokenExpiresAt: null,
      totalConnectedPagesCount: 0,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    }));
  }

  function makePages(count: number): MockDiscoveredPage[] {
    return Array.from({ length: count }, (_, index) => ({
      fbPageId: `page-${index + 1}`,
      pageName: `Page ${String(index + 1).padStart(3, '0')}`,
      profilePictureUrl: null,
      category: 'Creator',
      currentFollowers: 100 + index,
      followersCount: 100 + index,
      tasks: ['CREATE_CONTENT'],
      isImported: false,
    }));
  }

  type PublishCall = {
    body: {
      targets: Array<{ accountId: string; fbPageId: string; pageName: string }>;
      media?: { source: string; postOwnedKey: string | null } | null;
      keepMedia?: boolean;
    };
    headers: Record<string, string>;
  };

  function resultRow(
    target: { fbPageId: string; pageName: string },
    overrides: Record<string, unknown> = {}
  ) {
    return {
      accountId: ACCOUNT_ID,
      fbPageId: target.fbPageId,
      pageName: target.pageName,
      status: 'published',
      postId: `post-${target.fbPageId}`,
      reason: null,
      graphCode: null,
      graphSubcode: null,
      step: null,
      httpStatus: null,
      fbtraceId: null,
      firstCommentFailed: null,
      firstCommentReason: null,
      ...overrides,
    };
  }

  function mockPublish(
    handler: (call: PublishCall, callNumber: number) => Promise<unknown>
  ): PublishCall[] {
    const calls: PublishCall[] = [];
    (api.post as unknown as { mockImplementation: (fn: unknown) => void })
      .mockImplementation(
        async (
          _path: string,
          body: PublishCall['body'],
          options?: { headers?: Record<string, string> }
        ) => {
          const call: PublishCall = { body, headers: options?.headers ?? {} };
          calls.push(call);
          return handler(call, calls.length);
        }
      );
    return calls;
  }

  async function reachComposerWithPages(pageCount: number) {
    mockDiscoverPages = makePages(pageCount);
    renderPage();
    await waitFor(() => expect(screen.getByText(/3 accounts/)).toBeTruthy(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(
      screen.getByRole('button', { name: /Continue \(1 account\)/ })
    );
    await waitFor(
      () =>
        expect(screen.getByText(new RegExp(`${pageCount} pages found`))).toBeTruthy(),
      { timeout: 5000 }
    );
    expect(screen.getByText(new RegExp(`0 of ${pageCount} pages selected`))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
    expect(
      screen.getByText(new RegExp(`${pageCount} of ${pageCount} pages selected`))
    ).toBeTruthy();
    // No cap messaging anywhere on the step.
    expect(screen.queryByText(/at most 50/)).toBeNull();
    fireEvent.click(
      screen.getByRole('button', {
        name: new RegExp(`Continue \\(${pageCount} pages\\)`),
      })
    );
    await waitFor(
      () => expect(screen.getByRole('heading', { name: 'Composer' })).toBeTruthy(),
      { timeout: 5000 }
    );
    fireEvent.change(screen.getByPlaceholderText("What's on your mind?"), {
      target: { value: 'Hello' },
    });
  }

  it('loads accounts past the first 50: header and Select All cover all 78 selectable of 80', async () => {
    mockAccountsData = makeAccounts(80, 2);
    try {
      renderPage();
      await waitFor(
        () => expect(screen.getByText(/80 accounts/)).toBeTruthy(),
        { timeout: 5000 }
      );
      expect(screen.getByText(/0 of 78 accounts selected/)).toBeTruthy();
      // An account from the second response page is really there.
      expect(screen.getByText('Account 078')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
      expect(screen.getByText(/78 of 78 accounts selected/)).toBeTruthy();
      expect(
        screen.getByRole('button', { name: /Continue \(78 accounts\)/ })
      ).toBeTruthy();
    } finally {
      mockAccountsData = ACCOUNTS;
    }
  });

  it('a failing second accounts page is an error, never a truncated list', async () => {
    mockAccountsData = makeAccounts(80, 2);
    mockAccountsFailPage = 2;
    try {
      renderPage();
      await waitFor(
        () =>
          expect(
            screen.getByText(/Couldn't load your Facebook accounts/)
          ).toBeTruthy(),
        { timeout: 5000 }
      );
      expect(screen.queryByText(/80 accounts/)).toBeNull();
      expect(screen.queryByText(/accounts selected/)).toBeNull();
      expect(screen.queryByRole('button', { name: 'Select All' })).toBeNull();
    } finally {
      mockAccountsData = ACCOUNTS;
      mockAccountsFailPage = null;
    }
  });

  for (const [label, flags] of [
    ['truncated', { truncated: true, partial: false, droppedCount: 0 }],
    ['partial', { truncated: false, partial: true, droppedCount: 0 }],
    ['dropped pages', { truncated: false, partial: false, droppedCount: 3 }],
  ] as const) {
    it(`shows the incomplete-list note when discovery is ${label}`, async () => {
      mockDiscoverIncomplete = { ...flags };
      try {
        renderPage();
        await waitFor(() => expect(screen.getByText(/3 accounts/)).toBeTruthy(), {
          timeout: 5000,
        });
        fireEvent.click(screen.getByText('Shahzeb Malik'));
        fireEvent.click(
          screen.getByRole('button', { name: /Continue \(1 account\)/ })
        );
        await waitFor(
          () => expect(screen.getByText(/2 pages found/)).toBeTruthy(),
          { timeout: 5000 }
        );
        expect(
          screen.getByText(
            "Some pages couldn't be loaded from Facebook — the list may be incomplete."
          )
        ).toBeTruthy();
        // Back and a fresh, complete discovery clears the note.
        mockDiscoverIncomplete = {
          truncated: false,
          partial: false,
          droppedCount: 0,
        };
        fireEvent.click(screen.getAllByRole('button', { name: 'Back' })[0]);
        await waitFor(() => expect(screen.getByText(/3 accounts/)).toBeTruthy(), {
          timeout: 5000,
        });
        fireEvent.click(
          screen.getByRole('button', { name: /Continue \(1 account\)/ })
        );
        await waitFor(
          () => expect(screen.getByText(/2 pages found/)).toBeTruthy(),
          { timeout: 5000 }
        );
        expect(
          screen.queryByTestId('publish-now-discovery-incomplete')
        ).toBeNull();
      } finally {
        mockDiscoverIncomplete = {
          truncated: false,
          partial: false,
          droppedCount: 0,
        };
      }
    });
  }

  it('shows no incomplete note when discovery is complete', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText(/3 accounts/)).toBeTruthy(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByText('Shahzeb Malik'));
    fireEvent.click(
      screen.getByRole('button', { name: /Continue \(1 account\)/ })
    );
    await waitFor(() => expect(screen.getByText(/2 pages found/)).toBeTruthy(), {
      timeout: 5000,
    });
    expect(screen.queryByTestId('publish-now-discovery-incomplete')).toBeNull();
    expect(screen.queryByText(/may be incomplete/)).toBeNull();
  });

  it('omits the followers segment when unknown, shows a real 0', async () => {
    mockDiscoverPages = [
      {
        fbPageId: 'page-unknown',
        pageName: 'Unknown Followers',
        profilePictureUrl: null,
        category: 'Creator',
        currentFollowers: null,
        followersCount: null,
        tasks: ['CREATE_CONTENT'],
        isImported: false,
      },
      {
        fbPageId: 'page-zero',
        pageName: 'Zero Followers',
        profilePictureUrl: null,
        category: 'Creator',
        currentFollowers: 0,
        followersCount: 0,
        tasks: ['CREATE_CONTENT'],
        isImported: false,
      },
    ];
    try {
      renderPage();
      await waitFor(() => expect(screen.getByText(/3 accounts/)).toBeTruthy(), {
        timeout: 5000,
      });
      fireEvent.click(screen.getByText('Shahzeb Malik'));
      fireEvent.click(
        screen.getByRole('button', { name: /Continue \(1 account\)/ })
      );
      await waitFor(() => expect(screen.getByText(/2 pages found/)).toBeTruthy(), {
        timeout: 5000,
      });
      // Only the real-0 row carries a followers segment.
      expect(screen.getByText(/0 followers/)).toBeTruthy();
      expect(screen.getAllByText(/followers/)).toHaveLength(1);
    } finally {
      mockDiscoverPages = DISCOVERED;
    }
  });

  it('publishes 120 pages as 3 sequential batches with progress and aggregated results', { timeout: 20000 }, async () => {
    let releaseSecondBatch: () => void = () => {};
    const secondBatchGate = new Promise<void>((resolve) => {
      releaseSecondBatch = resolve;
    });
    const calls = mockPublish(async (call, callNumber) => {
      if (callNumber === 2) await secondBatchGate;
      return { results: call.body.targets.map((target) => resultRow(target)) };
    });
    try {
      await reachComposerWithPages(120);
      fireEvent.click(screen.getByRole('button', { name: 'Publish Now' }));
      // Batch 1 landed, batch 2 is in flight: progress and the
      // first batch's results are already visible.
      await waitFor(
        () =>
          expect(
            screen.getByText(/Publishing to 120 pages — batch 2 of 3/)
          ).toBeTruthy(),
        { timeout: 5000 }
      );
      expect(screen.getByText(/50 of 50 pages published/)).toBeTruthy();
      expect(calls).toHaveLength(2);
      releaseSecondBatch();
      await waitFor(
        () => expect(screen.getByText(/120 of 120 pages published/)).toBeTruthy(),
        { timeout: 5000 }
      );
      expect(calls.map((call) => call.body.targets.length)).toEqual([50, 50, 20]);
      // Non-final batches keep the post-owned bytes for later
      // batches; the final batch sends no flag so the route's
      // full-success cleanup still runs (spec 346 part 3).
      expect(calls.map((call) => call.body.keepMedia)).toEqual([
        true,
        true,
        undefined,
      ]);
      expect(calls[0].body.targets[0].fbPageId).toBe('page-1');
      expect(calls[1].body.targets[0].fbPageId).toBe('page-51');
      expect(calls[2].body.targets[0].fbPageId).toBe('page-101');
      const keys = calls.map((call) => call.headers['Idempotency-Key']);
      expect(keys.every((key) => typeof key === 'string' && key.length > 0)).toBe(true);
      expect(new Set(keys).size).toBe(3);
      expect(screen.queryByTestId('publish-now-batch-progress')).toBeNull();
    } finally {
      mockDiscoverPages = DISCOVERED;
    }
  });

  it('earlier batch failure keeps media on the final batch so Retry-failed still has the bytes (spec 346 residual)', { timeout: 20000 }, async () => {
    const calls = mockPublish(async (call, callNumber) => ({
      results: call.body.targets.map((target) =>
        callNumber === 1 && target.fbPageId === 'page-1'
          ? resultRow(target, {
              status: 'failed',
              postId: null,
              reason: 'Facebook is busy',
              graphCode: 1,
              step: 'feed',
              httpStatus: 400,
            })
          : resultRow(target)
      ),
    }));
    try {
      await reachComposerWithPages(120);
      fireEvent.click(screen.getByRole('button', { name: 'Publish Now' }));
      await waitFor(
        () => expect(screen.getByText(/119 of 120 pages published/)).toBeTruthy(),
        { timeout: 5000 }
      );
      expect(calls.map((call) => call.body.targets.length)).toEqual([50, 50, 20]);
      // Batches 2-3 fully succeed, but batch 1's failed page is
      // still retryable: the final batch must also keep the
      // post-owned bytes, or its full-success cleanup deletes
      // them and Retry-failed 400s.
      expect(calls.map((call) => call.body.keepMedia)).toEqual([
        true,
        true,
        true,
      ]);
      expect(
        screen.getByRole('button', { name: 'Retry failed only' })
      ).toBeTruthy();
    } finally {
      mockDiscoverPages = DISCOVERED;
    }
  });

  it('batch 2 failing keeps batch 1 results, marks the rest failed, and sends no batch 3', { timeout: 20000 }, async () => {
    const calls = mockPublish(async (call, callNumber) => {
      if (callNumber === 2) throw mockApiError(500);
      return { results: call.body.targets.map((target) => resultRow(target)) };
    });
    try {
      await reachComposerWithPages(120);
      fireEvent.click(screen.getByRole('button', { name: 'Publish Now' }));
      await waitFor(
        () => expect(screen.getByText(/50 of 120 pages published/)).toBeTruthy(),
        { timeout: 5000 }
      );
      expect(calls).toHaveLength(2);
      expect(
        screen.getAllByText(
          "Publishing didn't finish for this page. Please try again."
        )
      ).toHaveLength(70);
      // The banner surfaces the request error too.
      expect(screen.getByTestId('publish-now-error')).toBeTruthy();
      expect(
        screen.getByRole('button', { name: 'Retry failed only' })
      ).toBeTruthy();
    } finally {
      mockDiscoverPages = DISCOVERED;
    }
  });

  it('retry-failed re-batches the failed non-restricted pages and never retries restricted ones', { timeout: 20000 }, async () => {
    let releaseRetryBatch: () => void = () => {};
    const retryGate = new Promise<void>((resolve) => {
      releaseRetryBatch = resolve;
    });
    const calls = mockPublish(async (call, callNumber) => {
      if (callNumber <= 3) {
        // First run: 115 plain failures + 5 restricted (last batch).
        return {
          results: call.body.targets.map((target) => {
            const pageNumber = Number(target.fbPageId.replace('page-', ''));
            return pageNumber > 115
              ? resultRow(target, {
                  status: 'failed',
                  postId: null,
                  reason: 'Facebook has restricted this account from posting.',
                  graphCode: 1,
                  graphSubcode: 2424009,
                  step: 'feed',
                  httpStatus: 400,
                })
              : resultRow(target, {
                  status: 'failed',
                  postId: null,
                  reason: 'Facebook is busy',
                  graphCode: 1,
                  step: 'feed',
                  httpStatus: 400,
                });
          }),
        };
      }
      if (callNumber === 5) await retryGate;
      return { results: call.body.targets.map((target) => resultRow(target)) };
    });
    try {
      await reachComposerWithPages(120);
      fireEvent.click(screen.getByRole('button', { name: 'Publish Now' }));
      await waitFor(
        () => expect(screen.getByText(/0 of 120 pages published/)).toBeTruthy(),
        { timeout: 5000 }
      );
      fireEvent.click(
        screen.getByRole('button', { name: 'Retry non-restricted failures' })
      );
      await waitFor(
        () =>
          expect(screen.getByText(/Retrying 115 pages — batch 2 of 3/)).toBeTruthy(),
        { timeout: 5000 }
      );
      releaseRetryBatch();
      await waitFor(
        () => expect(screen.getByText(/115 of 120 pages published/)).toBeTruthy(),
        { timeout: 5000 }
      );
      // Initial publish: batches 1-2 failed pages, so the final
      // batch keeps the bytes for the retry too (spec 346
      // residual), even though it also fails pages itself.
      expect(calls.slice(0, 3).map((call) => call.body.keepMedia)).toEqual([
        true,
        true,
        true,
      ]);
      const retryCalls = calls.slice(3);
      expect(retryCalls.map((call) => call.body.targets.length)).toEqual([
        50, 50, 15,
      ]);
      // Retry re-batches likewise: keepMedia on non-final retry
      // batches, absent on the final one (no earlier failure in
      // the retry run, so full-success cleanup still runs).
      expect(retryCalls.map((call) => call.body.keepMedia)).toEqual([
        true,
        true,
        undefined,
      ]);
      const retriedIds = retryCalls.flatMap((call) =>
        call.body.targets.map((target) => target.fbPageId)
      );
      expect(retriedIds).toHaveLength(115);
      for (const restrictedId of ['page-116', 'page-117', 'page-118', 'page-119', 'page-120']) {
        expect(retriedIds).not.toContain(restrictedId);
      }
      const retryKeys = retryCalls.map(
        (call) => call.headers['Idempotency-Key']
      );
      expect(new Set(retryKeys).size).toBe(3);
    } finally {
      mockDiscoverPages = DISCOVERED;
    }
  });

  it('media publish batches all carry the same post-owned media', { timeout: 20000 }, async () => {
    // Mocked api: every batch must carry the identical media
    // payload, in order. (Route-side, the post-owned bytes must
    // survive until the final batch — see spec 346.)
    const copyKey =
      'users/user-1/post-media/aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa/photo.jpg';
    const calls: PublishCall[] = [];
    (api.post as unknown as { mockImplementation: (fn: unknown) => void })
      .mockImplementation(
        async (
          path: string,
          body: PublishCall['body'],
          options?: { headers?: Record<string, string> }
        ) => {
          if (path.includes('copy-library-media')) {
            return {
              storageKey: copyKey,
              url: `https://media.example.com/${copyKey}`,
              mediaType: 'image',
              thumbnailUrl: null,
            };
          }
          const call: PublishCall = { body, headers: options?.headers ?? {} };
          calls.push(call);
          return {
            results: call.body.targets.map((target) => resultRow(target)),
          };
        }
      );
    try {
      await reachComposerWithPages(120);
      fireEvent.click(screen.getByRole('button', { name: 'Image' }));
      fireEvent.click(
        screen.getByRole('button', { name: 'Attach from Media Library' })
      );
      fireEvent.click(screen.getByRole('button', { name: 'Attach test photo' }));
      await waitFor(() => expect(screen.getByText('photo.jpg')).toBeTruthy(), {
        timeout: 5000,
      });
      fireEvent.click(screen.getByRole('button', { name: 'Publish Now' }));
      await waitFor(
        () => expect(screen.getByText(/120 of 120 pages published/)).toBeTruthy(),
        { timeout: 5000 }
      );
      expect(calls.map((call) => call.body.targets.length)).toEqual([50, 50, 20]);
      expect(calls.map((call) => call.body.keepMedia)).toEqual([
        true,
        true,
        undefined,
      ]);
      for (const call of calls) {
        expect(call.body.media?.source).toBe('post-owned');
        expect(call.body.media?.postOwnedKey).toBe(copyKey);
      }
    } finally {
      mockDiscoverPages = DISCOVERED;
    }
  });
});

async function reachComposer() {
  renderPage();
  await waitFor(
    () => expect(screen.getByText(/3 accounts/)).toBeTruthy(),
    { timeout: 5000 }
  );
  fireEvent.click(screen.getByText('Shahzeb Malik'));
  fireEvent.click(
    screen.getByRole('button', { name: /Continue \(1 account\)/ })
  );
  await waitFor(
    () => expect(screen.getByText(/2 pages found/)).toBeTruthy(),
    { timeout: 5000 }
  );
  fireEvent.click(screen.getByText('Maddie Lippy'));
  fireEvent.click(screen.getByText('Sunnie James'));
  fireEvent.click(
    screen.getByRole('button', { name: /Continue \(2 pages\)/ })
  );
  await waitFor(
    () =>
      expect(
        screen.getByRole('heading', { name: 'Maddie Lippy + 1 more' })
      ).toBeTruthy(),
    { timeout: 5000 }
  );
}
