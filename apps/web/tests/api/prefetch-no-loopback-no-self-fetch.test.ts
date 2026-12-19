/**
 * Spec 286 slices 1–4 — no-self-fetch: the converted Schedule,
 * Threads-accounts, Settings, and Media prefetches load from the
 * server functions, never from the worker's own public host. With
 * global fetch stubbed to throw, the converted entries must still
 * hydrate; the Schedule pages (fully converted) must not call fetch
 * at all. If a page goes back to `serverApiFetch` for one of these
 * queries, its entry fails to hydrate here.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { signSessionToken, type SessionPayload } from '@fbuploadpro/contracts';
import TenantInAppSchedulePage from '../../src/app/tenant/[subdomain]/inapp-schedule/page';
import TenantInAppScheduleDetailPage from '../../src/app/tenant/[subdomain]/inapp-schedule/[pageId]/page';
import TenantThreadsAccountsPage from '../../src/app/tenant/[subdomain]/threads/accounts/page';
import WorkspaceSettingsPage from '../../src/app/tenant/[subdomain]/settings/page';
import TenantMediaLibraryPage from '../../src/app/tenant/[subdomain]/media/page';
import { queryKeys } from '../../src/lib/data';
import { buildMediaListScope } from '../../src/components/media/media-data';
import { createMockSupabasePages } from '../helpers/mock-supabase-pages';
import * as authClients from '@/lib/auth/clients';
import type { SupabaseClient } from '@supabase/supabase-js';

const TEST_SECRET = 'test-session-secret-0123456789abcdef';
const userId = '11111111-1111-4111-a111-111111111111';
const accountId = '22222222-2222-4222-a222-222222222222';
const pageId = '33333333-3333-4333-a333-333333333333';
const mediaFolderId = '55555555-5555-4555-a555-555555555555';
const mediaItemId = '44444444-4444-4444-a444-444444444444';

let testCookie = '';

vi.mock('next/headers', () => ({
  cookies: () => Promise.resolve({ toString: () => testCookie }),
}));

/** Thenable PostgREST-shaped builder resolving to a canned result. */
function thenableBuilder(
  resolveResult: () => { data: unknown; error: unknown; count?: number | null }
) {
  const builder: Record<string, unknown> = {};
  const chain = () => builder;
  builder.select = chain;
  builder.eq = chain;
  builder.neq = chain;
  builder.not = chain;
  builder.or = chain;
  builder.order = chain;
  builder.range = chain;
  builder.limit = chain;
  builder.in = chain;
  builder.lt = chain;
  builder.gt = chain;
  builder.gte = chain;
  builder.lte = chain;
  builder.like = chain;
  builder.ilike = chain;
  builder.is = chain;
  builder.maybeSingle = () => Promise.resolve(resolveResult());
  builder.single = () => Promise.resolve(resolveResult());
  builder.then = (onFulfilled: (value: unknown) => void) =>
    onFulfilled(resolveResult());
  return builder;
}

/**
 * Supabase double for the page render: destinations + workspaces from
 * the shared mock, and canned empty answers for the tables the
 * converted reads touch (no accounts, no credentials, no queue rows).
 *
 * Two seams the shared mock does not cover, patched here:
 * - the workspaces stub returns the non-UUID id 'ws_123', but the
 *   byoc response schema requires a UUID workspaceId (real workspace
 *   ids are UUIDs), so this test's workspaces lookup returns one;
 * - the shared mock's maybeSingle is a workspaces stub (it returns
 *   only an id), but the detail lookup needs the seeded destination
 *   row, so destinations.maybeSingle resolves from the query's own
 *   filtered + projected result.
 */
function mockSupabaseAll() {
  const workspaceId = '44444444-4444-4444-a444-444444444444';
  const pages = createMockSupabasePages([
    {
      id: pageId,
      account_id: accountId,
      external_destination_id: 'page_1',
      name: 'Alpha Page',
      avatar_url: null,
      timezone: 'UTC',
      metadata: {
        category: 'Retail',
        tasks: ['CREATE_CONTENT'],
        starting_followers: 100,
        current_followers: 120,
      },
      status: 'active',
      section: 'schedule',
      created_at: '2026-10-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
      social_accounts: { display_name: 'Alex Marketing', avatar_url: null },
    },
  ]);
  return {
    rpc: async (fn: string) => {
      if (fn === 'media_folder_children') {
        return {
          data: [
            {
              id: mediaFolderId,
              user_id: userId,
              parent_id: null,
              name: 'Reels',
              item_count: 1,
              subfolder_count: 0,
              created_at: '2026-10-07T10:00:00.000Z',
              updated_at: '2026-10-07T10:00:00.000Z',
            },
          ],
          error: null,
        };
      }
      return { data: [], error: null };
    },
    from: (table: string) => {
      if (table === 'workspaces') {
        return {
          // The resolver selects 'id' and reads one row via
          // maybeSingle; the workspaces list (slice 3) selects the
          // full column list and awaits the eq + order chain.
          select: (columns: string) =>
            columns === 'id'
              ? thenableBuilder(() => ({ data: { id: workspaceId }, error: null }))
              : thenableBuilder(() => ({
                  data: [
                    {
                      id: workspaceId,
                      owner_id: userId,
                      name: 'Acme',
                      subdomain: 'acme',
                      created_at: '2026-10-01T00:00:00.000Z',
                      updated_at: '2026-12-01T00:00:00.000Z',
                    },
                  ],
                  error: null,
                })),
        };
      }
      if (table === 'destinations') {
        const base = pages.from(table) as {
          select: (
            columns: string,
            options?: { count?: string; head?: boolean }
          ) => PromiseLike<{
            data: unknown[];
            count: number | null;
            error: null;
          }>;
        };
        return {
          select: (
            columns: string,
            options?: { count?: string; head?: boolean }
          ) => {
            const query = base.select(columns, options);
            (
              query as unknown as {
                maybeSingle: () => Promise<{
                  data: unknown | null;
                  error: null;
                }>;
              }
            ).maybeSingle = () =>
              Promise.resolve(query).then((result) => ({
                data: (result.data as unknown[])[0] ?? null,
                error: null,
              }));
            return query;
          },
        };
      }
      if (table === 'platform_credentials') {
        return thenableBuilder(() => ({ data: null, error: null }));
      }
      if (table === 'media_folders') {
        // Slice 4: the folders read selects the full row list; the
        // item-count query below reads media_items the same way.
        return thenableBuilder(() => ({
          data: [
            {
              id: mediaFolderId,
              user_id: userId,
              parent_id: null,
              name: 'Reels',
              item_count: 1,
              subfolder_count: 0,
              created_at: '2026-10-07T10:00:00.000Z',
              updated_at: '2026-10-07T10:00:00.000Z',
            },
          ],
          error: null,
        }));
      }
      if (table === 'media_items') {
        // Slice 4: the list read (select + count) and the folders
        // count query both resolve from this one row, whose
        // folder_id is the seeded folder, so the folder's item
        // count is 1 and the list total is 1.
        return thenableBuilder(() => ({
          data: [
            {
              id: mediaItemId,
              user_id: userId,
              folder_id: mediaFolderId,
              name: 'sunset-reel.mp4',
              file_size: 123456,
              mime_type: 'video/mp4',
              media_type: 'video',
              storage_key: 'users/acme/media/sunset-reel.mp4',
              url: 'https://example.com/media/sunset-reel.mp4',
              thumbnail_key: 'users/acme/thumbnails/sunset-reel.jpg',
              thumbnail_url: 'https://example.com/media/sunset-reel-thumb.jpg',
              duration_seconds: 45,
              aspect_ratio: '9:16',
              caption_text: 'Sunset vibes',
              width: 1080,
              height: 1920,
              created_at: '2026-12-01T10:00:00.000Z',
              updated_at: '2026-12-01T10:00:00.000Z',
            },
          ],
          error: null,
          count: 1,
        }));
      }
      // social_accounts (counts + slices) and queue_items (counts):
      // empty everywhere, so counts are 0 and slices are [].
      return thenableBuilder(() => ({ data: [], error: null, count: 0 }));
    },
  } as unknown as SupabaseClient;
}

type DehydratedQuery = {
  queryKey: unknown;
  state: { status: string; data?: unknown; error?: unknown };
};

function findQuery(state: { queries: DehydratedQuery[] }, key: unknown) {
  const wanted = JSON.stringify(key);
  return state.queries.find((q) => JSON.stringify(q.queryKey) === wanted);
}

describe('spec 286 — converted prefetches never self-fetch', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    process.env.SESSION_SECRET = TEST_SECRET;
    const token = await signSessionToken(
      {
        userId,
        email: 'alex@gmail.com',
        name: 'Alex Acme',
        subdomain: 'acme',
        role: 'user',
        status: 'active',
      } as SessionPayload,
      TEST_SECRET
    );
    testCookie = `fbup_session=${token}`;
    vi.spyOn(authClients, 'getSupabaseAdminClient').mockReturnValue(
      mockSupabaseAll() as never
    );
    // Any fetch is a self-fetch (loopback): fail it loudly.
    fetchSpy = vi.fn(() => {
      throw new Error('self-fetch attempted — a converted prefetch hit fetch()');
    });
    vi.stubGlobal('fetch', fetchSpy);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('list page: both converted entries hydrate with fetch never called', async () => {
    const element = (await TenantInAppSchedulePage({
      params: Promise.resolve({ subdomain: 'acme' }),
      searchParams: Promise.resolve({}),
    })) as unknown as { props: { state: { queries: DehydratedQuery[] } } };
    const state = element.props.state;
    const tenant = queryKeys.tenant('acme');

    const pagesEntry = findQuery(
      state,
      tenant.pages.listPage({
        page: 1,
        // Spec 321: the hub prefetches 50/page with the ADU sort
        // (SCHEDULE_HUB_PAGE_SIZE + sort 'attention') — the lookup
        // key must match the prefetch key exactly or the client
        // refetches on mount.
        limit: 50,
        search: '',
        status: 'all',
        account: 'all',
        sort: 'attention',
      })
    );
    expect(pagesEntry?.state.status).toBe('success');
    expect(
      (pagesEntry?.state.data as { pages: Array<{ id: string }> }).pages.map(
        (p) => p.id
      )
    ).toEqual([pageId]);

    const accountsEntry = findQuery(state, tenant.accounts.listAll);
    expect(accountsEntry?.state.status).toBe('success');
    expect(accountsEntry?.state.data).toEqual({ accounts: [], total: 0 });

    // Spec 313: the BYOC status is no longer prefetched on this page
    // — the shell never reads it (Facebook connect falls back to the
    // global app instead of gating on BYOC). The Settings surface
    // keeps its own BYOC fetch (see the settings-page test below).
    expect(findQuery(state, tenant.settings.byoc)).toBeUndefined();

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('detail page: all four entries hydrate with fetch never called', async () => {
    const element = (await TenantInAppScheduleDetailPage({
      params: Promise.resolve({ subdomain: 'acme', pageId }),
    })) as unknown as { props: { state: { queries: DehydratedQuery[] } } };
    const state = element.props.state;
    const tenant = queryKeys.tenant('acme');

    const detailEntry = findQuery(state, tenant.pages.detail(pageId));
    expect(detailEntry?.state.status).toBe('success');
    expect(
      (detailEntry?.state.data as { page: { id: string } }).page.id
    ).toBe(pageId);

    const listEntry = findQuery(state, tenant.pages.list);
    expect(listEntry?.state.status).toBe('success');
    expect(
      (listEntry?.state.data as { pages: Array<{ id: string }> }).pages.map(
        (p) => p.id
      )
    ).toEqual([pageId]);

    // Queue + slots are converted in Part 2: they hydrate from the
    // server functions with the canned empty answers, and fetch is
    // never called anywhere on the page. If either entry goes back
    // to `serverApiFetch`, it fails to hydrate here (and TanStack
    // drops the failed entry from the dehydrated state entirely).
    const queueEntry = findQuery(state, tenant.queue.items(pageId));
    expect(queueEntry?.state.status).toBe('success');
    expect(queueEntry?.state.data).toEqual({
      items: [],
      total: 0,
      limit: 50,
      offset: 0,
      queuedCount: 0,
      publishedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      cancelledCount: 0,
      publishingCount: 0,
    });

    const slotsEntry = findQuery(state, tenant.pages.slots(pageId));
    expect(slotsEntry?.state.status).toBe('success');
    expect(slotsEntry?.state.data).toEqual({ slots: [], total: 0 });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('threads accounts page hydrates both entries server-side', async () => {
    const element = (await TenantThreadsAccountsPage({
      params: Promise.resolve({ subdomain: 'acme' }),
      searchParams: Promise.resolve({}),
    })) as unknown as { props: { state: { queries: DehydratedQuery[] } } };
    const state = element.props.state;
    const tenant = queryKeys.tenant('acme');

    // The list entry hydrates with the rows — no loopback happened for
    // it. If it goes back to `serverApiFetch`, it fails to hydrate
    // here (and TanStack drops the failed entry entirely).
    const listEntry = findQuery(
      state,
      tenant.threadsAccounts.listPage({
        page: 1,
        limit: 30,
        search: '',
        status: 'all',
      })
    );
    expect(listEntry?.state.status).toBe('success');
    expect(listEntry?.state.data).toEqual({
      accounts: [],
      total: 0,
      page: 1,
      limit: 30,
      totalPages: 0,
      healthCounts: { connected: 0, expired: 0, error: 0 },
    });

    // The credentials entry hydrates from the server function too
    // (slice 2 Part 2): with no credentials saved it is the empty
    // shape, and no fetch happens anywhere on the page. If it goes
    // back to `serverApiFetch`, it fails to hydrate here.
    const credentialsEntry = findQuery(
      state,
      tenant.settings.platformCredentials('threads')
    );
    expect(credentialsEntry?.state.status).toBe('success');
    expect(credentialsEntry?.state.data).toEqual({
      workspaceId: '44444444-4444-4444-a444-444444444444',
      subdomain: 'acme',
      platform: 'threads',
      appId: '',
      secretHint: null,
      hasSecret: false,
      status: 'unverified',
      lastTestedAt: null,
      connectedAt: null,
      configId: null,
      appName: null,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  async function renderSettings(tab?: string) {
    const element = (await WorkspaceSettingsPage({
      params: Promise.resolve({ subdomain: 'acme' }),
      searchParams: Promise.resolve(tab ? { tab } : {}),
    })) as unknown as { props: { state: { queries: DehydratedQuery[] } } };
    return element.props.state;
  }

  const expectedWorkspaces = {
    workspaces: [
      {
        id: '44444444-4444-4444-a444-444444444444',
        ownerId: userId,
        name: 'Acme',
        subdomain: 'acme',
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
  };

  it('settings page (general tab): workspaces entry hydrates with fetch never called', async () => {
    const state = await renderSettings();
    const tenant = queryKeys.tenant('acme');

    // The workspaces entry hydrates from the server function (slice
    // 3). If it goes back to `serverApiFetch`, it fails to hydrate
    // here (and TanStack drops the failed entry entirely).
    const workspacesEntry = findQuery(state, tenant.workspaces.list);
    expect(workspacesEntry?.state.status).toBe('success');
    expect(workspacesEntry?.state.data).toEqual(expectedWorkspaces);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('settings page (facebook tab): workspaces + byoc entries hydrate', async () => {
    const state = await renderSettings('facebook');
    const tenant = queryKeys.tenant('acme');

    const workspacesEntry = findQuery(state, tenant.workspaces.list);
    expect(workspacesEntry?.state.status).toBe('success');
    expect(workspacesEntry?.state.data).toEqual(expectedWorkspaces);

    const byocEntry = findQuery(state, tenant.settings.byoc);
    expect(byocEntry?.state.status).toBe('success');
    expect(byocEntry?.state.data).toMatchObject({
      workspaceId: '44444444-4444-4444-a444-444444444444',
      subdomain: 'acme',
      fbAppId: '',
      hasSecret: false,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('settings page (threads tab): workspaces + credentials entries hydrate', async () => {
    const state = await renderSettings('threads');
    const tenant = queryKeys.tenant('acme');

    const workspacesEntry = findQuery(state, tenant.workspaces.list);
    expect(workspacesEntry?.state.status).toBe('success');
    expect(workspacesEntry?.state.data).toEqual(expectedWorkspaces);

    const credentialsEntry = findQuery(
      state,
      tenant.settings.platformCredentials('threads')
    );
    expect(credentialsEntry?.state.status).toBe('success');
    expect(credentialsEntry?.state.data).toEqual({
      workspaceId: '44444444-4444-4444-a444-444444444444',
      subdomain: 'acme',
      platform: 'threads',
      appId: '',
      secretHint: null,
      hasSecret: false,
      status: 'unverified',
      lastTestedAt: null,
      connectedAt: null,
      configId: null,
      appName: null,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('media page hydrates both entries server-side with fetch never called', async () => {
    const element = (await TenantMediaLibraryPage({
      params: Promise.resolve({ subdomain: 'acme' }),
      searchParams: Promise.resolve({}),
    })) as unknown as { props: { state: { queries: DehydratedQuery[] } } };
    const state = element.props.state;
    const tenant = queryKeys.tenant('acme');

    // Slice 4: both entries hydrate from the lib/server functions.
    // If either goes back to `serverApiFetch`, it fails to hydrate
    // here (and TanStack drops the failed entry entirely).
    const foldersEntry = findQuery(state, [
      ...tenant.media.folders,
      'children',
      null,
    ]);
    expect(foldersEntry?.state.status).toBe('success');
    expect(foldersEntry?.state.data).toEqual([
      {
        id: mediaFolderId,
        userId,
        parentId: null,
        name: 'Reels',
        itemCount: 1,
        subfolderCount: 0,
        createdAt: '2026-10-07T10:00:00.000Z',
        updatedAt: '2026-10-07T10:00:00.000Z',
      },
    ]);

    // Spec 335: the list entry is the root scope's first page in
    // infinite-query shape, keyed by that scope.
    const rootScope = buildMediaListScope({
      currentFolderId: null,
      searchQuery: '',
      mediaTypeFilter: 'all',
      sortOption: 'created_at:desc',
    });
    const listEntry = findQuery(state, [...tenant.media.list, rootScope]);
    expect(listEntry?.state.status).toBe('success');
    expect(listEntry?.state.data).toEqual({
      pages: [
        {
          total: 1,
          items: [
            {
              id: mediaItemId,
              userId,
              folderId: mediaFolderId,
              name: 'sunset-reel.mp4',
              fileSize: 123456,
              mimeType: 'video/mp4',
              mediaType: 'video',
              storageKey: 'users/acme/media/sunset-reel.mp4',
              url: 'https://example.com/media/sunset-reel.mp4',
              thumbnailKey: 'users/acme/thumbnails/sunset-reel.jpg',
              thumbnailUrl: 'https://example.com/media/sunset-reel-thumb.jpg',
              durationSeconds: 45,
              aspectRatio: '9:16',
              captionText: 'Sunset vibes',
              width: 1080,
              height: 1920,
              createdAt: '2026-12-01T10:00:00.000Z',
              updatedAt: '2026-12-01T10:00:00.000Z',
            },
          ],
        },
      ],
      pageParams: [0],
    });

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
