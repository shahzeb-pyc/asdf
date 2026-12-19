/**
 * Spec 286 slices 1–2 — parity: each data function returns exactly
 * what its API route returned, on the same fixture/seed. The routes
 * delegate to the data functions, so a drift between them fails
 * here. This is the test that must fail if a page ever goes back to
 * `serverApiFetch` for these queries (see the no-self-fetch test
 * alongside it).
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
import { handleListThreadsAccounts } from '../../src/app/api/tenant/[subdomain]/threads/accounts/route';
import { handleListQueueItems } from '../../src/app/api/tenant/[subdomain]/publishing/queue/route';
import { handleListQueueSlots } from '../../src/app/api/tenant/[subdomain]/pages/[pageId]/slots/route';
import { GET as getByoc } from '../../src/app/api/tenant/[subdomain]/settings/byoc/route';
import { GET as getPlatformCredentialsRoute } from '../../src/app/api/tenant/[subdomain]/settings/platform-credentials/[platform]/route';
import { GET as getWorkspaces } from '../../src/app/api/workspaces/route';
import { handleListFolders } from '../../src/app/api/tenant/[subdomain]/media/folders/route';
import { handleFolderPaths } from '../../src/app/api/tenant/[subdomain]/media/folders/paths/route';
import { handleListMedia } from '../../src/app/api/tenant/[subdomain]/media/route';
import {
  getFacebookPageDetail,
  listFacebookPages,
  listQueueSlots,
} from '../../src/lib/server/pages';
import { listQueueItems } from '../../src/lib/server/queue';
import {
  listAllFacebookAccounts,
  listFacebookAccounts,
  listThreadsAccounts,
} from '../../src/lib/server/accounts';
import { getByocSettings, getPlatformCredentials, listWorkspaces } from '../../src/lib/server/settings';
import { getMediaFolderPaths, listMediaFolderChildren } from '../../src/lib/server/media';
import { listMediaItems } from '../../src/lib/server/media';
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
    total_connected_pages_count: 1,
    total_connected_pages: [],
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

describe('spec 286 — route/data-function parity', () => {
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

  /**
   * Supabase double for the Threads accounts read: workspaces
   * (resolver lookup), social_accounts (head counts, ranged slices,
   * expiry-sync update), destinations (per-account handles).
   * Conditions are evaluated like PostgREST: every chained filter
   * must hold, and an `.or(...)` group holds when any of its
   * comma-separated conditions holds.
   */
  function threadsAccountsSupabase(opts: {
    workspaceId: string;
    threadsRows: Array<Record<string, unknown>>;
    facebookRows?: Array<Record<string, unknown>>;
    destinationRows?: Array<Record<string, unknown>>;
  }) {
    const evalCond = (row: Record<string, unknown>, cond: string): boolean => {
      const m = cond.match(/^([^.]+)\.(eq|lt|gt|lte|gte|is)\.(.+)$/);
      if (!m) return false;
      const [, field, op, raw] = m as [string, string, string, string];
      const value = row[field];
      if (op === 'is') return raw === 'null' ? value == null : value === raw;
      if (op === 'eq') return String(value) === raw;
      if (value == null) return false;
      const a = Date.parse(String(value));
      const b = Date.parse(raw);
      if (Number.isNaN(a) || Number.isNaN(b)) return false;
      if (op === 'lt') return a < b;
      if (op === 'gt') return a > b;
      if (op === 'lte') return a <= b;
      return a >= b;
    };

    const builder = (table: string) => {
      const predicates: Array<(row: Record<string, unknown>) => boolean> = [];
      let head = false;
      let range: [number, number] | null = null;
      let orderDesc = false;
      const chain: Record<string, unknown> = {
        select: (_columns: string, selOpts?: { head?: boolean; count?: string }) => {
          head = selOpts?.head === true;
          return chain;
        },
        eq: (column: string, value: unknown) => {
          predicates.push((row) => row[column] === value);
          return chain;
        },
        neq: (column: string, value: unknown) => {
          predicates.push((row) => row[column] !== value);
          return chain;
        },
        gt: (column: string, value: unknown) => {
          predicates.push((row) => evalCond(row, `${column}.gt.${String(value)}`));
          return chain;
        },
        lt: (column: string, value: unknown) => {
          predicates.push((row) => evalCond(row, `${column}.lt.${String(value)}`));
          return chain;
        },
        gte: (column: string, value: unknown) => {
          predicates.push((row) => evalCond(row, `${column}.gte.${String(value)}`));
          return chain;
        },
        lte: (column: string, value: unknown) => {
          predicates.push((row) => evalCond(row, `${column}.lte.${String(value)}`));
          return chain;
        },
        ilike: (column: string, pattern: string) => {
          const needle = pattern.replace(/%/g, '').toLowerCase();
          predicates.push((row) =>
            String(row[column] ?? '').toLowerCase().includes(needle)
          );
          return chain;
        },
        in: (column: string, values: unknown[]) => {
          predicates.push((row) => (values as unknown[]).includes(row[column]));
          return chain;
        },
        or: (orStr: string) => {
          const conds = orStr.split(',');
          predicates.push((row) => conds.some((c) => evalCond(row, c)));
          return chain;
        },
        order: (column: string, options?: { ascending?: boolean }) => {
          orderDesc = column === 'created_at' && options?.ascending === false;
          return chain;
        },
        range: (from: number, to: number) => {
          range = [from, to];
          return chain;
        },
        update: (_values: Record<string, unknown>) => chain,
        maybeSingle: async () => {
          if (table === 'workspaces') {
            const rows = [
              { id: opts.workspaceId, subdomain: 'acme', owner_id: userId },
            ].filter((row) => predicates.every((p) => p(row)));
            return { data: rows[0] ?? null, error: null };
          }
          return { data: null, error: null };
        },
      };
      (chain as { then: unknown }).then = (
        onFulfilled: (value: unknown) => unknown,
        onRejected?: (reason: unknown) => unknown
      ) => {
        let rows: Array<Record<string, unknown>> = [];
        if (table === 'social_accounts') {
          rows = [...opts.threadsRows, ...(opts.facebookRows ?? [])].filter((row) =>
            predicates.every((p) => p(row))
          );
        } else if (table === 'destinations') {
          rows = [...(opts.destinationRows ?? [])].filter((row) =>
            predicates.every((p) => p(row))
          );
        }
        if (orderDesc) {
          rows = [...rows].sort(
            (a, b) =>
              Date.parse(String(b.created_at)) - Date.parse(String(a.created_at))
          );
        }
        let result: unknown;
        if (head) {
          result = { data: [], count: rows.length, error: null };
        } else if (range) {
          result = { data: rows.slice(range[0], range[1] + 1), error: null };
        } else {
          result = { data: rows, error: null };
        }
        return Promise.resolve(result).then(onFulfilled, onRejected);
      };
      return chain;
    };
    return { from: (table: string) => builder(table) } as unknown as SupabaseClient;
  }

  const threadsWorkspaceId = '22222222-2222-4222-a222-222222222222';
  const cedarId = '44444444-4444-4444-a444-444444444444';
  const paulId = '55555555-5555-4555-a555-555555555555';
  const willowId = '66666666-6666-4666-a666-666666666666';

  function threadsSeed() {
    const base = (overrides: Record<string, unknown>) => ({
      workspace_id: threadsWorkspaceId,
      platform: 'threads',
      ...overrides,
    });
    return threadsAccountsSupabase({
      workspaceId: threadsWorkspaceId,
      threadsRows: [
        base({
          id: cedarId,
          external_account_id: 'threads_cedar',
          display_name: 'Connected Cedar',
          avatar_url: null,
          status: 'active',
          token_expires_at: null,
          created_at: '2026-12-01T00:00:00.000Z',
          updated_at: '2026-12-01T00:00:00.000Z',
        }),
        base({
          id: paulId,
          external_account_id: 'threads_paul',
          display_name: 'Past Token Paul',
          avatar_url: null,
          status: 'active',
          token_expires_at: '2026-11-01T00:00:00.000Z',
          created_at: '2026-12-02T00:00:00.000Z',
          updated_at: '2026-12-02T00:00:00.000Z',
        }),
        base({
          id: willowId,
          external_account_id: 'threads_willow',
          display_name: 'Expired Willow',
          avatar_url: null,
          status: 'expired',
          token_expires_at: null,
          created_at: '2026-12-03T00:00:00.000Z',
          updated_at: '2026-12-03T00:00:00.000Z',
        }),
        base({
          id: '77777777-7777-4777-a777-777777777777',
          external_account_id: 'threads_dan',
          display_name: 'Disconnected Dan',
          avatar_url: null,
          status: 'disconnected',
          token_expires_at: null,
          created_at: '2026-12-04T00:00:00.000Z',
          updated_at: '2026-12-04T00:00:00.000Z',
        }),
      ],
      facebookRows: [
        {
          workspace_id: threadsWorkspaceId,
          platform: 'facebook',
          id: '88888888-8888-4888-a888-888888888888',
          external_account_id: 'fb_felix',
          display_name: 'Facebook Felix',
          avatar_url: null,
          status: 'active',
          token_expires_at: null,
          created_at: '2026-12-05T00:00:00.000Z',
          updated_at: '2026-12-05T00:00:00.000Z',
        },
      ],
      destinationRows: [
        {
          account_id: cedarId,
          handle: 'cedar',
          status: 'active',
          workspace_id: threadsWorkspaceId,
          platform: 'threads',
        },
      ],
    });
  }

  it('threads accounts list: route and data function return identical JSON', async () => {
    const mock = threadsSeed();
    const req = new NextRequest(
      'http://localhost:3000/api/tenant/acme/threads/accounts',
      { headers: { cookie } }
    );
    const routeRes = await handleListThreadsAccounts(req, 'acme', mock as never);
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();

    const data = await listThreadsAccounts({
      session,
      subdomain: 'acme',
      dbClient: mock as unknown as SupabaseClient,
    });
    expect(data).toEqual(routeJson);
    // Expired first (newest expired first), then the rest newest first;
    // the disconnected row stays hidden (spec 249) and the Facebook
    // account never leaks into the Threads list.
    expect(routeJson.total).toBe(3);
    expect(routeJson.healthCounts).toEqual({ connected: 1, expired: 2, error: 0 });
    expect(routeJson.accounts.map((a: Record<string, unknown>) => a.displayName)).toEqual([
      'Expired Willow',
      'Past Token Paul',
      'Connected Cedar',
    ]);
    expect(routeJson.accounts[0].status).toBe('expired');
    expect(routeJson.accounts[1].status).toBe('expired');
    expect(
      routeJson.accounts.some(
        (a: Record<string, unknown>) => a.displayName === 'Facebook Felix'
      )
    ).toBe(false);
    expect(
      routeJson.accounts.some(
        (a: Record<string, unknown>) => a.displayName === 'Disconnected Dan'
      )
    ).toBe(false);
    // The handle, profile link, and destination count ride on the row.
    const cedar = routeJson.accounts.find(
      (a: Record<string, unknown>) => a.displayName === 'Connected Cedar'
    );
    expect(cedar.handle).toBe('cedar');
    expect(cedar.accountLink).toBe('https://threads.com/@cedar');
    expect(cedar.connectedDestinationsCount).toBe(1);
    expect(routeJson.accounts[0].handle).toBeNull();
  });

  it('threads accounts: status=expired returns only the expired bucket', async () => {
    const mock = threadsSeed();
    const req = new NextRequest(
      'http://localhost:3000/api/tenant/acme/threads/accounts?status=expired',
      { headers: { cookie } }
    );
    const routeRes = await handleListThreadsAccounts(req, 'acme', mock as never);
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();

    const data = await listThreadsAccounts({
      session,
      subdomain: 'acme',
      status: 'expired',
      dbClient: mock as unknown as SupabaseClient,
    });
    expect(data).toEqual(routeJson);
    expect(routeJson.total).toBe(2);
    expect(routeJson.healthCounts).toEqual({ connected: 0, expired: 2, error: 0 });
    expect(routeJson.accounts.map((a: Record<string, unknown>) => a.displayName)).toEqual([
      'Expired Willow',
      'Past Token Paul',
    ]);
  });

  it('threads accounts: search filters by display name', async () => {
    const mock = threadsSeed();
    const req = new NextRequest(
      'http://localhost:3000/api/tenant/acme/threads/accounts?search=willow',
      { headers: { cookie } }
    );
    const routeRes = await handleListThreadsAccounts(req, 'acme', mock as never);
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();

    const data = await listThreadsAccounts({
      session,
      subdomain: 'acme',
      search: 'willow',
      dbClient: mock as unknown as SupabaseClient,
    });
    expect(data).toEqual(routeJson);
    expect(routeJson.total).toBe(1);
    expect(routeJson.accounts[0].displayName).toBe('Expired Willow');
  });

  it('threads accounts list answers 401 without a session', async () => {
    const mock = threadsSeed();
    const req = new NextRequest('http://localhost:3000/api/tenant/acme/threads/accounts');
    const routeRes = await handleListThreadsAccounts(req, 'acme', mock as never);
    expect(routeRes.status).toBe(401);

    await expect(
      listThreadsAccounts({
        session: null,
        subdomain: 'acme',
        dbClient: mock as unknown as SupabaseClient,
      })
    ).rejects.toMatchObject({ status: 401 });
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

  function byocSupabaseNoWorkspace() {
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
      from: () => ({
        select: () => chain({ data: null, error: null }),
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

  it('platform credentials (no credentials): route and data function return identical JSON', async () => {
    const mock = byocSupabase(null);
    vi.spyOn(authClients, 'getSupabaseAdminClient').mockReturnValue(mock as never);
    const req = new NextRequest(
      'http://localhost:3000/api/tenant/acme/settings/platform-credentials/threads',
      { headers: { cookie } }
    );
    const routeRes = await getPlatformCredentialsRoute(req, {
      params: Promise.resolve({ subdomain: 'acme', platform: 'threads' }),
    });
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();

    const data = await getPlatformCredentials({
      session,
      subdomain: 'acme',
      platform: 'threads',
    });
    expect(data).toEqual(routeJson);
    expect(data).toEqual({
      workspaceId: '22222222-2222-4222-a222-222222222222',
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
  });

  it('platform credentials (stored instagram credentials): route and data function return identical JSON', async () => {
    const encrypted = await encryptToken('instagram-secret-999', TEST_ENCRYPTION_KEY);
    const mock = byocSupabase({
      id: 'cred_2',
      workspace_id: 'ws_123',
      platform: 'instagram',
      client_id: '123456789012345',
      encrypted_client_secret: encrypted,
      status: 'valid',
      last_tested_at: '2026-10-14T10:00:00Z',
      app_name: 'Acme IG App',
      config_id: 'cfg_123',
      created_at: '2026-10-14T09:00:00Z',
      updated_at: '2026-10-14T11:00:00Z',
    });
    vi.spyOn(authClients, 'getSupabaseAdminClient').mockReturnValue(mock as never);
    const req = new NextRequest(
      'http://localhost:3000/api/tenant/acme/settings/platform-credentials/instagram',
      { headers: { cookie } }
    );
    const routeRes = await getPlatformCredentialsRoute(req, {
      params: Promise.resolve({ subdomain: 'acme', platform: 'instagram' }),
    });
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();

    const data = await getPlatformCredentials({
      session,
      subdomain: 'acme',
      platform: 'instagram',
    });
    expect(data).toEqual(routeJson);
    expect(data.appId).toBe('123456789012345');
    expect(data.hasSecret).toBe(true);
    // The masked hint (bullets + last four) is all the GET carries.
    expect(data.secretHint).toBe('••••-999');
    expect(data.appName).toBe('Acme IG App');
    expect(data.configId).toBe('cfg_123');
    expect(data.status).toBe('valid');
    expect(data.lastTestedAt).toBe('2026-10-14T10:00:00Z');
    expect(data.connectedAt).toBe('2026-10-14T09:00:00Z');
    expect(JSON.stringify(data)).not.toContain('instagram-secret-999');
  });

  it('platform credentials answers 401 without a session', async () => {
    const routeRes = await getPlatformCredentialsRoute(
      new NextRequest(
        'http://localhost:3000/api/tenant/acme/settings/platform-credentials/threads'
      ),
      { params: Promise.resolve({ subdomain: 'acme', platform: 'threads' }) }
    );
    expect(routeRes.status).toBe(401);
    expect(await routeRes.json()).toEqual({ error: 'Unauthorized' });

    await expect(
      getPlatformCredentials({ session: null, subdomain: 'acme', platform: 'threads' })
    ).rejects.toMatchObject({ status: 401 });
  });

  it('platform credentials answers 401 for a suspended session', async () => {
    const suspendedToken = await signSessionToken(
      { ...sessionPayload, status: 'suspended' },
      TEST_SECRET
    );
    const suspendedCookie = `fbup_session=${suspendedToken}`;
    const suspendedSession = await verifySessionToken(suspendedToken, TEST_SECRET);
    const routeRes = await getPlatformCredentialsRoute(
      new NextRequest(
        'http://localhost:3000/api/tenant/acme/settings/platform-credentials/threads',
        { headers: { cookie: suspendedCookie } }
      ),
      { params: Promise.resolve({ subdomain: 'acme', platform: 'threads' }) }
    );
    expect(routeRes.status).toBe(401);
    expect(await routeRes.json()).toEqual({ error: 'Unauthorized' });

    await expect(
      getPlatformCredentials({
        session: suspendedSession,
        subdomain: 'acme',
        platform: 'threads',
      })
    ).rejects.toMatchObject({ status: 401 });
  });

  it('platform credentials answers 403 for a foreign tenant', async () => {
    const routeRes = await getPlatformCredentialsRoute(
      new NextRequest(
        'http://localhost:3000/api/tenant/other-brand/settings/platform-credentials/threads',
        { headers: { cookie } }
      ),
      { params: Promise.resolve({ subdomain: 'other-brand', platform: 'threads' }) }
    );
    expect(routeRes.status).toBe(403);
    expect(await routeRes.json()).toEqual({ error: 'Forbidden' });

    await expect(
      getPlatformCredentials({ session, subdomain: 'other-brand', platform: 'threads' })
    ).rejects.toMatchObject({ status: 403, message: 'Forbidden' });
  });

  it('platform credentials answers 400 for a non-BYOC platform', async () => {
    const routeRes = await getPlatformCredentialsRoute(
      new NextRequest(
        'http://localhost:3000/api/tenant/acme/settings/platform-credentials/facebook',
        { headers: { cookie } }
      ),
      { params: Promise.resolve({ subdomain: 'acme', platform: 'facebook' }) }
    );
    expect(routeRes.status).toBe(400);
    expect(await routeRes.json()).toEqual({
      error: 'App details can only be added for Instagram and Threads here.',
    });

    await expect(
      getPlatformCredentials({ session, subdomain: 'acme', platform: 'facebook' })
    ).rejects.toMatchObject({
      status: 400,
      message: 'App details can only be added for Instagram and Threads here.',
    });
  });

  it('platform credentials answers 503 when the database client is unavailable', async () => {
    vi.spyOn(authClients, 'getSupabaseAdminClient').mockReturnValue(null as never);
    const routeRes = await getPlatformCredentialsRoute(
      new NextRequest(
        'http://localhost:3000/api/tenant/acme/settings/platform-credentials/threads',
        { headers: { cookie } }
      ),
      { params: Promise.resolve({ subdomain: 'acme', platform: 'threads' }) }
    );
    expect(routeRes.status).toBe(503);
    expect(await routeRes.json()).toEqual({ error: 'Database service unavailable' });

    await expect(
      getPlatformCredentials({ session, subdomain: 'acme', platform: 'threads' })
    ).rejects.toMatchObject({ status: 503, message: 'Database service unavailable' });
  });

  it('platform credentials answers 404 when the workspace is missing', async () => {
    const mock = byocSupabaseNoWorkspace();
    vi.spyOn(authClients, 'getSupabaseAdminClient').mockReturnValue(mock as never);
    const routeRes = await getPlatformCredentialsRoute(
      new NextRequest(
        'http://localhost:3000/api/tenant/acme/settings/platform-credentials/threads',
        { headers: { cookie } }
      ),
      { params: Promise.resolve({ subdomain: 'acme', platform: 'threads' }) }
    );
    expect(routeRes.status).toBe(404);
    expect(await routeRes.json()).toEqual({ error: 'Workspace not found' });

    await expect(
      getPlatformCredentials({ session, subdomain: 'acme', platform: 'threads' })
    ).rejects.toMatchObject({ status: 404, message: 'Workspace not found' });
  });

  it('platform credentials keeps a null hint when the stored secret cannot be decrypted', async () => {
    const mock = byocSupabase({
      id: 'cred_3',
      workspace_id: 'ws_123',
      platform: 'instagram',
      client_id: '123456789012345',
      encrypted_client_secret: 'not-a-valid-ciphertext',
      status: 'valid',
      last_tested_at: '2026-10-14T10:00:00Z',
      app_name: 'Acme IG App',
      config_id: 'cfg_123',
      created_at: null,
      updated_at: '2026-10-14T11:00:00Z',
    });
    vi.spyOn(authClients, 'getSupabaseAdminClient').mockReturnValue(mock as never);
    const routeRes = await getPlatformCredentialsRoute(
      new NextRequest(
        'http://localhost:3000/api/tenant/acme/settings/platform-credentials/instagram',
        { headers: { cookie } }
      ),
      { params: Promise.resolve({ subdomain: 'acme', platform: 'instagram' }) }
    );
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();

    const data = await getPlatformCredentials({
      session,
      subdomain: 'acme',
      platform: 'instagram',
    });
    expect(data).toEqual(routeJson);
    expect(data.secretHint).toBeNull();
    expect(data.hasSecret).toBe(true);
    // The stored row had no created_at, so the updated_at is the connect time.
    expect(data.connectedAt).toBe('2026-10-14T11:00:00Z');
  });

  it('platform credentials answers 500 when the stored row cannot satisfy the response shape', async () => {
    // A stored status outside the enum fails the response parse — the
    // data function fails loud instead of serving a shape the page
    // cannot validate. The route delegates to the same function, so it
    // answers the same 500.
    const mock = byocSupabase({
      id: 'cred_4',
      workspace_id: 'ws_123',
      platform: 'instagram',
      client_id: '123456789012345',
      encrypted_client_secret: null,
      status: 'bogus',
      last_tested_at: null,
      app_name: null,
      config_id: null,
      created_at: '2026-10-14T09:00:00Z',
      updated_at: '2026-10-14T11:00:00Z',
    });
    vi.spyOn(authClients, 'getSupabaseAdminClient').mockReturnValue(mock as never);
    const routeRes = await getPlatformCredentialsRoute(
      new NextRequest(
        'http://localhost:3000/api/tenant/acme/settings/platform-credentials/instagram',
        { headers: { cookie } }
      ),
      { params: Promise.resolve({ subdomain: 'acme', platform: 'instagram' }) }
    );
    expect(routeRes.status).toBe(500);
    expect(await routeRes.json()).toEqual({ error: 'Failed to retrieve app details' });

    await expect(
      getPlatformCredentials({ session, subdomain: 'acme', platform: 'instagram' })
    ).rejects.toMatchObject({ status: 500, message: 'Failed to retrieve app details' });
  });

  /** Supabase double for the workspaces list read: eq + order + await. */
  function workspacesSupabase(
    rows: Array<Record<string, unknown>>,
    error: { message: string } | null = null
  ) {
    const makeChain = () => {
      const chain: {
        select: () => unknown;
        eq: () => unknown;
        order: () => Promise<{ data: unknown; error: unknown }>;
      } = {
        select: () => chain,
        eq: () => chain,
        order: () => Promise.resolve({ data: rows, error }),
      };
      return chain;
    };
    return {
      from: () => makeChain(),
    } as unknown as SupabaseClient;
  }

  const workspaceRow = (overrides: Record<string, unknown>) => ({
    id: '44444444-4444-4444-a444-444444444444',
    owner_id: userId,
    name: 'Acme',
    subdomain: 'acme',
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  });

  it('workspaces list: route and data function return identical JSON', async () => {
    const mock = workspacesSupabase([
      workspaceRow({}),
      workspaceRow({
        id: '55555555-5555-4555-a555-555555555555',
        name: 'Beta',
        subdomain: 'beta',
        created_at: undefined,
        updated_at: undefined,
      }),
    ]);
    vi.spyOn(authClients, 'getSupabaseAdminClient').mockReturnValue(mock as never);
    const routeRes = await getWorkspaces(
      new NextRequest('http://localhost:3000/api/workspaces', { headers: { cookie } })
    );
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();

    const data = await listWorkspaces({ session });
    expect(data).toEqual(routeJson);
    expect(data).toEqual({
      workspaces: [
        {
          id: '44444444-4444-4444-a444-444444444444',
          ownerId: userId,
          name: 'Acme',
          subdomain: 'acme',
          createdAt: '2026-10-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
        {
          id: '55555555-5555-4555-a555-555555555555',
          ownerId: userId,
          name: 'Beta',
          subdomain: 'beta',
          createdAt: undefined,
          updatedAt: undefined,
        },
      ],
    });
  });

  it('workspaces list answers 401 without a session', async () => {
    const routeRes = await getWorkspaces(
      new NextRequest('http://localhost:3000/api/workspaces')
    );
    expect(routeRes.status).toBe(401);
    expect(await routeRes.json()).toEqual({ error: 'Unauthorized' });

    await expect(listWorkspaces({ session: null })).rejects.toMatchObject({
      status: 401,
    });
  });

  it('workspaces list answers 401 for a suspended session', async () => {
    // The route delegates to the data function (part 2), so the live
    // session check the function applies now answers 401 on the route
    // too — a suspended token gets the standard dead-session
    // treatment instead of the list.
    const suspendedToken = await signSessionToken(
      { ...sessionPayload, status: 'suspended' },
      TEST_SECRET
    );
    const suspendedCookie = `fbup_session=${suspendedToken}`;
    const suspendedSession = await verifySessionToken(suspendedToken, TEST_SECRET);
    const routeRes = await getWorkspaces(
      new NextRequest('http://localhost:3000/api/workspaces', {
        headers: { cookie: suspendedCookie },
      })
    );
    expect(routeRes.status).toBe(401);
    expect(await routeRes.json()).toEqual({ error: 'Unauthorized' });

    await expect(
      listWorkspaces({ session: suspendedSession })
    ).rejects.toMatchObject({ status: 401 });
  });

  it('workspaces list answers 503 when the database client is unavailable', async () => {
    vi.spyOn(authClients, 'getSupabaseAdminClient').mockReturnValue(null as never);
    const routeRes = await getWorkspaces(
      new NextRequest('http://localhost:3000/api/workspaces', { headers: { cookie } })
    );
    expect(routeRes.status).toBe(503);
    expect(await routeRes.json()).toEqual({ error: 'Database service unavailable' });

    await expect(listWorkspaces({ session })).rejects.toMatchObject({
      status: 503,
      message: 'Database service unavailable',
    });
  });

  it('workspaces list answers 500 when the query fails', async () => {
    const mock = workspacesSupabase([], { message: 'boom' });
    vi.spyOn(authClients, 'getSupabaseAdminClient').mockReturnValue(mock as never);
    const routeRes = await getWorkspaces(
      new NextRequest('http://localhost:3000/api/workspaces', { headers: { cookie } })
    );
    expect(routeRes.status).toBe(500);
    expect(await routeRes.json()).toEqual({ error: 'boom' });

    await expect(listWorkspaces({ session })).rejects.toMatchObject({
      status: 500,
      message: 'boom',
    });
  });

  const folderId = '22222222-2222-4222-a222-222222222222';
  const childFolderId = '33333333-3333-4333-a333-333333333333';

  /** SQL-path folder row: the grouped query's counts ride along. */
  function folderRow(overrides: Record<string, unknown>) {
    return {
      id: folderId,
      user_id: userId,
      parent_id: null,
      name: 'Spring Campaigns',
      item_count: 8,
      subfolder_count: 2,
      created_at: '2026-10-07T10:00:00.000Z',
      updated_at: '2026-10-07T10:00:00.000Z',
      ...overrides,
    };
  }

  /** Supabase-path folder row: the raw table shape, counts tallied in JS. */
  function folderTableRow(overrides: Record<string, unknown>) {
    return {
      id: folderId,
      user_id: userId,
      parent_id: null,
      name: 'Spring Campaigns',
      created_at: '2026-10-07T10:00:00.000Z',
      updated_at: '2026-10-07T10:00:00.000Z',
      ...overrides,
    };
  }

  /** Thenable PostgREST-shaped chain resolving to a canned result. */
  function supabaseChain(result: {
    data: unknown;
    error: unknown;
    count?: number | null;
  }) {
    const chain: Record<string, unknown> = {};
    const self = () => chain;
    chain.select = self;
    chain.eq = self;
    chain.is = self;
    chain.order = self;
    chain.range = () => Promise.resolve(result);
    chain.then = (onFulfilled: (value: unknown) => void) =>
      onFulfilled(result);
    return chain;
  }

  function foldersSupabase(
    folders: Array<Record<string, unknown>>,
    itemFolderIds: Array<string | null>,
    error?: { message: string } | null
  ) {
    return {
      rpc: async (fn: string, args: Record<string, unknown>) => {
        if (error) return { data: null, error };
        if (fn === 'media_folder_children') {
          const parentId = args.p_parent_id as string | null;
          return {
            data: folders
              .filter((folder) => (folder.parent_id ?? null) === parentId)
              .map((folder) => ({
                ...folder,
                item_count: itemFolderIds.filter((id) => id === folder.id).length,
                subfolder_count: folders.filter(
                  (candidate) => candidate.parent_id === folder.id
                ).length,
              })),
            error: null,
          };
        }
        if (fn === 'media_folder_paths') {
          const rows: Array<Record<string, unknown>> = [];
          for (const folderId of args.p_folder_ids as string[]) {
            let cursor = folders.find((folder) => folder.id === folderId);
            let depth = 0;
            while (cursor) {
              rows.push({
                folder_id: folderId,
                depth,
                id: cursor.id,
                parent_id: cursor.parent_id ?? null,
                name: cursor.name,
              });
              depth += 1;
              cursor = cursor.parent_id
                ? folders.find((folder) => folder.id === cursor!.parent_id)
                : undefined;
            }
          }
          return { data: rows, error: null };
        }
        return { data: null, error: { message: `unexpected rpc ${fn}` } };
      },
      from: (table: string) => {
        if (table === 'media_items') {
          return supabaseChain({
            data: null,
            count: itemFolderIds.filter((id) => id === null).length,
            error: error ?? null,
          });
        }
        return supabaseChain({ data: [], error: error ?? null });
      },
    } as unknown as SupabaseClient;
  }

  function foldersListDb() {
    const rows = [
      folderRow({}),
      folderRow({
        id: childFolderId,
        parent_id: folderId,
        name: 'Week 1 Reels',
        item_count: 4,
        subfolder_count: 0,
        created_at: '2026-10-08T10:00:00.000Z',
        updated_at: '2026-10-08T10:00:00.000Z',
      }),
    ];
    return {
      query: vi.fn((sql: string, params: unknown[] = []) => {
        if (sql.includes('WITH children AS')) {
          const parentId = params[1] as string | null;
          return Promise.resolve(
            rows.filter((row) => row.parent_id === parentId)
          );
        }
        if (sql.includes('WITH RECURSIVE chain AS')) {
          return Promise.resolve([
            {
              folder_id: childFolderId,
              depth: 0,
              id: childFolderId,
              parent_id: folderId,
              name: 'Week 1 Reels',
            },
            {
              folder_id: childFolderId,
              depth: 1,
              id: folderId,
              parent_id: null,
              name: 'Spring Campaigns',
            },
          ]);
        }
        if (sql.includes('folder_id IS NULL')) {
          return Promise.resolve([{ unorganized_count: 3 }]);
        }
        return Promise.resolve([]);
      }),
    } as unknown as DatabaseClient;
  }

  it('media folder children (SQL path): route and data function return identical JSON per level', async () => {
    const db = foldersListDb();
    const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/folders', {
      headers: { cookie },
    });
    const routeRes = await handleListFolders(req, 'acme', db);
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();

    const data = await listMediaFolderChildren({ session, subdomain: 'acme', parentId: null, dbClient: db });
    expect(data).toEqual(routeJson);
    expect(data).toEqual({
      folders: [
        {
          id: folderId,
          userId,
          parentId: null,
          name: 'Spring Campaigns',
          itemCount: 8,
          subfolderCount: 2,
          createdAt: '2026-10-07T10:00:00.000Z',
          updatedAt: '2026-10-07T10:00:00.000Z',
        },
      ],
      parentId: null,
      unorganizedCount: 3,
    });

    const nestedReq = new NextRequest(
      `http://localhost:3000/api/tenant/acme/media/folders?parentId=${folderId}`,
      { headers: { cookie } }
    );
    const nestedRouteRes = await handleListFolders(nestedReq, 'acme', db);
    expect(nestedRouteRes.status).toBe(200);
    const nested = await listMediaFolderChildren({
      session,
      subdomain: 'acme',
      parentId: folderId,
      dbClient: db,
    });
    expect(nested).toEqual(await nestedRouteRes.json());
    expect(nested.parentId).toBe(folderId);
    expect(nested.folders.map((folder) => folder.id)).toEqual([childFolderId]);
    expect(nested.folders[0]?.itemCount).toBe(4);
  });

  it('media folder paths: route and data function return identical JSON', async () => {
    const db = foldersListDb();
    const req = new NextRequest(
      'http://localhost:3000/api/tenant/acme/media/folders/paths',
      {
        method: 'POST',
        headers: { cookie },
        body: JSON.stringify({ folderIds: [childFolderId] }),
      }
    );
    const routeRes = await handleFolderPaths(req, 'acme', db);
    expect(routeRes.status).toBe(200);
    const data = await getMediaFolderPaths({
      session,
      subdomain: 'acme',
      folderIds: [childFolderId],
      dbClient: db,
    });
    expect(data).toEqual(await routeRes.json());
    expect(data.paths[0]?.path.map((entry) => entry.name)).toEqual([
      'Spring Campaigns',
      'Week 1 Reels',
    ]);
  });

  it('media folder children (Supabase path): route and data function return identical JSON per level', async () => {
    const mock = foldersSupabase(
      [
        folderTableRow({}),
        folderTableRow({
          id: childFolderId,
          parent_id: folderId,
          name: 'Week 1 Reels',
          created_at: '2026-10-08T10:00:00.000Z',
          updated_at: '2026-10-08T10:00:00.000Z',
        }),
      ],
      // Two items in Spring, one in Week 1, one unorganized.
      [folderId, folderId, childFolderId, null]
    );
    const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/folders', {
      headers: { cookie },
    });
    const routeRes = await handleListFolders(req, 'acme', mock);
    expect(routeRes.status).toBe(200);
    const routeJson = await routeRes.json();

    const data = await listMediaFolderChildren({ session, subdomain: 'acme', parentId: null, dbClient: mock });
    expect(data).toEqual(routeJson);
    expect(data).toEqual({
      folders: [
        {
          id: folderId,
          userId,
          parentId: null,
          name: 'Spring Campaigns',
          itemCount: 2,
          subfolderCount: 1,
          createdAt: '2026-10-07T10:00:00.000Z',
          updatedAt: '2026-10-07T10:00:00.000Z',
        },
      ],
      parentId: null,
      unorganizedCount: 1,
    });

    const nestedReq = new NextRequest(
      `http://localhost:3000/api/tenant/acme/media/folders?parentId=${folderId}`,
      { headers: { cookie } }
    );
    const nestedRouteRes = await handleListFolders(nestedReq, 'acme', mock);
    expect(nestedRouteRes.status).toBe(200);
    const nested = await listMediaFolderChildren({
      session,
      subdomain: 'acme',
      parentId: folderId,
      dbClient: mock,
    });
    expect(nested).toEqual(await nestedRouteRes.json());
    expect(nested.folders).toHaveLength(1);
    expect(nested.folders[0]).toMatchObject({
      id: childFolderId,
      itemCount: 1,
      subfolderCount: 0,
    });
  });

  it('media folder children answers 401 without a session', async () => {
    const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/folders');
    const routeRes = await handleListFolders(req, 'acme');
    expect(routeRes.status).toBe(401);
    expect(await routeRes.json()).toEqual({ error: 'Unauthorized' });

    await expect(
      listMediaFolderChildren({ session: null, subdomain: 'acme', parentId: null })
    ).rejects.toMatchObject({ status: 401 });
  });

  it('media folder children answers 401 for a suspended session', async () => {
    const suspendedToken = await signSessionToken(
      { ...sessionPayload, status: 'suspended' },
      TEST_SECRET
    );
    const suspendedCookie = `fbup_session=${suspendedToken}`;
    const suspendedSession = await verifySessionToken(suspendedToken, TEST_SECRET);
    const routeRes = await handleListFolders(
      new NextRequest('http://localhost:3000/api/tenant/acme/media/folders', {
        headers: { cookie: suspendedCookie },
      }),
      'acme'
    );
    expect(routeRes.status).toBe(401);
    expect(await routeRes.json()).toEqual({ error: 'Unauthorized' });

    await expect(
      listMediaFolderChildren({
        session: suspendedSession,
        subdomain: 'acme',
        parentId: null,
      })
    ).rejects.toMatchObject({ status: 401 });
  });

  it('media folder children answers 500 when the database client is unavailable', async () => {
    vi.spyOn(authClients, 'getSupabaseAdminClient').mockReturnValue(null as never);
    const routeRes = await handleListFolders(
      new NextRequest('http://localhost:3000/api/tenant/acme/media/folders', {
        headers: { cookie },
      }),
      'acme'
    );
    expect(routeRes.status).toBe(500);
    expect(await routeRes.json()).toEqual({ error: 'Database service unavailable' });

    await expect(
      listMediaFolderChildren({ session, subdomain: 'acme', parentId: null })
    ).rejects.toMatchObject({
      status: 500,
      message: 'Database service unavailable',
    });
  });

  it('media folder children answers 500 when the query fails', async () => {
    const mock = foldersSupabase([], [], { message: 'boom' });
    const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/folders', {
      headers: { cookie },
    });
    const routeRes = await handleListFolders(req, 'acme', mock);
    expect(routeRes.status).toBe(500);
    // Part 2: the route delegates to the data function, so the
    // Supabase failure now answers through the ApiError ladder —
    // `{ error: 'Failed to list folders' }` — instead of the old
    // inline `{ error: 'INTERNAL_ERROR', message }` body (same
    // status 500, same message; no caller branches on that code).
    expect(await routeRes.json()).toEqual({
      error: 'Failed to list folders',
    });

    await expect(
      listMediaFolderChildren({ session, subdomain: 'acme', parentId: null, dbClient: mock })
    ).rejects.toMatchObject({
      status: 500,
      message: 'Failed to list folders',
    });
  });

  const mediaItemId = '44444444-4444-4444-a444-444444444444';
const mediaItemId2 = '44444444-4444-4444-a444-444444444443';
const mediaItemRow = (overrides: Record<string, unknown>) => ({
  id: mediaItemId,
  user_id: userId,
  folder_id: folderId,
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
  ...overrides,
});

const mediaListBody = (first: Record<string, unknown>, second: Record<string, unknown>) => ({
  items: [
    {
      id: first.id,
      userId: first.user_id,
      folderId: first.folder_id,
      name: first.name,
      fileSize: first.file_size,
      mimeType: first.mime_type,
      mediaType: first.media_type,
      storageKey: first.storage_key,
      url: first.url,
      thumbnailKey: first.thumbnail_key,
      thumbnailUrl: first.thumbnail_url,
      durationSeconds: first.duration_seconds,
      aspectRatio: first.aspect_ratio,
      captionText: first.caption_text,
      width: first.width,
      height: first.height,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    },
    {
      id: second.id,
      userId: second.user_id,
      folderId: second.folder_id,
      name: second.name,
      fileSize: second.file_size,
      mimeType: second.mime_type,
      mediaType: second.media_type,
      storageKey: second.storage_key,
      url: second.url,
      thumbnailKey: second.thumbnail_key,
      thumbnailUrl: second.thumbnail_url,
      durationSeconds: second.duration_seconds,
      aspectRatio: second.aspect_ratio,
      captionText: second.caption_text,
      width: second.width,
      height: second.height,
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-01T09:00:00.000Z',
    },
  ],
  total: 2,
  limit: 2,
  offset: 0,
  nextCursor: `2026-12-01T09:00:00.000Z|${mediaItemId2}`,
});

const mediaListQuery = (
  db: unknown,
  overrides: Record<string, unknown> = {}
) => ({
  session,
  subdomain: 'acme',
  sortBy: 'created_at' as const,
  sortOrder: 'desc' as const,
  limit: 2,
  offset: 0,
  dbClient: db as never,
  ...overrides,
});

/** Two-row media fixture shared by the filter tests below. */
const mediaListFixtureRows = () => {
  const first = mediaItemRow({});
  const second = mediaItemRow({
    id: mediaItemId2,
    name: 'morning-photo.jpg',
    file_size: 98765,
    mime_type: 'image/jpeg',
    media_type: 'image',
    url: 'https://example.com/media/morning-photo.jpg',
    thumbnail_url: 'https://example.com/media/morning-photo-thumb.jpg',
    duration_seconds: null,
    aspect_ratio: '4:5',
    caption_text: null,
    width: 1080,
    height: 1350,
    created_at: '2026-12-01T09:00:00.000Z',
    updated_at: '2026-12-01T09:00:00.000Z',
  });
  return { first, second };
};

function mediaListSupabase(
  rows: Array<Record<string, unknown>>,
  count: number | null,
  error?: { message: string } | null
) {
  return {
    from: (_table: string) =>
      supabaseChain({ data: rows, count, error: error ?? null }),
  } as unknown as SupabaseClient;
}

/** Supabase double that records every PostgREST call (method + args)
 * so filter tests can assert the exact query the function builds —
 * the plain `supabaseChain` double has no `is`/`not`/`neq`/`or`/`lt`/
 * `limit` methods, so it cannot run the filtered branches at all. */
function mediaListSupabaseRecording(
  rows: Array<Record<string, unknown>>,
  count: number | null,
  error?: { message: string } | null
) {
  const calls: Array<[string, ...unknown[]]> = [];
  const result = { data: rows, count, error: error ?? null };
  const makeChain = () => {
    const chain: Record<string, unknown> = {};
    const record =
      (method: string) =>
      (...args: unknown[]) => {
        calls.push([method, ...args]);
        return chain;
      };
    chain.select = record('select');
    chain.eq = record('eq');
    chain.is = record('is');
    chain.not = record('not');
    chain.neq = record('neq');
    chain.or = record('or');
    chain.lt = record('lt');
    chain.order = record('order');
    chain.limit = record('limit');
    chain.range = (...args: unknown[]) => {
      calls.push(['range', ...args]);
      return Promise.resolve(result);
    };
    chain.then = (onFulfilled: (value: unknown) => void) => onFulfilled(result);
    return chain;
  };
  return {
    client: {
      from: (_table: string) => makeChain(),
    } as unknown as SupabaseClient,
    calls,
  };
}

/** SQL-path media list parity: route + function return identical JSON,
 * and the filter under test reached the SQL the double received. */
async function expectMediaListSqlParity(
  queryString: string,
  queryOverrides: Record<string, unknown>,
  sqlNeedle: string,
  paramNeedle?: unknown
) {
  const { first, second } = mediaListFixtureRows();
  const db = mockSqlDb([
    ['COUNT(*)', [{ total: 2 }]],
    ['SELECT * FROM media_items', [first, second]],
  ]);
  const res = await handleListMedia(
    new NextRequest(`http://localhost:3000/api/tenant/acme/media${queryString}`, {
      headers: { cookie },
    }),
    'acme',
    db as never
  );
  expect(res.status).toBe(200);
  const expected = mediaListBody(first, second);
  expect(await res.json()).toEqual(expected);
  expect(await listMediaItems(mediaListQuery(db, queryOverrides))).toEqual(expected);
  const calls = (
    db.query as unknown as { mock: { calls: Array<[string, unknown[]]> } }
  ).mock.calls;
  expect(calls.some(([sql]) => sql.includes(sqlNeedle))).toBe(true);
  if (paramNeedle !== undefined) {
    const countCall = calls.find(([sql]) => sql.includes('COUNT(*)'));
    expect(countCall?.[1]).toContain(paramNeedle);
  }
  return calls;
}

/** Supabase-path media list parity: route + function return identical
 * JSON, and both issued exactly the expected PostgREST calls. */
async function expectMediaListSupabaseParity(
  queryString: string,
  queryOverrides: Record<string, unknown>,
  expectedCalls: Array<[string, ...unknown[]]>
) {
  const { first, second } = mediaListFixtureRows();
  const routeMock = mediaListSupabaseRecording([first, second], 2);
  const res = await handleListMedia(
    new NextRequest(`http://localhost:3000/api/tenant/acme/media${queryString}`, {
      headers: { cookie },
    }),
    'acme',
    routeMock.client
  );
  expect(res.status).toBe(200);
  const expected = mediaListBody(first, second);
  expect(await res.json()).toEqual(expected);
  const fnMock = mediaListSupabaseRecording([first, second], 2);
  expect(await listMediaItems(mediaListQuery(fnMock.client, queryOverrides))).toEqual(
    expected
  );
  expect(routeMock.calls).toEqual(expectedCalls);
  expect(fnMock.calls).toEqual(expectedCalls);
}

it('media list (SQL path): route and data function return identical JSON', async () => {
  const first = mediaItemRow({});
  const second = mediaItemRow({
    id: mediaItemId2,
    name: 'morning-photo.jpg',
    file_size: 98765,
    mime_type: 'image/jpeg',
    media_type: 'image',
    url: 'https://example.com/media/morning-photo.jpg',
    thumbnail_url: 'https://example.com/media/morning-photo-thumb.jpg',
    duration_seconds: null,
    aspect_ratio: '4:5',
    caption_text: null,
    width: 1080,
    height: 1350,
    created_at: '2026-12-01T09:00:00.000Z',
    updated_at: '2026-12-01T09:00:00.000Z',
  });
  const db = mockSqlDb([
    ['COUNT(*)', [{ total: 2 }]],
    ['SELECT * FROM media_items', [first, second]],
  ]);
  const res = await handleListMedia(
    new NextRequest('http://localhost:3000/api/tenant/acme/media?limit=2', {
      headers: { cookie: cookie },
    }),
    'acme',
    db as never
  );
  expect(res.status).toBe(200);
  const expected = mediaListBody(first, second);
  expect(await res.json()).toEqual(expected);
  expect(await listMediaItems(mediaListQuery(db))).toEqual(expected);
});

it('media list (Supabase path): route and data function return identical JSON', async () => {
  const first = mediaItemRow({});
  const second = mediaItemRow({
    id: mediaItemId2,
    name: 'morning-photo.jpg',
    file_size: 98765,
    mime_type: 'image/jpeg',
    media_type: 'image',
    url: 'https://example.com/media/morning-photo.jpg',
    thumbnail_url: 'https://example.com/media/morning-photo-thumb.jpg',
    duration_seconds: null,
    aspect_ratio: '4:5',
    caption_text: null,
    width: 1080,
    height: 1350,
    created_at: '2026-12-01T09:00:00.000Z',
    updated_at: '2026-12-01T09:00:00.000Z',
  });
  const db = mediaListSupabase([first, second], 2);
  const res = await handleListMedia(
    new NextRequest('http://localhost:3000/api/tenant/acme/media?limit=2', {
      headers: { cookie: cookie },
    }),
    'acme',
    db
  );
  expect(res.status).toBe(200);
  const expected = mediaListBody(first, second);
  expect(await res.json()).toEqual(expected);
  expect(await listMediaItems(mediaListQuery(db))).toEqual(expected);
});

it('media list answers 401 without a session', async () => {
  const res = await handleListMedia(
    new NextRequest('http://localhost:3000/api/tenant/acme/media'),
    'acme'
  );
  expect(res.status).toBe(401);
  await expect(
    listMediaItems({
      session: null,
      subdomain: 'acme',
      sortBy: 'created_at',
      sortOrder: 'desc',
      limit: 50,
      offset: 0,
    })
  ).rejects.toMatchObject({ status: 401 });
});

it('media list answers 401 for a suspended session', async () => {
  const suspendedToken = await signSessionToken(
    { ...sessionPayload, status: 'suspended' },
    TEST_SECRET
  );
  const suspendedCookie = `fbup_session=${suspendedToken}`;
  const suspendedSession = await verifySessionToken(suspendedToken, TEST_SECRET);
  const res = await handleListMedia(
    new NextRequest('http://localhost:3000/api/tenant/acme/media', {
      headers: { cookie: suspendedCookie },
    }),
    'acme'
  );
  expect(res.status).toBe(401);
  await expect(
    listMediaItems({
      session: suspendedSession,
      subdomain: 'acme',
      sortBy: 'created_at',
      sortOrder: 'desc',
      limit: 50,
      offset: 0,
    })
  ).rejects.toMatchObject({ status: 401 });
});

it('media list answers 500 when the database client is unavailable', async () => {
  vi.spyOn(authClients, 'getSupabaseAdminClient').mockReturnValue(null as never);
  const res = await handleListMedia(
    new NextRequest('http://localhost:3000/api/tenant/acme/media', {
      headers: { cookie: cookie },
    }),
    'acme'
  );
  expect(res.status).toBe(500);
  expect(await res.json()).toEqual({ error: 'Database service unavailable' });
  vi.spyOn(authClients, 'getSupabaseAdminClient').mockReturnValue(null as never);
  await expect(
    listMediaItems({
      session,
      subdomain: 'acme',
      sortBy: 'created_at',
      sortOrder: 'desc',
      limit: 50,
      offset: 0,
    })
  ).rejects.toMatchObject({ status: 500, message: 'Database service unavailable' });
});

it('media list answers 500 when the query fails', async () => {
  const db = mediaListSupabase([], null, { message: 'boom' });
  const res = await handleListMedia(
    new NextRequest('http://localhost:3000/api/tenant/acme/media', {
      headers: { cookie: cookie },
    }),
    'acme',
    db
  );
  expect(res.status).toBe(500);
  expect(await res.json()).toEqual({ error: 'boom' });
  await expect(listMediaItems(mediaListQuery(db))).rejects.toMatchObject({
    status: 500,
    message: 'boom',
  });
});

it('media list: route rejects an invalid limit with 400 (query validation stays in the route)', async () => {
  const res = await handleListMedia(
    new NextRequest('http://localhost:3000/api/tenant/acme/media?limit=0', {
      headers: { cookie: cookie },
    }),
    'acme'
  );
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual(
    expect.objectContaining({ error: 'INVALID_QUERY' })
  );
});

// Spec 286 slice 4 Part 3 — listMediaItems filter coverage. The seven
// tests above exercise only the default query, so every filter branch
// below proves the filter reached the store on both paths (SQL text /
// PostgREST calls) and that route and data function still agree.

it('media list (SQL path): folderId=unorganized filters to unfiled items', async () => {
  await expectMediaListSqlParity(
    '?limit=2&folderId=unorganized',
    { folderId: 'unorganized' },
    'folder_id IS NULL'
  );
});

it('media list (SQL path): folderId filters to one folder', async () => {
  await expectMediaListSqlParity(
    `?limit=2&folderId=${folderId}`,
    { folderId },
    'folder_id = $2',
    folderId
  );
});

it('media list (SQL path): mediaType filters by type', async () => {
  await expectMediaListSqlParity(
    '?limit=2&mediaType=image',
    { mediaType: 'image' },
    'media_type = $2',
    'image'
  );
});

it('media list (SQL path): aspectRatio filters by ratio', async () => {
  await expectMediaListSqlParity(
    '?limit=2&aspectRatio=16%3A9',
    { aspectRatio: '16:9' },
    'aspect_ratio = $2',
    '16:9'
  );
});

it('media list (SQL path): captionStatus=has_caption filters to captioned items', async () => {
  await expectMediaListSqlParity(
    '?limit=2&captionStatus=has_caption',
    { captionStatus: 'has_caption' },
    "caption_text IS NOT NULL AND BTRIM(caption_text) <> ''"
  );
});

it('media list (SQL path): captionStatus=empty_caption filters to uncaptioned items', async () => {
  await expectMediaListSqlParity(
    '?limit=2&captionStatus=empty_caption',
    { captionStatus: 'empty_caption' },
    "(caption_text IS NULL OR BTRIM(caption_text) = '')"
  );
});

it('media list (SQL path): search matches name or caption', async () => {
  await expectMediaListSqlParity(
    `?limit=2&search=${encodeURIComponent('sun%_set')}`,
    { search: 'sun%_set' },
    '(name ILIKE $2 OR caption_text ILIKE $2)',
    '%sun%_set%'
  );
});

it('media list (SQL path): postFormat=image keeps images only', async () => {
  await expectMediaListSqlParity(
    '?limit=2&postFormat=image',
    { postFormat: 'image' },
    "media_type = 'image'"
  );
});

it('media list (SQL path): postFormat=reel keeps short videos only', async () => {
  await expectMediaListSqlParity(
    '?limit=2&postFormat=reel',
    { postFormat: 'reel' },
    "media_type = 'video' AND (duration_seconds IS NULL OR duration_seconds <= 90)"
  );
});

it('media list (SQL path): postFormat=video keeps videos with no duration cap', async () => {
  const calls = await expectMediaListSqlParity(
    '?limit=2&postFormat=video',
    { postFormat: 'video' },
    "media_type = 'video'"
  );
  expect(calls.some(([sql]) => sql.includes('duration_seconds'))).toBe(false);
});

it('media list (SQL path): postFormat=story keeps small images and short videos', async () => {
  await expectMediaListSqlParity(
    '?limit=2&postFormat=story',
    { postFormat: 'story' },
    "((media_type = 'image' AND file_size <= 10485760) OR (media_type = 'video' AND (duration_seconds IS NULL OR duration_seconds <= 60)))"
  );
});

it('media list (SQL path): cursor pages by keyset', async () => {
  const { first, second } = mediaListFixtureRows();
  const db = mockSqlDb([
    ['COUNT(*)', [{ total: 2 }]],
    ['SELECT * FROM media_items', [first, second]],
  ]);
  const cursor = `2026-12-01T10:00:00.000Z|${mediaItemId}`;
  const res = await handleListMedia(
    new NextRequest(
      `http://localhost:3000/api/tenant/acme/media?limit=2&cursor=${encodeURIComponent(cursor)}`,
      { headers: { cookie } }
    ),
    'acme',
    db as never
  );
  expect(res.status).toBe(200);
  const expected = mediaListBody(first, second);
  expect(await res.json()).toEqual(expected);
  expect(await listMediaItems(mediaListQuery(db, { cursor }))).toEqual(expected);
  const calls = (
    db.query as unknown as { mock: { calls: Array<[string, unknown[]]> } }
  ).mock.calls;
  const itemsSql =
    calls.find(([sql]) => sql.includes('SELECT * FROM media_items'))?.[0] ?? '';
  expect(itemsSql).toContain('created_at < $2');
  expect(itemsSql).toContain('id < $3');
  expect(itemsSql).toContain('ORDER BY created_at DESC, id DESC');
  expect(itemsSql).not.toContain('OFFSET');
});

it('media list (SQL path): cursor without an id adds no keyset condition', async () => {
  const { first, second } = mediaListFixtureRows();
  const db = mockSqlDb([
    ['COUNT(*)', [{ total: 2 }]],
    ['SELECT * FROM media_items', [first, second]],
  ]);
  const cursor = '2026-12-01T10:00:00.000Z';
  const res = await handleListMedia(
    new NextRequest(
      `http://localhost:3000/api/tenant/acme/media?limit=2&cursor=${encodeURIComponent(cursor)}`,
      { headers: { cookie } }
    ),
    'acme',
    db as never
  );
  expect(res.status).toBe(200);
  const expected = mediaListBody(first, second);
  expect(await res.json()).toEqual(expected);
  expect(await listMediaItems(mediaListQuery(db, { cursor }))).toEqual(expected);
  const calls = (
    db.query as unknown as { mock: { calls: Array<[string, unknown[]]> } }
  ).mock.calls;
  const itemsSql =
    calls.find(([sql]) => sql.includes('SELECT * FROM media_items'))?.[0] ?? '';
  expect(itemsSql).not.toContain('created_at < $');
  expect(itemsSql).toContain('ORDER BY created_at DESC, id DESC');
  expect(itemsSql).not.toContain('OFFSET');
});

it('media list (SQL path): sortBy=name ascending orders by lower name', async () => {
  await expectMediaListSqlParity(
    '?limit=2&sortBy=name&sortOrder=asc',
    { sortBy: 'name', sortOrder: 'asc' },
    'ORDER BY LOWER(name) ASC'
  );
});

it('media list (SQL path): sortBy=file_size orders by size', async () => {
  await expectMediaListSqlParity(
    '?limit=2&sortBy=file_size',
    { sortBy: 'file_size' },
    'ORDER BY file_size DESC'
  );
});

// Supabase-path filter tests: the expected PostgREST call sequence is
// the behaviour — the recording double returns the same rows whatever
// the filters say, so the calls prove the filter was issued.
const supabaseListHead: Array<[string, ...unknown[]]> = [
  ['select', '*', { count: 'exact' }],
  ['eq', 'user_id', userId],
];
const supabaseListOffsetTail: Array<[string, ...unknown[]]> = [
  ['order', 'created_at', { ascending: false }],
  ['range', 0, 1],
];

it('media list (Supabase path): folderId=unorganized filters to unfiled items', async () => {
  await expectMediaListSupabaseParity(
    '?limit=2&folderId=unorganized',
    { folderId: 'unorganized' },
    [...supabaseListHead, ['is', 'folder_id', null], ...supabaseListOffsetTail]
  );
});

it('media list (Supabase path): folderId filters to one folder', async () => {
  await expectMediaListSupabaseParity(
    `?limit=2&folderId=${folderId}`,
    { folderId },
    [...supabaseListHead, ['eq', 'folder_id', folderId], ...supabaseListOffsetTail]
  );
});

it('media list (Supabase path): mediaType filters by type', async () => {
  await expectMediaListSupabaseParity(
    '?limit=2&mediaType=image',
    { mediaType: 'image' },
    [...supabaseListHead, ['eq', 'media_type', 'image'], ...supabaseListOffsetTail]
  );
});

it('media list (Supabase path): aspectRatio filters by ratio', async () => {
  await expectMediaListSupabaseParity(
    '?limit=2&aspectRatio=16%3A9',
    { aspectRatio: '16:9' },
    [...supabaseListHead, ['eq', 'aspect_ratio', '16:9'], ...supabaseListOffsetTail]
  );
});

it('media list (Supabase path): captionStatus=has_caption filters to captioned items', async () => {
  await expectMediaListSupabaseParity(
    '?limit=2&captionStatus=has_caption',
    { captionStatus: 'has_caption' },
    [
      ...supabaseListHead,
      ['not', 'caption_text', 'is', null],
      ['neq', 'caption_text', ''],
      ...supabaseListOffsetTail,
    ]
  );
});

it('media list (Supabase path): captionStatus=empty_caption filters to uncaptioned items', async () => {
  await expectMediaListSupabaseParity(
    '?limit=2&captionStatus=empty_caption',
    { captionStatus: 'empty_caption' },
    [
      ...supabaseListHead,
      ['or', 'caption_text.is.null,caption_text.eq.'],
      ...supabaseListOffsetTail,
    ]
  );
});

it('media list (Supabase path): search matches name or caption, escaped for PostgREST', async () => {
  await expectMediaListSupabaseParity(
    `?limit=2&search=${encodeURIComponent('sun%_set')}`,
    { search: 'sun%_set' },
    [
      ...supabaseListHead,
      ['or', 'name.ilike."%sun\\%\\_set%",caption_text.ilike."%sun\\%\\_set%"'],
      ...supabaseListOffsetTail,
    ]
  );
});

it('media list (Supabase path): postFormat=image keeps images only', async () => {
  await expectMediaListSupabaseParity(
    '?limit=2&postFormat=image',
    { postFormat: 'image' },
    [...supabaseListHead, ['eq', 'media_type', 'image'], ...supabaseListOffsetTail]
  );
});

it('media list (Supabase path): postFormat=reel keeps short videos only', async () => {
  await expectMediaListSupabaseParity(
    '?limit=2&postFormat=reel',
    { postFormat: 'reel' },
    [
      ...supabaseListHead,
      ['eq', 'media_type', 'video'],
      ['or', 'duration_seconds.is.null,duration_seconds.lte.90'],
      ...supabaseListOffsetTail,
    ]
  );
});

it('media list (Supabase path): postFormat=video keeps videos with no duration cap', async () => {
  await expectMediaListSupabaseParity(
    '?limit=2&postFormat=video',
    { postFormat: 'video' },
    [...supabaseListHead, ['eq', 'media_type', 'video'], ...supabaseListOffsetTail]
  );
});

it('media list (Supabase path): postFormat=story keeps small images and short videos', async () => {
  await expectMediaListSupabaseParity(
    '?limit=2&postFormat=story',
    { postFormat: 'story' },
    [
      ...supabaseListHead,
      [
        'or',
        'and(media_type.eq.image,file_size.lte.10485760),and(media_type.eq.video,or(duration_seconds.is.null,duration_seconds.lte.60))',
      ],
      ...supabaseListOffsetTail,
    ]
  );
});

it('media list (Supabase path): cursor pages by keyset', async () => {
  const cursor = `2026-12-01T10:00:00.000Z|${mediaItemId}`;
  await expectMediaListSupabaseParity(
    `?limit=2&cursor=${encodeURIComponent(cursor)}`,
    { cursor },
    [
      ...supabaseListHead,
      [
        'or',
        `created_at.lt.2026-12-01T10:00:00.000Z,and(created_at.eq.2026-12-01T10:00:00.000Z,id.lt.${mediaItemId})`,
      ],
      ['order', 'created_at', { ascending: false }],
      ['order', 'id', { ascending: false }],
      ['limit', 2],
    ]
  );
});

it('media list (Supabase path): cursor without an id falls back to created_at only', async () => {
  const cursor = '2026-12-01T10:00:00.000Z';
  await expectMediaListSupabaseParity(
    `?limit=2&cursor=${encodeURIComponent(cursor)}`,
    { cursor },
    [
      ...supabaseListHead,
      ['lt', 'created_at', '2026-12-01T10:00:00.000Z'],
      ['order', 'created_at', { ascending: false }],
      ['order', 'id', { ascending: false }],
      ['limit', 2],
    ]
  );
});

it('media list (Supabase path): sortBy=name ascending orders by name', async () => {
  await expectMediaListSupabaseParity(
    '?limit=2&sortBy=name&sortOrder=asc',
    { sortBy: 'name', sortOrder: 'asc' },
    [...supabaseListHead, ['order', 'name', { ascending: true }], ['range', 0, 1]]
  );
});

it('media list (Supabase path): sortBy=file_size orders by size', async () => {
  await expectMediaListSupabaseParity(
    '?limit=2&sortBy=file_size',
    { sortBy: 'file_size' },
    [
      ...supabaseListHead,
      ['order', 'file_size', { ascending: false }],
      ['range', 0, 1],
    ]
  );
});

it('media list answers 403 for a foreign tenant', async () => {
  const res = await handleListMedia(
    new NextRequest('http://localhost:3000/api/tenant/other-brand/media', {
      headers: { cookie },
    }),
    'other-brand'
  );
  expect(res.status).toBe(403);
  expect(await res.json()).toEqual({ error: 'Forbidden' });

  await expect(
    listMediaItems({
      session,
      subdomain: 'other-brand',
      sortBy: 'created_at',
      sortOrder: 'desc',
      limit: 50,
      offset: 0,
    })
  ).rejects.toMatchObject({ status: 403, message: 'Forbidden' });
});

it('media list answers 500 when the list query throws (SQL path catch-all)', async () => {
  // A throwing double is not an ApiError: the data function fails
  // loud with the structured 500 instead of letting the throw
  // reject the handler. The route gains the same answer in Part 4,
  // when it delegates to this function.
  const db = {
    query: vi.fn(() => Promise.reject(new Error('db exploded'))),
  } as unknown as DatabaseClient;
  await expect(listMediaItems(mediaListQuery(db))).rejects.toMatchObject({
    status: 500,
    message: 'Failed to list media',
  });
});

it('media list answers 500 when the Supabase client throws (Supabase path catch-all)', async () => {
  const db = {
    from: () => {
      throw new Error('db exploded');
    },
  } as unknown as SupabaseClient;
  await expect(listMediaItems(mediaListQuery(db))).rejects.toMatchObject({
    status: 500,
    message: 'Failed to list media',
  });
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

  it('all ten reads answer 401 without a session', async () => {
    const db = pagesListDb();
    const anonReq = (url: string) => new NextRequest(url);
    expect(
      (await getWorkspaces(anonReq('http://localhost:3000/api/workspaces'))).status
    ).toBe(401);
    expect(
      (
        await handleListFolders(
          anonReq('http://localhost:3000/api/tenant/acme/media/folders'),
          'acme'
        )
      ).status
    ).toBe(401);
    expect(
      (
        await handleListMedia(
          anonReq('http://localhost:3000/api/tenant/acme/media'),
          'acme'
        )
      ).status
    ).toBe(401);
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
    const credsRes = await getPlatformCredentialsRoute(
      anonReq(
        'http://localhost:3000/api/tenant/acme/settings/platform-credentials/threads'
      ),
      { params: Promise.resolve({ subdomain: 'acme', platform: 'threads' }) }
    );
    expect(credsRes.status).toBe(401);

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
    await expect(
      getPlatformCredentials({ session: null, subdomain: 'acme', platform: 'threads' })
    ).rejects.toMatchObject({ status: 401 });
    await expect(listWorkspaces({ session: null })).rejects.toMatchObject({
      status: 401,
    });
    await expect(
      listMediaFolderChildren({ session: null, subdomain: 'acme', parentId: null })
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      listMediaItems({
        session: null,
        subdomain: 'acme',
        sortBy: 'created_at',
        sortOrder: 'desc',
        limit: 50,
        offset: 0,
      })
    ).rejects.toMatchObject({ status: 401 });
  });
});
