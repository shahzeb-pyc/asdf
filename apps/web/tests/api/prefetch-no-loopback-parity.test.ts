/**
 * Spec 286 slice 1 — parity: each data function returns exactly what its
 * API route returned, on the same fixture/seed. The routes delegate to
 * the data functions, so a drift between them fails here. This is the
 * test that must fail if a page ever goes back to `serverApiFetch` for
 * these queries (see the no-self-fetch test alongside it).
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import {
  encryptToken,
  signSessionToken,
  verifySessionToken,
  type DatabaseClient,
  type SessionPayload,
} from '@fbuploadpro/contracts';
import { handleListPages } from '../../src/app/api/tenant/[subdomain]/pages/route';
import { handleGetPage } from '../../src/app/api/tenant/[subdomain]/pages/[pageId]/route';
import { handleListAccounts } from '../../src/app/api/tenant/[subdomain]/accounts/route';
import { handleListQueueItems } from '../../src/app/api/tenant/[subdomain]/publishing/queue/route';
import { handleListQueueSlots } from '../../src/app/api/tenant/[subdomain]/pages/[pageId]/slots/route';
import { GET as getByoc } from '../../src/app/api/tenant/[subdomain]/settings/byoc/route';
import {
  getFacebookPageDetail,
  listFacebookPages,
  listQueueSlots,
} from '../../src/lib/server/pages';
import { listQueueItems } from '../../src/lib/server/queue';
import {
  listAllFacebookAccounts,
  listFacebookAccounts,
} from '../../src/lib/server/accounts';
import { getByocSettings } from '../../src/lib/server/settings';
import { createMockSupabasePages } from '../helpers/mock-supabase-pages';
import * as authClients from '@/lib/auth/clients';
import type { SupabaseClient } from '@supabase/supabase-js';

const TEST_SECRET = 'test-session-secret-0123456789abcdef';
const TEST_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const userId = '11111111-1111-4111-a111-111111111111';
const accountId = '22222222-2222-4222-a222-222222222222';
const pageId = '33333333-3333-4333-a333-333333333333';
const pageId2 = '33333333-3333-4333-a333-333333333332';

const sessionPayload = {
  userId,
  email: 'alex@gmail.com',
  name: 'Alex Acme',
  subdomain: 'acme',
  role: 'user',
  status: 'active',
} as const;

/** Pure SQL double: answers by SQL substring, in the order given. */
function mockSqlDb(handlers: Array<[string, unknown]>) {
  return {
    query: vi.fn((sql: string, params?: unknown[]) => {
      for (const [needle, rows] of handlers) {
        if (sql.includes(needle)) {
          // Honour LIMIT/OFFSET params on data queries so pagination
          // (and the listAll walk) behaves like the database.
          if (sql.includes('LIMIT') && Array.isArray(rows) && params) {
            const limit = Number(params[params.length - 2]);
            const offset = Number(params[params.length - 1]);
            if (Number.isFinite(limit) && Number.isFinite(offset)) {
              return Promise.resolve(rows.slice(offset, offset + limit));
            }
          }
          return Promise.resolve(rows);
        }
      }
      return Promise.resolve([]);
    }),
  } as unknown as DatabaseClient;
}

function pageRow(overrides: Record<string, unknown>) {
  return {
    id: pageId,
    facebook_account_id: accountId,
    account_display_name: 'Alex Marketing',
    account_avatar_url: null,
    fb_page_id: 'page_1',
    page_name: 'Alpha Page',
    profile_picture_url: null,
    timezone: 'UTC',
    category: 'Retail',
    starting_followers: 100,
    current_followers: 120,
    followers_updated_at: '2026-12-01T00:00:00.000Z',
    status: 'active',
    tasks: ['CREATE_CONTENT'],
    unmatched_post_types: null,
    rate_limited_at: null,
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function accountRow(overrides: Record<string, unknown>) {
  return {
    id: accountId,
    fb_account_id: 'fb_act_1',
    display_name: 'Alex Marketing',
    profile_picture_url: null,
    gender: null,
    account_link: null,
    status: 'active',
    token_expires_at: null,
    connected_pages_count: 1,
    connected_pages: [],
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

const queueItemId = '55555555-5555-4555-a555-555555555555';
const queueItemId2 = '55555555-5555-4555-a555-555555555554';
const slotId = '66666666-6666-4666-a666-666666666666';

/** SQL-path queue row: flat media columns + the queue's own media_url. */
function queueRowSql(overrides: Record<string, unknown>) {
  return {
    id: queueItemId,
    destination_id: pageId,
    slot_id: slotId,
    media_item_id: '77777777-7777-4777-a777-777777777777',
    kind: 'video',
    platform_format: 'reel',
    link_url: null,
    scheduled_time: null,
    caption: 'Reel caption',
    first_comment: 'First!',
    status: 'queued',
    retry_count: 0,
    max_retries: 3,
    external_post_id: null,
    external_comment_id: null,
    published_at: null,
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: '2026-12-01T10:00:00.000Z',
    media_name: 'clip.mp4',
    media_type: 'video',
    media_thumbnail_url: 'https://example.com/thumb.jpg',
    media_url: 'https://example.com/clip.mp4',
    media_aspect_ratio: '9:16',
    media_duration_seconds: 42,
    queue_media_url: null,
    ...overrides,
  };
}

/** Supabase-path queue row: embedded media object + own media_url. */
function queueRowSupabase(overrides: Record<string, unknown>) {
  return {
    id: queueItemId,
    destination_id: pageId,
    slot_id: slotId,
    media_item_id: '77777777-7777-4777-a777-777777777777',
    kind: 'video',
    platform_format: 'reel',
    link_url: null,
    scheduled_time: null,
    caption: 'Reel caption',
    first_comment: 'First!',
    status: 'queued',
    retry_count: 0,
    max_retries: 3,
    external_post_id: null,
    external_comment_id: null,
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: '2026-12-01T10:00:00.000Z',
    media_url: null,
    media: {
      name: 'clip.mp4',
      media_type: 'video',
      thumbnail_url: 'https://example.com/thumb.jpg',
      url: 'https://example.com/clip.mp4',
      aspect_ratio: '9:16',
      duration_seconds: 42,
    },
    ...overrides,
  };
}

/** SQL-path slot row: the SELECT aliases (fb_page_id / slot_time). */
function slotRowSql(overrides: Record<string, unknown>) {
  return {
    id: slotId,
    fb_page_id: pageId,
    slot_time: '09:00',
    is_active: true,
    allowed_formats: ['image', 'video'],
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

/** Supabase-path slot row: raw column names. */
function slotRowSupabase(overrides: Record<string, unknown>) {
  return {
    id: slotId,
    destination_id: pageId,
    time_of_day: '09:00',
    is_active: true,
    kind: ['image', 'video'],
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

/**
 * Supabase double for the queue + slots reads, modelled on the
 * destinations test's builder: destinations (paged loop), queue_items
 * (eq/in filters, head counts, range slicing), posting_slots, and the
 * workspaces lookups — the resolver selects 'id', the reads select
 * 'owner_id'.
 */
function queueSlotsSupabase(opts: {
  destinations: Array<{ id: string; status: string; fb_status: string | null }>;
  queueRows: Array<Record<string, unknown>>;
  slotRows: Array<Record<string, unknown>>;
  pageTimezone?: string;
}) {
  const builder = (table: string) => {
    const state: {
      selectColumns: string | undefined;
      head: boolean;
      eqFilters: Array<[string, unknown]>;
      inFilters: Array<[string, unknown[]]>;
      range: [number, number] | null;
    } = { selectColumns: undefined, head: false, eqFilters: [], inFilters: [], range: null };
    const chain: Record<string, unknown> = {
      select: (columns: string, selOpts?: { head?: boolean; count?: string }) => {
        state.selectColumns = columns;
        state.head = selOpts?.head === true;
        return chain;
      },
      eq: (column: string, value: unknown) => {
        state.eqFilters.push([column, value]);
        return chain;
      },
      in: (column: string, values: unknown[]) => {
        state.inFilters.push([column, values]);
        return chain;
      },
      order: () => chain,
      range: (from: number, to: number) => {
        state.range = [from, to];
        return chain;
      },
      maybeSingle: async () => {
        if (table === 'workspaces') {
          return state.selectColumns === 'id'
            ? { data: { id: 'ws_123' }, error: null }
            : { data: { owner_id: userId }, error: null };
        }
        if (table === 'destinations') {
          return {
            data: { id: pageId, timezone: opts.pageTimezone ?? 'UTC' },
            error: null,
          };
        }
        return { data: null, error: null };
      },
    };
    // Awaitable: the reads await the queue/destinations/slots chains.
    (chain as { then: unknown }).then = (
      onFulfilled: (value: unknown) => unknown,
      onRejected?: (reason: unknown) => unknown
    ) => {
      let result: unknown;
      if (table === 'destinations') {
        const [from, to] = state.range ?? [0, 999];
        result = { data: opts.destinations.slice(from, to + 1), error: null };
      } else if (table === 'queue_items') {
        let rows = [...opts.queueRows];
        for (const [column, value] of state.eqFilters) {
          if (column === 'destination_id') {
            rows = rows.filter((r) => r.destination_id === value);
          } else if (column === 'status') {
            rows = rows.filter((r) => r.status === value);
          }
        }
        for (const [column, values] of state.inFilters) {
          if (column === 'destination_id') {
            rows = rows.filter((r) => (values as unknown[]).includes(r.destination_id));
          }
        }
        if (state.head) {
          result = { data: [], count: rows.length, error: null };
        } else {
          const [from, to] = state.range ?? [0, 999];
          result = { data: rows.slice(from, to + 1), count: rows.length, error: null };
        }
      } else if (table === 'posting_slots') {
        let rows = [...opts.slotRows];
        for (const [column, value] of state.eqFilters) {
          if (column === 'destination_id') {
            rows = rows.filter((r) => r.destination_id === value);
          }
        }
        result = { data: rows, error: null };
      } else {
        result = { data: [], error: null };
      }
      return Promise.resolve(result).then(onFulfilled, onRejected);
    };
    return chain;
  };
  return { from: (table: string) => builder(table) } as unknown as SupabaseClient;
}

describe('spec 286 slice 1 — route/data-function parity', () => {
  let cookie: string;
  let session: SessionPayload;

  beforeEach(async () => {
    process.env.SESSION_SECRET = TEST_SECRET;
    process.env.TOKEN_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
    const token = await signSessionToken(sessionPayload, TEST_SECRET);
    cookie = `fbup_session=${token}`;
    session = await verifySessionToken(token, TEST_SECRET);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function pagesListDb() {
    const rows = [
      pageRow({}),
      pageRow({
        id: pageId2,
        fb_page_id: 'page_2',
        page_name: 'Beta Page',
        status: 'paused',
        current_followers: 90,
      }),
    ];
    return mockSqlDb([
      ['FROM workspaces', [{ id: 'ws_123' }]],
      ['COUNT(*)', [{ total: 2, attention_total: 0 }]],
      ['FROM destinations', rows],
      ['FROM queue_items', []],
    ]);
  }

  it('pages list (SQL path): route and data function return identical JSON', async () => {
    const db = pagesListDb();
    const req = new NextRequest('http://localhost:3000/api/tenant/acme/pages', {
      headers: { cookie },
    });
    const routeRes = await handleListPages(req, 'acme', db);
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();

    const data = await listFacebookPages({ session, subdomain: 'acme', dbClient: db });
    expect(data).toEqual(routeJson);
  });

  it('pages list (Supabase path): route and data function return identical JSON', async () => {
    const mockSupabase = createMockSupabasePages([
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
    const req = new NextRequest('http://localhost:3000/api/tenant/acme/pages', {
      headers: { cookie },
    });
    const routeRes = await handleListPages(
      req,
      'acme',
      mockSupabase as unknown as DatabaseClient
    );
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();

    const data = await listFacebookPages({
      session,
      subdomain: 'acme',
      dbClient: mockSupabase as unknown as DatabaseClient,
    });
    expect(data).toEqual(routeJson);
  });

  it('page detail (SQL path): route and data function return identical JSON', async () => {
    const db = mockSqlDb([
      ['FROM workspaces', [{ id: 'ws_123' }]],
      ['FROM destinations', [pageRow({})]],
      ['FROM queue_items', []],
    ]);
    const req = new NextRequest(
      `http://localhost:3000/api/tenant/acme/pages/${pageId}`,
      { headers: { cookie } }
    );
    const routeRes = await handleGetPage(req, 'acme', pageId, db);
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();

    const data = await getFacebookPageDetail({
      session,
      subdomain: 'acme',
      pageId,
      dbClient: db,
    });
    expect(data).toEqual(routeJson);
  });

  it('page detail: both answer 404 for a missing page', async () => {
    const db = mockSqlDb([
      ['FROM workspaces', [{ id: 'ws_123' }]],
      ['FROM destinations', []],
      ['FROM queue_items', []],
    ]);
    const req = new NextRequest(
      `http://localhost:3000/api/tenant/acme/pages/${pageId}`,
      { headers: { cookie } }
    );
    const routeRes = await handleGetPage(req, 'acme', pageId, db);
    expect(routeRes.status).toBe(404);
    expect(await routeRes.json()).toEqual({ error: 'Page not found' });

    await expect(
      getFacebookPageDetail({ session, subdomain: 'acme', pageId, dbClient: db })
    ).rejects.toMatchObject({ status: 404, message: 'Page not found' });
  });

  function accountsListDb(count: number) {
    const rows = Array.from({ length: count }, (_, i) =>
      accountRow({
        id: `22222222-2222-4222-a222-2222222222${String(i).padStart(2, '0')}`,
        fb_account_id: `fb_act_${i}`,
        display_name: `Account ${i}`,
      })
    );
    return mockSqlDb([
      ['FROM workspaces', [{ id: 'ws_123' }]],
      ['SELECT 1 AS one', []],
      [
        'COUNT(*)',
        [{ total: count, connected_count: count, expired_count: 0, error_count: 0 }],
      ],
      ['FROM social_accounts', rows],
    ]);
  }

  it('accounts list (SQL path): route and data function return identical JSON', async () => {
    const db = accountsListDb(2);
    const req = new NextRequest(
      'http://localhost:3000/api/tenant/acme/accounts',
      { headers: { cookie } }
    );
    const routeRes = await handleListAccounts(req, 'acme', db);
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();

    const data = await listFacebookAccounts({
      session,
      subdomain: 'acme',
      dbClient: db,
    });
    expect(data).toEqual(routeJson);
  });

  it('accounts listAll: the data-function walk matches a per-page walk over the route', async () => {
    const db = accountsListDb(55);
    // The shell's walk over the API: page through limit-50 until covered.
    const viaRoute: unknown[] = [];
    let page = 1;
    let total = Number.POSITIVE_INFINITY;
    while (viaRoute.length < total) {
      const req = new NextRequest(
        `http://localhost:3000/api/tenant/acme/accounts?page=${page}&limit=50`,
        { headers: { cookie } }
      );
      const res = await handleListAccounts(req, 'acme', db);
      expect(res.status).toBe(200);
      const json = await res.json();
      if (json.accounts.length === 0) break;
      viaRoute.push(...json.accounts);
      total = json.total;
      page += 1;
    }

    const walked = await listAllFacebookAccounts({
      session,
      subdomain: 'acme',
      dbClient: db,
    });
    expect(walked.accounts).toEqual(viaRoute);
    expect(walked.total).toBe(viaRoute.length);
    expect(walked.total).toBe(55);
  });

  it('accounts list: both reject an unknown status filter with 400', async () => {
    const db = accountsListDb(0);
    const req = new NextRequest(
      'http://localhost:3000/api/tenant/acme/accounts?status=bogus',
      { headers: { cookie } }
    );
    const routeRes = await handleListAccounts(req, 'acme', db);
    expect(routeRes.status).toBe(400);
    expect(await routeRes.json()).toEqual({
      error: 'Unknown status filter: bogus',
    });

    await expect(
      listFacebookAccounts({ session, subdomain: 'acme', status: 'bogus', dbClient: db })
    ).rejects.toMatchObject({
      status: 400,
      message: 'Unknown status filter: bogus',
    });
  });

  function byocSupabase(credentialsRow: Record<string, unknown> | null) {
    const chain = (result: { data: unknown; error: unknown }) => {
      const builder: {
        eq: () => unknown;
        maybeSingle: () => Promise<{ data: unknown; error: unknown }>;
      } = {
        eq: () => builder,
        maybeSingle: () => Promise.resolve(result),
      };
      return builder;
    };
    return {
      from: (table: string) => ({
        select: () =>
          table === 'workspaces'
            ? chain({ data: { id: '22222222-2222-4222-a222-222222222222' }, error: null })
            : chain({ data: credentialsRow, error: null }),
      }),
    } as unknown as SupabaseClient;
  }

  it('byoc settings (no credentials): route and data function return identical JSON', async () => {
    const mock = byocSupabase(null);
    vi.spyOn(authClients, 'getSupabaseAdminClient').mockReturnValue(mock as never);
    const req = new NextRequest(
      'http://localhost:3000/api/tenant/acme/settings/byoc',
      { headers: { cookie } }
    );
    const routeRes = await getByoc(req, { params: Promise.resolve({ subdomain: 'acme' }) });
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();

    const data = await getByocSettings({ session, subdomain: 'acme' });
    expect(data).toEqual(routeJson);
    expect(data).toEqual({
      workspaceId: '22222222-2222-4222-a222-222222222222',
      subdomain: 'acme',
      fbAppId: '',
      fbAppSecretHint: null,
      hasSecret: false,
      status: 'unverified',
      lastTestedAt: null,
      fbAppName: null,
      connectedAt: null,
    });
  });

  it('byoc settings (stored credentials): route and data function return identical JSON', async () => {
    const encrypted = await encryptToken('super-secret-app-secret', TEST_ENCRYPTION_KEY);
    const mock = byocSupabase({
      id: 'cred_1',
      workspace_id: 'ws_123',
      platform: 'facebook',
      client_id: '123456789',
      encrypted_client_secret: encrypted,
      status: 'valid',
      last_tested_at: '2026-12-01T00:00:00.000Z',
      app_name: 'Acme App',
      config_id: null,
      created_at: '2026-11-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    });
    vi.spyOn(authClients, 'getSupabaseAdminClient').mockReturnValue(mock as never);
    const req = new NextRequest(
      'http://localhost:3000/api/tenant/acme/settings/byoc',
      { headers: { cookie } }
    );
    const routeRes = await getByoc(req, { params: Promise.resolve({ subdomain: 'acme' }) });
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();

    const data = await getByocSettings({ session, subdomain: 'acme' });
    expect(data).toEqual(routeJson);
    expect(data.fbAppId).toBe('123456789');
    expect(data.hasSecret).toBe(true);
    expect(data.fbAppSecretHint).toContain('••••');
    expect(data.fbAppName).toBe('Acme App');
  });

  function queueItemsDb() {
    return mockSqlDb([
      ['FROM workspaces', [{ id: 'ws_123', owner_id: userId }]],
      ['AS total', [{ total: 2 }]],
      [
        'LEFT JOIN media_items',
        [
          queueRowSql({}),
          queueRowSql({
            id: queueItemId2,
            slot_id: null,
            media_item_id: null,
            kind: 'image',
            platform_format: null,
            link_url: 'https://example.com/landing',
            scheduled_time: '2026-12-02T09:00:00.000Z',
            caption: 'Image post',
            first_comment: null,
            status: 'published',
            retry_count: 1,
            external_post_id: 'fb_post_1',
            external_comment_id: 'fb_comment_1',
            published_at: '2026-12-02T09:05:00.000Z',
            created_at: '2026-12-01T11:00:00.000Z',
            updated_at: '2026-12-02T09:05:00.000Z',
            media_name: null,
            media_type: null,
            media_thumbnail_url: null,
            media_url: null,
            media_aspect_ratio: null,
            media_duration_seconds: null,
            queue_media_url: 'https://example.com/owned/photo.jpg',
          }),
        ],
      ],
      [
        'as cnt',
        [
          { status: 'queued', cnt: 1 },
          { status: 'published', cnt: 1 },
        ],
      ],
    ]);
  }

  it('queue items (SQL path): route and data function return identical JSON', async () => {
    const db = queueItemsDb();
    const req = new NextRequest(
      `http://localhost:3000/api/tenant/acme/publishing/queue?pageId=${pageId}`,
      { headers: { cookie } }
    );
    const routeRes = await handleListQueueItems(req, 'acme', db);
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();

    const data = await listQueueItems({
      session,
      subdomain: 'acme',
      pageId,
      dbClient: db,
    });
    expect(data).toEqual(routeJson);
    // The seeds pin both media shapes: joined library media on the
    // queued reel, and the post-owned URL fallback on the published
    // image (no library row).
    expect(routeJson.items[0].postFormat).toBe('reel');
    expect(routeJson.items[0].media.name).toBe('clip.mp4');
    expect(routeJson.items[1].media.name).toBe('photo.jpg');
    expect(routeJson.queuedCount).toBe(1);
    expect(routeJson.publishedCount).toBe(1);
  });

  it('queue items (Supabase path): route and data function return identical JSON', async () => {
    const mock = queueSlotsSupabase({
      destinations: [{ id: pageId, status: 'active', fb_status: null }],
      queueRows: [
        queueRowSupabase({}),
        queueRowSupabase({
          id: queueItemId2,
          slot_id: null,
          media_item_id: null,
          kind: 'image',
          platform_format: null,
          link_url: 'https://example.com/landing',
          scheduled_time: '2026-12-02T09:00:00.000Z',
          caption: 'Image post',
          first_comment: null,
          status: 'published',
          retry_count: 1,
          external_post_id: 'fb_post_1',
          external_comment_id: 'fb_comment_1',
          created_at: '2026-12-01T11:00:00.000Z',
          updated_at: '2026-12-02T09:05:00.000Z',
          media_url: 'https://example.com/owned/photo.jpg',
          media: null,
        }),
      ],
      slotRows: [],
    });
    const req = new NextRequest(
      `http://localhost:3000/api/tenant/acme/publishing/queue?pageId=${pageId}`,
      { headers: { cookie } }
    );
    const routeRes = await handleListQueueItems(
      req,
      'acme',
      mock as unknown as DatabaseClient
    );
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();

    const data = await listQueueItems({
      session,
      subdomain: 'acme',
      pageId,
      dbClient: mock as unknown as DatabaseClient,
    });
    expect(data).toEqual(routeJson);
    expect(routeJson.items[1].media.name).toBe('photo.jpg');
    expect(routeJson.queuedCount).toBe(1);
    expect(routeJson.publishedCount).toBe(1);
  });

  it('queue items: route rejects an unknown status filter with 400', async () => {
    // Query validation stays in the route (the INVALID_QUERY body
    // carries zod `details` the data function cannot reproduce) —
    // the data function takes the validated query instead.
    const db = queueItemsDb();
    const req = new NextRequest(
      `http://localhost:3000/api/tenant/acme/publishing/queue?pageId=${pageId}&status=bogus`,
      { headers: { cookie } }
    );
    const routeRes = await handleListQueueItems(req, 'acme', db);
    expect(routeRes.status).toBe(400);
    const body = await routeRes.json();
    expect(body.error).toBe('INVALID_QUERY');
    expect(body.details).toBeDefined();
  });

  function queueSlotsDb() {
    return mockSqlDb([
      ['FROM workspaces', [{ id: 'ws_123', owner_id: userId }]],
      ['FROM destinations', [{ id: pageId, timezone: 'Asia/Karachi' }]],
      [
        'FROM posting_slots',
        [
          slotRowSql({}),
          slotRowSql({
            id: '66666666-6666-4666-a666-666666666665',
            slot_time: '18:30',
            allowed_formats: ['reel'],
          }),
        ],
      ],
    ]);
  }

  it('queue slots (SQL path): route and data function return identical JSON', async () => {
    const db = queueSlotsDb();
    const req = new NextRequest(
      `http://localhost:3000/api/tenant/acme/pages/${pageId}/slots`,
      { headers: { cookie } }
    );
    const routeRes = await handleListQueueSlots(req, 'acme', pageId, db);
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();

    const data = await listQueueSlots({
      session,
      subdomain: 'acme',
      pageId,
      dbClient: db,
    });
    expect(data).toEqual(routeJson);
    expect(routeJson.slots).toHaveLength(2);
    expect(routeJson.slots[0].timezone).toBe('Asia/Karachi');
    expect(routeJson.slots[1].allowedFormats).toEqual(['reel']);
  });

  it('queue slots (Supabase path): route and data function return identical JSON', async () => {
    const mock = queueSlotsSupabase({
      destinations: [{ id: pageId, status: 'active', fb_status: null }],
      queueRows: [],
      slotRows: [
        slotRowSupabase({}),
        slotRowSupabase({
          id: '66666666-6666-4666-a666-666666666665',
          time_of_day: '18:30',
          kind: ['reel'],
        }),
      ],
      pageTimezone: 'Asia/Karachi',
    });
    const req = new NextRequest(
      `http://localhost:3000/api/tenant/acme/pages/${pageId}/slots`,
      { headers: { cookie } }
    );
    const routeRes = await handleListQueueSlots(
      req,
      'acme',
      pageId,
      mock as unknown as DatabaseClient
    );
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();

    const data = await listQueueSlots({
      session,
      subdomain: 'acme',
      pageId,
      dbClient: mock as unknown as DatabaseClient,
    });
    expect(data).toEqual(routeJson);
    expect(routeJson.slots).toHaveLength(2);
    expect(routeJson.slots[0].timezone).toBe('Asia/Karachi');
  });

  it('queue slots: both answer 404 for a missing page', async () => {
    const db = mockSqlDb([
      ['FROM workspaces', [{ id: 'ws_123', owner_id: userId }]],
      ['FROM destinations', []],
      ['FROM posting_slots', []],
    ]);
    const req = new NextRequest(
      `http://localhost:3000/api/tenant/acme/pages/${pageId}/slots`,
      { headers: { cookie } }
    );
    const routeRes = await handleListQueueSlots(req, 'acme', pageId, db);
    expect(routeRes.status).toBe(404);
    expect(await routeRes.json()).toEqual({ error: 'Page not found' });

    await expect(
      listQueueSlots({ session, subdomain: 'acme', pageId, dbClient: db })
    ).rejects.toMatchObject({ status: 404, message: 'Page not found' });
  });

  it('all six reads answer 401 without a session', async () => {
    const db = pagesListDb();
    const anonReq = (url: string) => new NextRequest(url);
    expect(
      (await handleListPages(anonReq('http://localhost:3000/api/tenant/acme/pages'), 'acme', db)).status
    ).toBe(401);
    expect(
      (
        await handleGetPage(
          anonReq(`http://localhost:3000/api/tenant/acme/pages/${pageId}`),
          'acme',
          pageId,
          db
        )
      ).status
    ).toBe(401);
    expect(
      (
        await handleListAccounts(
          anonReq('http://localhost:3000/api/tenant/acme/accounts'),
          'acme',
          db
        )
      ).status
    ).toBe(401);
    expect(
      (
        await handleListQueueItems(
          anonReq(
            `http://localhost:3000/api/tenant/acme/publishing/queue?pageId=${pageId}`
          ),
          'acme',
          db
        )
      ).status
    ).toBe(401);
    expect(
      (
        await handleListQueueSlots(
          anonReq(
            `http://localhost:3000/api/tenant/acme/pages/${pageId}/slots`
          ),
          'acme',
          pageId,
          db
        )
      ).status
    ).toBe(401);
    const byocRes = await getByoc(
      anonReq('http://localhost:3000/api/tenant/acme/settings/byoc'),
      { params: Promise.resolve({ subdomain: 'acme' }) }
    );
    expect(byocRes.status).toBe(401);

    await expect(
      listFacebookPages({ session: null, subdomain: 'acme', dbClient: db })
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      getFacebookPageDetail({ session: null, subdomain: 'acme', pageId, dbClient: db })
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      listFacebookAccounts({ session: null, subdomain: 'acme', dbClient: db })
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      listQueueItems({ session: null, subdomain: 'acme', pageId, dbClient: db })
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      listQueueSlots({ session: null, subdomain: 'acme', pageId, dbClient: db })
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      getByocSettings({ session: null, subdomain: 'acme' })
    ).rejects.toMatchObject({ status: 401 });
  });
});
