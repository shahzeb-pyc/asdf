/**
 * Pages list `statusDetail` filter — spec 155 SEND BACK (PR 199,
 * item 6).
 *
 * The detail Select narrows the list to one exact wire status in
 * BOTH paths: the SQL path binds the detail as a query parameter
 * inside the wire-status CASE (`buildStatusDetailCondition`), the
 * Supabase path applies the PostgREST form
 * (`applySupabaseStatusDetail`). These tests drive the exported
 * `handleListPages` seam with fake clients and assert the filter
 * actually reaches the query — not just that the UI sends it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  resolveWorkspaceIdFromSession: vi.fn(),
}));

vi.mock('@fbuploadpro/contracts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fbuploadpro/contracts')>();
  return {
    ...actual,
    getSessionSecret: () => 'test-secret',
    verifySessionToken: vi.fn(async () => ({
      userId: 'user-1',
      role: 'admin',
      subdomain: 'acme',
      status: 'active',
    })),
    canAccessTenant: () => ({ allowed: true }),
  };
});
vi.mock('@/lib/auth/clients', () => ({
  getSupabaseAdminClient: vi.fn(() => null),
}));
vi.mock('@/lib/server-analytics', () => ({
  logServerError: vi.fn(),
}));
vi.mock('@/lib/server/workspace-resolver', () => ({
  resolveWorkspaceIdFromSession: mocks.resolveWorkspaceIdFromSession,
}));

import { handleListPages } from './route';

const WORKSPACE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PAGE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function request(statusDetail?: string): NextRequest {
  const url = `http://localhost/api/tenant/acme/pages${
    statusDetail === undefined ? '' : `?statusDetail=${statusDetail}`
  }`;
  return new NextRequest(url, {
    headers: { cookie: 'fbup_session=test-session' },
  });
}

const SQL_ROW = {
  id: PAGE_ID,
  facebook_account_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  account_display_name: 'Acct',
  account_avatar_url: null,
  fb_page_id: '123',
  page_name: 'Page',
  profile_picture_url: null,
  timezone: 'Asia/Karachi',
  category: null,
  starting_followers: 0,
  current_followers: 0,
  status: 'missing_permission',
  tasks: [],
  unmatched_post_types: [],
  rate_limited_at: null,
  created_at: '2026-11-01T00:00:00.000Z',
  updated_at: '2026-11-01T00:00:00.000Z',
};

const SUPABASE_ROW = {
  id: PAGE_ID,
  account_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  external_destination_id: '123',
  name: 'Page',
  avatar_url: null,
  timezone: 'Asia/Karachi',
  metadata: { fb_status: 'missing_permission' },
  status: 'error',
  created_at: '2026-11-01T00:00:00.000Z',
  updated_at: '2026-11-01T00:00:00.000Z',
  social_accounts: { display_name: 'Acct', avatar_url: null },
};

function fakeSqlDb() {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (sql.includes('COUNT(*)')) return [{ total: 1, attention_total: 1 }];
    if (sql.includes('FROM destinations d')) return [SQL_ROW];
    return [];
  });
  return { query, calls };
}

/** Minimal thenable PostgREST builder recording every filter call. */
class FakeSupabaseQuery {
  calls: Array<{ method: string; args: unknown[] }> = [];
  table: string;
  isCount = false;
  private countShared: { n: number };
  private selectColumns: string | null = null;

  constructor(table: string, countShared: { n: number }) {
    this.table = table;
    this.countShared = countShared;
  }

  select(columns: string, opts?: { count?: string; head?: boolean }) {
    this.calls.push({ method: 'select', args: [columns, opts] });
    this.selectColumns = columns;
    this.isCount = opts?.head === true;
    return this;
  }

  eq(column: string, value: unknown) {
    this.calls.push({ method: 'eq', args: [column, value] });
    return this;
  }

  or(filters: string) {
    this.calls.push({ method: 'or', args: [filters] });
    return this;
  }

  not(column: string, operator: string, value: unknown) {
    this.calls.push({ method: 'not', args: [column, operator, value] });
    return this;
  }

  in(column: string, values: unknown) {
    this.calls.push({ method: 'in', args: [column, values] });
    return this;
  }

  order(_column: string, _opts?: unknown) {
    this.calls.push({ method: 'order', args: [_column, _opts] });
    return this;
  }

  range(_from: number, _to: number) {
    this.calls.push({ method: 'range', args: [_from, _to] });
    return this;
  }

  then(
    onFulfilled: (value: { data: unknown[] | null; error: null; count: number | null }) => unknown,
    onRejected?: (reason: unknown) => unknown
  ) {
    let result: { data: unknown[] | null; error: null; count: number | null };
    if (this.table === 'queue_items') {
      result = { data: [], error: null, count: 0 };
    } else if (this.isCount) {
      // First count query (attention group) carries the row; the
      // other groups are empty, so the page slice is one page.
      const count = this.countShared.n === 0 ? 1 : 0;
      this.countShared.n += 1;
      result = { data: [], error: null, count };
    } else {
      // PostgREST-style projection (spec 211): `metadata->key`
      // resolves against the seeded row's metadata into a flat key —
      // a row handed back whole would let the mapper read keys the
      // route never selected.
      const row = { ...SUPABASE_ROW } as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      // Top-level split: the social_accounts(...) embed carries its
      // own comma, so a naive split would shred it.
      const parts: string[] = [];
      let depth = 0;
      let current = '';
      for (const ch of this.selectColumns ?? '') {
        if (ch === '(') depth++;
        if (ch === ')') depth--;
        if (ch === ',' && depth === 0) {
          parts.push(current);
          current = '';
        } else {
          current += ch;
        }
      }
      if (current) parts.push(current);
      for (const part of parts) {
        const token = part.trim();
        if (!token) continue;
        if (token === '*') {
          Object.assign(out, row);
          continue;
        }
        const jsonKey = /^metadata->>?([A-Za-z0-9_]+)$/.exec(token);
        if (jsonKey) {
          const meta = row.metadata as Record<string, unknown> | null;
          out[jsonKey[1] as string] = meta?.[jsonKey[1] as string] ?? null;
          continue;
        }
        if (/^social_accounts(!inner)?\(.*\)$/.test(token)) {
          out.social_accounts = row.social_accounts;
          continue;
        }
        out[token] = row[token] ?? null;
      }
      result = { data: [out], error: null, count: null };
    }
    return Promise.resolve(result).then(onFulfilled, onRejected);
  }
}

function fakeSupabaseDb() {
  const countShared = { n: 0 };
  const queries: FakeSupabaseQuery[] = [];
  const from = vi.fn((table: string) => {
    const q = new FakeSupabaseQuery(table, countShared);
    queries.push(q);
    return q;
  });
  return { from, queries };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveWorkspaceIdFromSession.mockResolvedValue(WORKSPACE_ID);
});

describe('handleListPages statusDetail (spec 155)', () => {
  it('SQL path: binds missing_permission as a parameter in the wire-status condition', async () => {
    const db = fakeSqlDb();
    const res = await handleListPages(request('missing_permission'), 'acme', db as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      pages: Array<{ id: string; status: string }>;
      total: number;
    };
    expect(body.total).toBe(1);
    expect(body.pages[0]?.status).toBe('missing_permission');
    const dataQuery = db.calls.find((c) => c.sql.includes('FROM destinations d') && !c.sql.includes('COUNT(*)'));
    expect(dataQuery).toBeDefined();
    expect(dataQuery?.params).toContain('missing_permission');
    expect(dataQuery?.sql).toContain('fb_status');
  });

  it('SQL path: fb_rate_limited uses the freshness-aware condition (no bound param)', async () => {
    const db = fakeSqlDb();
    const res = await handleListPages(request('fb_rate_limited'), 'acme', db as never);
    expect(res.status).toBe(200);
    const dataQuery = db.calls.find((c) => c.sql.includes('FROM destinations d') && !c.sql.includes('COUNT(*)'));
    expect(dataQuery).toBeDefined();
    expect(dataQuery?.sql).toContain('rate_limited_at');
    expect(dataQuery?.sql).toContain('3 days');
    expect(dataQuery?.params).not.toContain('fb_rate_limited');
  });

  it('SQL path: page_not_accessible matches legacy error + fresh parked rows (spec 360)', async () => {
    const db = fakeSqlDb();
    const res = await handleListPages(request('page_not_accessible'), 'acme', db as never);
    expect(res.status).toBe(200);
    const dataQuery = db.calls.find((c) => c.sql.includes('FROM destinations d') && !c.sql.includes('COUNT(*)'));
    expect(dataQuery).toBeDefined();
    expect(dataQuery?.sql).toContain("'page_not_accessible'");
    expect(dataQuery?.sql).toContain("d.status = 'error'");
    expect(dataQuery?.sql).toContain('rate_limited_at');
    expect(dataQuery?.params).not.toContain('page_not_accessible');
  });

  it('Supabase path: page_not_accessible detail predicate (spec 360)', async () => {
    const db = fakeSupabaseDb();
    const res = await handleListPages(request('page_not_accessible'), 'acme', db as never);
    expect(res.status).toBe(200);
    const destQueries = db.queries.filter((q) => q.table === 'destinations');
    expect(
      destQueries.some((q) =>
        q.calls.some(
          (c) => c.method === 'eq' && c.args[0] === 'metadata->>fb_status' && c.args[1] === 'page_not_accessible'
        )
      )
    ).toBe(true);
    expect(
      destQueries.some((q) =>
        q.calls.some(
          (c) =>
            c.method === 'or' &&
            typeof c.args[0] === 'string' &&
            (c.args[0] as string).includes('status.eq.error') &&
            (c.args[0] as string).includes('status.eq.rate_limited')
        )
      )
    ).toBe(true);
  });

  it('SQL path: an unknown statusDetail value narrows nothing', async () => {
    const db = fakeSqlDb();
    const res = await handleListPages(request('not_a_status'), 'acme', db as never);
    expect(res.status).toBe(200);
    const dataQuery = db.calls.find((c) => c.sql.includes('FROM destinations d') && !c.sql.includes('COUNT(*)'));
    expect(dataQuery?.params).not.toContain('not_a_status');
  });

  it('Supabase path: applies the missing_permission detail predicate', async () => {
    const db = fakeSupabaseDb();
    const res = await handleListPages(request('missing_permission'), 'acme', db as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      pages: Array<{ id: string; status: string }>;
      total: number;
    };
    expect(body.total).toBeGreaterThanOrEqual(1);
    expect(body.pages[0]?.status).toBe('missing_permission');
    const destQueries = db.queries.filter((q) => q.table === 'destinations');
    expect(destQueries.length).toBeGreaterThan(0);
    expect(
      destQueries.some((q) =>
        q.calls.some(
          (c) => c.method === 'eq' && c.args[0] === 'metadata->>fb_status' && c.args[1] === 'missing_permission'
        )
      )
    ).toBe(true);
    expect(
      destQueries.some((q) =>
        q.calls.some((c) => c.method === 'eq' && c.args[0] === 'status' && c.args[1] === 'error')
      )
    ).toBe(true);
  });

  it('Supabase path: fb_rate_limited uses the fresh-anchor predicate', async () => {
    const db = fakeSupabaseDb();
    const res = await handleListPages(request('fb_rate_limited'), 'acme', db as never);
    expect(res.status).toBe(200);
    const destQueries = db.queries.filter((q) => q.table === 'destinations');
    expect(
      destQueries.some((q) =>
        q.calls.some((c) => c.method === 'eq' && c.args[0] === 'status' && c.args[1] === 'rate_limited')
      )
    ).toBe(true);
    expect(
      destQueries.some((q) =>
        q.calls.some(
          (c) => c.method === 'or' && typeof c.args[0] === 'string' && (c.args[0] as string).includes('metadata->>rate_limited_at.gt.')
        )
      )
    ).toBe(true);
  });

  it('Supabase path: an unknown statusDetail value narrows nothing', async () => {
    const db = fakeSupabaseDb();
    const res = await handleListPages(request('not_a_status'), 'acme', db as never);
    expect(res.status).toBe(200);
    const destQueries = db.queries.filter((q) => q.table === 'destinations');
    // The only fb_status eq in any group query is the paused-group
    // predicate (fb_status='paused'); the unknown detail adds none.
    const fbStatusValues = destQueries.flatMap((q) =>
      q.calls
        .filter((c) => c.method === 'eq' && c.args[0] === 'metadata->>fb_status')
        .map((c) => c.args[1])
    );
    expect(fbStatusValues).not.toContain('not_a_status');
    expect(fbStatusValues.every((v) => v === 'paused')).toBe(true);
  });
});

describe('handleListPages sort + Facebook-ID search + page size (spec 321)', () => {
  function requestWith(params: Record<string, string>): NextRequest {
    const qs = new URLSearchParams(params).toString();
    return new NextRequest(
      `http://localhost/api/tenant/acme/pages?${qs}`,
      { headers: { cookie: 'fbup_session=test-session' } }
    );
  }

  function fakeSqlDbWithRows(rows: Array<Record<string, unknown>>) {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.includes('COUNT(*)'))
        return [{ total: rows.length, attention_total: 0 }];
      if (sql.includes('FROM destinations d')) return rows;
      return [];
    });
    return { query, calls };
  }

  function orderByClause(db: { calls: Array<{ sql: string }> }): string {
    const dataQuery = db.calls.find(
      (c) => c.sql.includes('FROM destinations d') && !c.sql.includes('COUNT(*)')
    );
    expect(dataQuery).toBeDefined();
    const sql = dataQuery?.sql ?? '';
    return sql.slice(sql.indexOf('ORDER BY'), sql.indexOf('LIMIT'));
  }

  it('SQL path: most_followers orders by the metadata follower count, newest by created_at', async () => {
    const db = fakeSqlDb();
    const res = await handleListPages(
      requestWith({ sort: 'most_followers' }),
      'acme',
      db as never
    );
    expect(res.status).toBe(200);
    const orderBy = orderByClause(db);
    expect(orderBy).toContain('current_followers');
    expect(orderBy).toContain('DESC');

    const dbNewest = fakeSqlDb();
    await handleListPages(requestWith({ sort: 'newest' }), 'acme', dbNewest as never);
    expect(orderByClause(dbNewest).trim()).toBe('ORDER BY d.created_at DESC');
  });

  it('SQL path: most_gained orders by the floored gain, least_followers ascending', async () => {
    const db = fakeSqlDb();
    await handleListPages(requestWith({ sort: 'most_gained' }), 'acme', db as never);
    const gained = orderByClause(db);
    expect(gained).toContain('GREATEST');
    expect(gained).toContain('current_followers');
    expect(gained).toContain('DESC');

    const dbLeast = fakeSqlDb();
    await handleListPages(
      requestWith({ sort: 'least_followers' }),
      'acme',
      dbLeast as never
    );
    const least = orderByClause(dbLeast);
    expect(least).toContain('current_followers');
    expect(least).toContain('ASC');
  });

  it('SQL path: an unknown sort fails closed to the attention-first order', async () => {
    const db = fakeSqlDb();
    await handleListPages(requestWith({ sort: 'bogus' }), 'acme', db as never);
    const orderBy = orderByClause(db);
    // The attention-first order is the rank CASE, then newest first —
    // no follower expression in it.
    expect(orderBy).toContain('CASE');
    expect(orderBy).toContain('d.created_at DESC');
    expect(orderBy).not.toContain('current_followers');
  });

  it('SQL path: the stable re-sort applies the chosen sort to the page slice', async () => {
    // The fake ignores ORDER BY and returns the rows scrambled; the
    // list must still come back most-followers-first — that is the
    // comparePagesBySort guard, not the database. If the re-sort
    // were attention-first, the order would be A, C, B (newest
    // first); if it did not run at all, C, A, B (fake order).
    const rows = [
      { ...SQL_ROW, id: 'c0000000-0000-4000-8000-00000000000c', page_name: 'C Few', fb_page_id: '103', status: 'active', current_followers: 50, starting_followers: 0, created_at: '2026-11-03T00:00:00.000Z' },
      { ...SQL_ROW, id: 'a0000000-0000-4000-8000-00000000000a', page_name: 'A Mid', fb_page_id: '101', status: 'active', current_followers: 100, starting_followers: 0, created_at: '2026-11-05T00:00:00.000Z' },
      { ...SQL_ROW, id: 'b0000000-0000-4000-8000-00000000000b', page_name: 'B Most', fb_page_id: '102', status: 'active', current_followers: 5000, starting_followers: 0, created_at: '2026-11-01T00:00:00.000Z' },
    ];
    const db = fakeSqlDbWithRows(rows);
    const res = await handleListPages(
      requestWith({ sort: 'most_followers' }),
      'acme',
      db as never
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      pages: Array<{ pageName: string }>;
    };
    expect(body.pages.map((p) => p.pageName)).toEqual([
      'B Most',
      'A Mid',
      'C Few',
    ]);
  });

  it('SQL path: search matches the page Facebook ID as well as name and category', async () => {
    const db = fakeSqlDb();
    await handleListPages(requestWith({ search: '100000000000042' }), 'acme', db as never);
    const dataQuery = db.calls.find(
      (c) => c.sql.includes('FROM destinations d') && !c.sql.includes('COUNT(*)')
    );
    expect(dataQuery).toBeDefined();
    expect(dataQuery?.sql).toContain('d.external_destination_id ILIKE');
    expect(dataQuery?.sql).toContain('d.name ILIKE');
    expect(dataQuery?.params).toContain('%100000000000042%');
  });

  it('SQL path: limit 50 flows through, and limit 100 clamps to 50', async () => {
    const db = fakeSqlDb();
    await handleListPages(requestWith({ limit: '50' }), 'acme', db as never);
    const dataQuery = db.calls.find(
      (c) => c.sql.includes('FROM destinations d') && !c.sql.includes('COUNT(*)')
    );
    // Params are [workspaceId, ...filters, limit, offset] — no
    // filters here, so limit is the second param.
    expect(dataQuery?.params[1]).toBe(50);

    const dbClamped = fakeSqlDb();
    await handleListPages(requestWith({ limit: '100' }), 'acme', dbClamped as never);
    const clampedQuery = dbClamped.calls.find(
      (c) => c.sql.includes('FROM destinations d') && !c.sql.includes('COUNT(*)')
    );
    expect(clampedQuery?.params[1]).toBe(50);
  });

  it('Supabase path: an explicit sort takes the chunked in-memory path, not the group walk', async () => {
    const db = fakeSupabaseDb();
    const res = await handleListPages(
      requestWith({ sort: 'most_followers' }),
      'acme',
      db as never
    );
    expect(res.status).toBe(200);
    const destQueries = db.queries.filter((q) => q.table === 'destinations');
    expect(destQueries.length).toBeGreaterThan(0);
    // The chunked path never issues a head-count select; the group
    // walk always does.
    expect(destQueries.some((q) => q.isCount)).toBe(false);
    expect(
      destQueries.some((q) =>
        q.calls.some(
          (c) => c.method === 'range' && c.args[0] === 0 && c.args[1] === 999
        )
      )
    ).toBe(true);
  });

  it('Supabase path: the default sort keeps the group walk with head counts', async () => {
    const db = fakeSupabaseDb();
    const res = await handleListPages(requestWith({}), 'acme', db as never);
    expect(res.status).toBe(200);
    const destQueries = db.queries.filter((q) => q.table === 'destinations');
    expect(destQueries.some((q) => q.isCount)).toBe(true);
  });

  it('Supabase path: search matches the page Facebook ID in the or() filter', async () => {
    const db = fakeSupabaseDb();
    const res = await handleListPages(
      requestWith({ search: '100000000000042' }),
      'acme',
      db as never
    );
    expect(res.status).toBe(200);
    const destQueries = db.queries.filter((q) => q.table === 'destinations');
    expect(
      destQueries.some((q) =>
        q.calls.some(
          (c) =>
            c.method === 'or' &&
            typeof c.args[0] === 'string' &&
            (c.args[0] as string).includes('external_destination_id.ilike.')
        )
      )
    ).toBe(true);
  });
});
