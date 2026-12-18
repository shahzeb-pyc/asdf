/**
 * Facebook ADU hub list GET (adu-opt-a F2 + F6 + F7).
 *
 * - Default (no `stats` param): the combined response — slim hub
 *   views, totals, and stats — exactly as before, with list + stats
 *   RPCs issued concurrently (F2).
 * - `stats=only`: `{ stats }` only, no list RPC, no per-config views.
 * - `stats=none`: the list payload without the `stats` key, no stats RPC.
 * - A stats-only failure is loud (500 / migrationMissing), never
 *   silent zeros; a stats failure on the default path keeps the old
 *   logged-and-zero behaviour.
 *
 * Runs the REAL buildAduConfigView against an in-memory Supabase
 * stand-in; only the tenant context is mocked (same pattern as the
 * Threads ADU route tests).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { decryptToken, encryptToken, getTokenEncryptionKey } from '@fbuploadpro/contracts';

const mocks = vi.hoisted(() => {
  return {
    aduContext: vi.fn(),
  };
});

vi.mock('@/lib/server/adu', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/adu')>()),
  aduContext: mocks.aduContext,
}));
vi.mock('@/lib/billing/route-helpers', () => ({
  getBillingAdminClient: vi.fn(),
  subscriptionGateResponse: () => null,
}));
vi.mock('@/lib/billing/entitlement', () => ({
  getEntitlement: vi.fn(),
  assertFeatureAddWithinCap: vi.fn(),
}));
vi.mock('@/lib/server-analytics', () => ({
  logServerError: vi.fn(),
}));

import { GET, POST } from './route';

type Row = Record<string, unknown>;

interface Op {
  kind: string;
  args: unknown[];
}

function configRow(id: string, followers: number): Row {
  return {
    id,
    workspace_id: 'ws-1',
    destination_id: `dest-${id}`,
    source_platform: 'facebook',
    source_username: `source-${id}`,
    timezone: 'UTC',
    posts_per_day: 2,
    schedule_type: 'dailyrandom',
    posting_times: ['09:00'],
    status: 'active',
    sync_status: 'synced',
    starting_followers: 10,
    current_followers: followers,
    followers_updated_at: null,
    display_name: null,
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: '2026-11-01T00:00:00.000Z',
    total_count: 2,
  };
}

class FakeQuery {
  private ops: Op[] = [];
  constructor(
    private readonly table: string,
    private readonly counts: { pipeline: number; published: number; failed: number },
  ) {}

  select(...args: unknown[]) {
    this.ops.push({ kind: 'select', args });
    return this;
  }

  eq(col: string, val: unknown) {
    this.ops.push({ kind: 'eq', args: [col, val] });
    return this;
  }

  in(col: string, val: unknown[]) {
    this.ops.push({ kind: 'in', args: [col, val] });
    return this;
  }

  gte(col: string, val: unknown) {
    this.ops.push({ kind: 'gte', args: [col, val] });
    return this;
  }

  maybeSingle() {
    this.ops.push({ kind: 'maybeSingle', args: [] });
    return this;
  }

  then(resolve: (value: unknown) => void) {
    if (this.table === 'destinations') {
      // The batch path (F1) queries .in('id', [...]) and reads an
      // array — one row per requested destination id. A maybeSingle
      // lookup still reads a single row.
      const rowFor = (id: string) => ({
        id,
        name: 'Test Page',
        external_destination_id: 'page-1',
        avatar_url: null,
        status: 'active',
        account_id: 'acc-1',
        handle: null,
        platform: 'facebook',
        social_accounts: { display_name: 'Test Account', avatar_url: null },
      });
      const single = this.ops.some((o) => o.kind === 'maybeSingle');
      if (single) {
        resolve({ data: rowFor('dest-1'), error: null });
        return;
      }
      const inIds = this.ops.find(
        (o) => o.kind === 'in' && o.args[0] === 'id',
      )?.args[1] as string[] | undefined;
      const eqId = this.ops.find(
        (o) => o.kind === 'eq' && o.args[0] === 'id',
      )?.args[1] as string | undefined;
      const ids = inIds ?? (eqId ? [eqId] : ['dest-1']);
      resolve({ data: ids.map(rowFor), error: null });
      return;
    }
    const hasReelFilter = this.ops.some(
      (o) => o.kind === 'in' && o.args[0] === 'adu_reels.status',
    );
    const eqStatus = this.ops.find(
      (o) => o.kind === 'eq' && o.args[0] === 'status',
    )?.args[1] as string | undefined;
    let count = 0;
    if (this.table === 'adu_reels') count = this.counts.pipeline;
    else if (hasReelFilter) count = 0;
    else if (eqStatus === 'published') count = this.counts.published;
    else count = this.counts.failed;
    resolve({ count, error: null });
  }
}

interface RouteFakeOptions {
  listRows?: Row[];
  statsRows?: Row[];
  listError?: { message: string; code?: string } | null;
  statsError?: { message: string; code?: string } | null;
  gateRpcs?: boolean;
}

function makeRouteFake(options: RouteFakeOptions = {}) {
  const rpcCalls: string[] = [];
  const rpcArgs: Array<{ name: string; args: unknown }> = [];
  const listRows = options.listRows ?? [configRow('c1', 100), configRow('c2', 300)];
  const statsRows = options.statsRows ?? [{ total_count: 2, total_followers_sum: 400, net_gained_sum: 380, active_pages: 1, error_pages: 1 }];
  const counts = { pipeline: 2, published: 1, failed: 0 };
  let gate: Promise<void> | null = null;
  let poll: ReturnType<typeof setInterval> | null = null;
  if (options.gateRpcs) {
    let openGate: (() => void) | null = null;
    gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    poll = setInterval(() => {
      if (rpcCalls.length >= 2) {
        if (poll) clearInterval(poll);
        openGate?.();
      }
    }, 0);
  }
  const db = {
    rpcCalls,
    rpcArgs,
    rpc: (name: string, args: unknown) => {
      rpcCalls.push(name);
      rpcArgs.push({ name, args });
      const result =
        name === 'adu_hub_list'
          ? { data: listRows, error: options.listError ?? null }
          : name === 'adu_config_counts'
            ? {
                data: (
                  (args as { p_config_ids?: string[] }).p_config_ids ?? []
                ).map((id) => ({
                  config_id: id,
                  in_pipeline: counts.pipeline,
                  published: counts.published,
                  failed: counts.failed,
                  failed_in_pipeline: 0,
                  published_today: 1,
                  failed_today: 0,
                })),
                error: null,
              }
            : { data: statsRows, error: options.statsError ?? null };
      if (gate) return gate.then(() => result);
      return Promise.resolve(result);
    },
    from: (table: string) => new FakeQuery(table, counts),
    _stopGate: () => {
      if (poll) clearInterval(poll);
    },
  };
  return db as unknown as SupabaseClient & {
    rpcCalls: string[];
    rpcArgs: Array<{ name: string; args: unknown }>;
    _stopGate: () => void;
  };
}

function getRequest(url: string): NextRequest {
  return new NextRequest(url);
}

function getParams() {
  return { params: Promise.resolve({ subdomain: 'ws1' }) };
}

describe('ADU hub list GET (adu-opt-a F2/F6/F7)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('default: combined response with slim hub views and stats', async () => {
    const db = makeRouteFake();
    mocks.aduContext.mockResolvedValue({
      context: { workspaceId: 'ws-1', supabase: db },
    });
    const res = await GET(
      getRequest('http://localhost/api/tenant/ws1/auto-download-upload'),
      getParams(),
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.total).toBe(2);
    expect(body.page).toBe(1);
    expect(body.totalPages).toBe(1);
    expect(body.stats).toEqual({ totalPages: 2, activePages: 1, followersGained: 380, totalFollowers: 400, errorPages: 1 });
    expect(body.configs).toHaveLength(2);
    expect(body.configs[0].accountName).toBe('Test Account');
    expect(body.configs[0].pendingCount).toBe(2);
    for (const key of [
      'scheduleType',
      'postingTimes',
      'syncStatus',
      'alert',
      'displayName',
      'updatedAt',
      'destinationHandle',
      'destinationPlatform',
      'accountAvatarUrl',
      'destinationStatus',
    ]) {
      expect(body.configs[0]).not.toHaveProperty(key);
    }
    expect(db.rpcCalls).toEqual(['adu_hub_list', 'adu_hub_stats', 'adu_config_counts']);
  });

  it('passes p_platform facebook to both hub RPCs (F21 unified pair)', async () => {
    const db = makeRouteFake();
    mocks.aduContext.mockResolvedValue({
      context: { workspaceId: 'ws-1', supabase: db },
    });
    const res = await GET(
      getRequest('http://localhost/api/tenant/ws1/auto-download-upload'),
      getParams(),
    );
    expect(res.status).toBe(200);
    // The platform literal is the leak fix: without it the unified
    // function would need a default, and the Facebook hub would see
    // every platform's configs again.
    expect(db.rpcArgs.find((c) => c.name === 'adu_hub_list')?.args).toMatchObject({
      p_workspace_id: 'ws-1',
      p_platform: 'facebook',
    });
    expect(db.rpcArgs.find((c) => c.name === 'adu_hub_stats')?.args).toMatchObject({
      p_workspace_id: 'ws-1',
      p_platform: 'facebook',
    });
  });

  it("passes status=Error straight through as the error-group sentinel (spec 283)", async () => {
    const db = makeRouteFake();
    mocks.aduContext.mockResolvedValue({
      context: { workspaceId: 'ws-1', supabase: db },
    });
    const res = await GET(
      getRequest('http://localhost/api/tenant/ws1/auto-download-upload?status=Error'),
      getParams(),
    );
    expect(res.status).toBe(200);
    // 'Error' is not a single config status — it is the tab's group
    // value, and the RPCs expand it to the 11 error statuses plus
    // sync errors. It must reach them verbatim, never through
    // statusFilterToValue (which maps single labels only and would
    // drop it to no filter at all).
    expect(db.rpcArgs.find((c) => c.name === 'adu_hub_list')?.args).toMatchObject({
      p_status: 'Error',
    });
    expect(db.rpcArgs.find((c) => c.name === 'adu_hub_stats')?.args).toMatchObject({
      p_status: 'Error',
    });
  });

  it('a malformed list row fails loud (F21 boundary validation)', async () => {
    const { total_count: _dropped, ...badRow } = configRow('c1', 100);
    const db = makeRouteFake({ listRows: [badRow, configRow('c2', 300)] });
    mocks.aduContext.mockResolvedValue({
      context: { workspaceId: 'ws-1', supabase: db },
    });
    const res = await GET(
      getRequest('http://localhost/api/tenant/ws1/auto-download-upload'),
      getParams(),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to load pages.' });
  });

  it('a malformed stats row reads as zeros on the default path (F21 boundary validation)', async () => {
    const db = makeRouteFake({
      statsRows: [{ total_count: 2, total_followers_sum: '400', net_gained_sum: 380 }],
    });
    mocks.aduContext.mockResolvedValue({
      context: { workspaceId: 'ws-1', supabase: db },
    });
    const res = await GET(
      getRequest('http://localhost/api/tenant/ws1/auto-download-upload'),
      getParams(),
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.configs).toHaveLength(2);
    expect(body.stats).toEqual({ totalPages: 2, followersGained: 0, totalFollowers: 0, activePages: 0, errorPages: 0 });
  });

  it('stats=only: stats alone, no list RPC, no configs key', async () => {
    const db = makeRouteFake();
    mocks.aduContext.mockResolvedValue({
      context: { workspaceId: 'ws-1', supabase: db },
    });
    const res = await GET(
      getRequest('http://localhost/api/tenant/ws1/auto-download-upload?stats=only'),
      getParams(),
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toEqual({
      stats: { totalPages: 2, activePages: 1, followersGained: 380, totalFollowers: 400, errorPages: 1 },
    });
    expect(db.rpcCalls).toEqual(['adu_hub_stats']);
  });

  it('stats=none: list payload without stats, no stats RPC', async () => {
    const db = makeRouteFake();
    mocks.aduContext.mockResolvedValue({
      context: { workspaceId: 'ws-1', supabase: db },
    });
    const res = await GET(
      getRequest('http://localhost/api/tenant/ws1/auto-download-upload?stats=none'),
      getParams(),
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).not.toHaveProperty('stats');
    expect(body.configs).toHaveLength(2);
    expect(body.total).toBe(2);
    expect(db.rpcCalls).toEqual(['adu_hub_list', 'adu_config_counts']);
  });

  it('an unknown stats value behaves like the default', async () => {
    const db = makeRouteFake();
    mocks.aduContext.mockResolvedValue({
      context: { workspaceId: 'ws-1', supabase: db },
    });
    const res = await GET(
      getRequest('http://localhost/api/tenant/ws1/auto-download-upload?stats=bogus'),
      getParams(),
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.configs).toHaveLength(2);
    expect(body.stats).toEqual({ totalPages: 2, activePages: 1, followersGained: 380, totalFollowers: 400, errorPages: 1 });
    expect(db.rpcCalls).toEqual(['adu_hub_list', 'adu_hub_stats', 'adu_config_counts']);
  });

  it('issues list + stats concurrently (F2)', async () => {
    const db = makeRouteFake({ gateRpcs: true });
    mocks.aduContext.mockResolvedValue({
      context: { workspaceId: 'ws-1', supabase: db },
    });
    try {
      const body = await Promise.race([
        GET(
          getRequest('http://localhost/api/tenant/ws1/auto-download-upload'),
          getParams(),
        ).then((res) => res.json()),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error('list + stats ran serially: gate never opened')),
            3000,
          ),
        ),
      ]);
      expect(body.configs).toHaveLength(2);
      expect(body.stats).toEqual({ totalPages: 2, activePages: 1, followersGained: 380, totalFollowers: 400, errorPages: 1 });
    } finally {
      db._stopGate();
    }
  });

  it('issues exactly one grouped-counts RPC for the page (F1)', async () => {
    const db = makeRouteFake();
    mocks.aduContext.mockResolvedValue({
      context: { workspaceId: 'ws-1', supabase: db },
    });
    const res = await GET(
      getRequest('http://localhost/api/tenant/ws1/auto-download-upload'),
      getParams(),
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.configs).toHaveLength(2);
    expect(db.rpcCalls.filter((name) => name === 'adu_config_counts')).toHaveLength(1);
    // The grouped counts land on the views: pipeline 2, published 1,
    // publishedToday 1 of a 2/day quota.
    expect(body.configs[0].pendingCount).toBe(2);
    expect(body.configs[0].postedCount).toBe(1);
    expect(body.configs[0].pendingToday).toBe(1);
  });

  it('missing list RPC returns migrationMissing', async () => {
    const db = makeRouteFake({ listError: { message: 'not found', code: 'PGRST202' } });
    mocks.aduContext.mockResolvedValue({
      context: { workspaceId: 'ws-1', supabase: db },
    });
    const res = await GET(
      getRequest('http://localhost/api/tenant/ws1/auto-download-upload'),
      getParams(),
    );
    const body = await res.json();
    expect(body).toEqual({ configs: [], total: 0, page: 1, migrationMissing: true });
  });

  it('a stats failure on the default path stays logged-and-zero (existing behaviour)', async () => {
    const db = makeRouteFake({ statsError: { message: 'boom', code: 'XX000' } });
    mocks.aduContext.mockResolvedValue({
      context: { workspaceId: 'ws-1', supabase: db },
    });
    const res = await GET(
      getRequest('http://localhost/api/tenant/ws1/auto-download-upload'),
      getParams(),
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.configs).toHaveLength(2);
    expect(body.stats).toEqual({ totalPages: 2, followersGained: 0, totalFollowers: 0, activePages: 0, errorPages: 0 });
  });

  it('stats=only fails loud on a stats error', async () => {
    const db = makeRouteFake({ statsError: { message: 'boom', code: 'XX000' } });
    mocks.aduContext.mockResolvedValue({
      context: { workspaceId: 'ws-1', supabase: db },
    });
    const res = await GET(
      getRequest('http://localhost/api/tenant/ws1/auto-download-upload?stats=only'),
      getParams(),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to load pages.' });
  });

  it('stats=only with a missing RPC returns migrationMissing and zero stats', async () => {
    const db = makeRouteFake({ statsError: { message: 'not found', code: 'PGRST202' } });
    mocks.aduContext.mockResolvedValue({
      context: { workspaceId: 'ws-1', supabase: db },
    });
    const res = await GET(
      getRequest('http://localhost/api/tenant/ws1/auto-download-upload?stats=only'),
      getParams(),
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toEqual({
      stats: { totalPages: 0, followersGained: 0, totalFollowers: 0, activePages: 0, errorPages: 0 },
      migrationMissing: true,
    });
  });
});

/**
 * ADU add POST — re-add starts fresh (spec 307). Runs the REAL
 * createOne (with the REAL wipe helper) against an in-memory
 * Supabase stand-in, so the re-add is proven end to end at the
 * route boundary:
 *
 * - a disconnected page with pre-fix leftovers (stale config +
 *   queued reels + published job history) is wiped first, then
 *   created brand-new — with the OLD follower baseline, the
 *   refreshed current count, and the old config's analytics seeded
 *   (decisions 1, 2, 3, e);
 * - a fresh add is unchanged;
 * - a still-configured ACTIVE page, or a PAUSED page, is never
 *   wiped — the create still fails with "already configured";
 * - a wipe failure fails loud and creates nothing.
 *
 * The context is admin, so the cap gate and the usage register are
 * skipped (admins never register) and the tests exercise createOne
 * purely. The adu_configs insert enforces the real unique index on
 * destination_id (23505), and deletes can be made to fail via
 * `failDeletesOn` so a wipe failure is provable.
 */
describe('ADU add POST — re-add starts fresh (spec 307)', () => {
  type PostRow = Record<string, unknown>;

  class PostFakeQuery {
    private filters: Array<(row: PostRow) => boolean> = [];
    private mode: 'single' | 'maybeSingle' | 'many' = 'many';

    constructor(
      private readonly table: PostRow[],
      private readonly op: 'select' | 'insert' | 'delete' | 'upsert' | 'update',
      private readonly payload: PostRow | PostRow[] | null,
      private readonly tableName: string,
      private readonly hooks: {
        failDeletesOn: Set<string>;
        idSeq: () => string;
        // Spec 308: fail the Nth select on `destinations` (1-based).
        // Lets one test prove the re-read after a restore fails loud
        // (load = 1, ensure's load = 2, re-read = 3).
        failDestinationSelectAt: number | null;
        destinationSelectCount: number;
      },
    ) {}

    select(): this {
      return this;
    }

    eq(key: string, value: unknown): this {
      this.filters.push((row) => row[key] === value);
      return this;
    }

    in(key: string, values: unknown[]): this {
      this.filters.push((row) => values.includes(row[key]));
      return this;
    }

    maybeSingle(): this {
      this.mode = 'maybeSingle';
      return this;
    }

    single(): this {
      this.mode = 'single';
      return this;
    }

    private matches(row: PostRow): boolean {
      return this.filters.every((filter) => filter(row));
    }

    private run(): { data: unknown; error: { code: string } | null } {
      if (this.op === 'upsert') {
        // Spec 308: ensureAduDestination upserts on
        // (account_id, external_destination_id, section) — an
        // existing row is merged in place, a new one is inserted.
        const rows = Array.isArray(this.payload) ? this.payload : [this.payload as PostRow];
        const conflictKeys = ['account_id', 'external_destination_id', 'section'];
        const upserted = rows.map((row) => {
          const existing = this.table.find((e) =>
            conflictKeys.every((key) => e[key] === row[key]),
          );
          if (existing) {
            Object.assign(existing, row);
            return { ...existing };
          }
          const fresh: PostRow = { id: this.hooks.idSeq(), ...row };
          this.table.push(fresh);
          return { ...fresh };
        });
        if (this.mode === 'single') return { data: upserted[0] ?? null, error: null };
        return { data: upserted, error: null };
      }
      if (this.op === 'update') {
        const affected = this.table.filter((row) => this.matches(row));
        for (const row of affected) {
          Object.assign(row, this.payload);
        }
        return { data: affected.map((row) => ({ ...row })), error: null };
      }
      if (this.op === 'select' && this.tableName === 'destinations') {
        // Spec 308: the re-read after a restore is a destinations
        // select like any other — failing the Nth one proves the
        // route fails loud instead of seeding from a missing row.
        this.hooks.destinationSelectCount += 1;
        if (
          this.hooks.failDestinationSelectAt !== null &&
          this.hooks.destinationSelectCount === this.hooks.failDestinationSelectAt
        ) {
          return { data: null, error: { code: 'PGRST301' } };
        }
      }
      if (this.op === 'insert') {
        const rows = Array.isArray(this.payload) ? this.payload : [this.payload as PostRow];
        if (this.tableName === 'adu_configs') {
          for (const row of rows) {
            if (
              this.table.some((existing) => existing['destination_id'] === row['destination_id'])
            ) {
              return { data: null, error: { code: '23505' } };
            }
          }
        }
        const inserted = rows.map((row) => {
          const fresh: PostRow = { id: this.hooks.idSeq(), ...row };
          this.table.push(fresh);
          return { ...fresh };
        });
        if (this.mode === 'single') return { data: inserted[0] ?? null, error: null };
        return { data: inserted, error: null };
      }
      if (this.op === 'delete') {
        if (this.hooks.failDeletesOn.has(this.tableName)) {
          return { data: null, error: { code: '42501' } };
        }
        const deleted: PostRow[] = [];
        for (let i = this.table.length - 1; i >= 0; i -= 1) {
          if (this.matches(this.table[i] as PostRow)) {
            deleted.push({ ...(this.table[i] as PostRow) });
            this.table.splice(i, 1);
          }
        }
        return { data: deleted, error: null };
      }
      const rows = this.table.filter((row) => this.matches(row)).map((row) => ({ ...row }));
      if (this.mode === 'single' || this.mode === 'maybeSingle') {
        return { data: rows[0] ?? null, error: null };
      }
      return { data: rows, error: null };
    }

    then(
      resolve: (value: { data: unknown; error: { code: string } | null }) => unknown,
      reject?: (reason: unknown) => unknown,
    ): Promise<unknown> {
      return Promise.resolve()
        .then(() => this.run())
        .then(resolve, reject);
    }
  }

  function makePostFake() {
    const tables: Record<string, PostRow[]> = {
      destinations: [],
      adu_configs: [],
      adu_posting_jobs: [],
      adu_reels: [],
    };
    let seq = 0;
    const hooks = {
      failDeletesOn: new Set<string>(),
      idSeq: () => `post-fake-${++seq}`,
      failDestinationSelectAt: null as number | null,
      destinationSelectCount: 0,
    };
    const client = {
      from(table: string) {
        const rows = tables[table] ?? (tables[table] = []);
        return {
          select: () => new PostFakeQuery(rows, 'select', null, table, hooks),
          insert: (payload: PostRow | PostRow[]) =>
            new PostFakeQuery(rows, 'insert', payload, table, hooks),
          update: (payload: PostRow) =>
            new PostFakeQuery(rows, 'update', payload, table, hooks),
          upsert: (payload: PostRow | PostRow[]) =>
            new PostFakeQuery(rows, 'upsert', payload, table, hooks),
          delete: () => new PostFakeQuery(rows, 'delete', null, table, hooks),
        };
      },
    };
    return { client: client as unknown as SupabaseClient, tables, hooks };
  }

  const WS_ID = '44444444-4444-4444-8444-444444444444';
  const DEST_ID = '11111111-1111-4111-8111-111111111111';
  const OTHER_DEST_ID = '55555555-5555-4555-8555-555555555555';
  const STALE_CONFIG_ID = '22222222-2222-4222-8222-222222222222';
  const OTHER_CONFIG_ID = '33333333-3333-4333-8333-333333333333';

  function seedDestination(
    tables: Record<string, PostRow[]>,
    overrides: PostRow,
  ) {
    tables['destinations'].push({
      id: DEST_ID,
      workspace_id: WS_ID,
      platform: 'facebook',
      section: 'adu',
      status: 'disconnected',
      account_id: 'acc-1',
      external_destination_id: 'page-1',
      metadata: { starting_followers: 100, current_followers: 150 },
      ...overrides,
    });
  }

  function seedStaleConfig(tables: Record<string, PostRow[]>) {
    tables['adu_configs'].push({
      id: STALE_CONFIG_ID,
      workspace_id: WS_ID,
      destination_id: DEST_ID,
      status: 'active',
      source_platform: 'tiktok',
      source_username: 'oldsource',
      analytics_1d: { views: 10 },
      analytics_7d: { views: 70 },
      analytics_28d: { views: 280 },
      analytics_locations: [{ country: 'PK', views: 5 }],
      analytics_updated_at: '2026-12-01T00:00:00.000Z',
    });
    tables['adu_configs'].push({
      id: OTHER_CONFIG_ID,
      workspace_id: WS_ID,
      destination_id: OTHER_DEST_ID,
      status: 'active',
      source_platform: 'tiktok',
      source_username: 'other',
    });
    tables['adu_posting_jobs'] = [
      { id: 'job-1', config_id: STALE_CONFIG_ID, reel_id: 'reel-1' },
      { id: 'job-2', config_id: STALE_CONFIG_ID, reel_id: 'reel-2' },
      { id: 'job-3', config_id: OTHER_CONFIG_ID, reel_id: 'reel-3' },
    ];
    tables['adu_reels'] = [
      { id: 'reel-1', config_id: STALE_CONFIG_ID },
      { id: 'reel-2', config_id: STALE_CONFIG_ID },
      { id: 'reel-3', config_id: OTHER_CONFIG_ID },
    ];
  }

  function postAddRequest(destinationId: string): NextRequest {
    return new NextRequest('http://localhost/api/tenant/ws1/auto-download-upload', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        destinationId,
        sourcePlatform: 'tiktok',
        sourceUsername: 'newsource',
        timezone: 'Asia/Karachi',
        postsPerDay: 2,
        scheduleType: 'dailyrandom',
      }),
    });
  }

  function mockPostContext(client: SupabaseClient) {
    mocks.aduContext.mockResolvedValue({
      context: { workspaceId: WS_ID, supabase: client, userId: 'user-1', role: 'admin' },
    });
  }

  /**
   * Spec 308: the restore path runs the REAL discovery + ensure
   * functions, so the tests seed a real (encrypted) Facebook
   * account token and stub global fetch to answer for Facebook's
   * Graph API. The account token is the dev fallback key's
   * encryption of 'user-token' — the same key the real decryption
   * path uses under test.
   */
  async function seedAccount(tables: Record<string, PostRow[]>) {
    const encrypted = await encryptToken('user-token', getTokenEncryptionKey());
    tables['social_accounts'] = [
      {
        id: 'acc-1',
        workspace_id: WS_ID,
        platform: 'facebook',
        status: 'active',
        encrypted_access_token: encrypted,
      },
    ];
  }

  function graphPage(overrides: Record<string, unknown> = {}) {
    return {
      id: 'page-1',
      name: 'Test Page',
      category: 'Digital creator',
      tasks: [],
      access_token: 'fresh-page-token',
      followers_count: 180,
      picture: { data: { url: null } },
      ...overrides,
    };
  }

  function stubGraph(pages: unknown[], status = 200) {
    const fetchMock = vi.fn(async () => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => ({ data: pages }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('re-add with pre-fix leftovers wipes them and seeds followers + analytics', async () => {
    const { client, tables } = makePostFake();
    seedDestination(tables, {});
    seedStaleConfig(tables);
    await seedAccount(tables);
    stubGraph([graphPage()]);
    mockPostContext(client);

    const res = await POST(postAddRequest(DEST_ID), getParams());
    const body = await res.json();
    expect(res.status).toBe(201);
    expect(typeof body.id).toBe('string');

    // Exactly one config for the destination — the new one — and the
    // other page's config is untouched.
    const configs = tables['adu_configs'].filter((row) => row['destination_id'] === DEST_ID);
    expect(configs).toHaveLength(1);
    expect(configs[0]?.['id']).not.toBe(STALE_CONFIG_ID);
    expect(configs[0]).toMatchObject({
      source_username: 'newsource',
      status: 'active',
      // Decision (e): the OLD baseline (100) is kept. Spec 308: the
      // re-add now restores via live discovery, so the current count
      // is refreshed from Facebook (180 in the mock) instead of the
      // last known total (150) — followers gained (80) stays visible
      // instead of zeroing.
      starting_followers: 100,
      current_followers: 180,
      // Decision 3: the old config's analytics seed the new row.
      analytics_1d: { views: 10 },
      analytics_7d: { views: 70 },
      analytics_28d: { views: 280 },
      analytics_locations: [{ country: 'PK', views: 5 }],
      analytics_updated_at: '2026-12-01T00:00:00.000Z',
    });
    expect(tables['adu_configs'].map((row) => row['id'])).toContain(OTHER_CONFIG_ID);
    // The stale config's jobs and reels are gone; the other's remain.
    expect(tables['adu_posting_jobs'].map((row) => row['id'])).toEqual(['job-3']);
    expect(tables['adu_reels'].map((row) => row['id'])).toEqual(['reel-3']);
  });

  it('a fresh add seeds the baseline from the destination metadata', async () => {
    const { client, tables } = makePostFake();
    seedDestination(tables, {
      status: 'active',
      metadata: { current_followers: 80 },
    });
    mockPostContext(client);

    const res = await POST(postAddRequest(DEST_ID), getParams());
    expect(res.status).toBe(201);
    const configs = tables['adu_configs'].filter((row) => row['destination_id'] === DEST_ID);
    expect(configs).toHaveLength(1);
    expect(configs[0]).toMatchObject({
      starting_followers: 80,
      current_followers: 80,
    });
    expect(configs[0]?.['analytics_1d']).toBeUndefined();
  });

  it('a fresh add with unknown followers seeds null/null and no stamp (spec 347)', async () => {
    const { client, tables } = makePostFake();
    seedDestination(tables, {
      status: 'active',
      metadata: { starting_followers: null, current_followers: null },
    });
    mockPostContext(client);

    const res = await POST(postAddRequest(DEST_ID), getParams());
    expect(res.status).toBe(201);
    const configs = tables['adu_configs'].filter((row) => row['destination_id'] === DEST_ID);
    expect(configs).toHaveLength(1);
    expect(configs[0]?.['starting_followers']).toBeNull();
    expect(configs[0]?.['current_followers']).toBeNull();
    expect(configs[0]?.['followers_updated_at']).toBeNull();
  });

  it('a fresh add with a real 0 seeds 0/0 and copies the metadata stamp (spec 347)', async () => {
    const { client, tables } = makePostFake();
    seedDestination(tables, {
      status: 'active',
      metadata: {
        starting_followers: 0,
        current_followers: 0,
        followers_updated_at: '2026-12-01T00:00:00.000Z',
      },
    });
    mockPostContext(client);

    const res = await POST(postAddRequest(DEST_ID), getParams());
    expect(res.status).toBe(201);
    const configs = tables['adu_configs'].filter((row) => row['destination_id'] === DEST_ID);
    expect(configs[0]).toMatchObject({
      starting_followers: 0,
      current_followers: 0,
      // Copied from metadata, not stamped fresh: no Facebook check
      // happened on this path.
      followers_updated_at: '2026-12-01T00:00:00.000Z',
    });
  });

  it('a still-configured active page is never wiped — it stays already configured', async () => {
    const { client, tables } = makePostFake();
    seedDestination(tables, { status: 'active' });
    seedStaleConfig(tables);
    mockPostContext(client);

    const res = await POST(postAddRequest(DEST_ID), getParams());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'This page is already configured.' });
    // The live config survives byte-identically — no wipe happened.
    const configs = tables['adu_configs'].filter((row) => row['destination_id'] === DEST_ID);
    expect(configs).toHaveLength(1);
    expect(configs[0]?.['id']).toBe(STALE_CONFIG_ID);
    expect(configs[0]?.['source_username']).toBe('oldsource');
    expect(tables['adu_posting_jobs']).toHaveLength(3);
    expect(tables['adu_reels']).toHaveLength(3);
  });

  it('a paused page is never wiped — it stays already configured', async () => {
    const { client, tables } = makePostFake();
    seedDestination(tables, {
      status: 'disconnected',
      metadata: { starting_followers: 100, current_followers: 150, fb_status: 'paused' },
    });
    seedStaleConfig(tables);
    mockPostContext(client);

    const res = await POST(postAddRequest(DEST_ID), getParams());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'This page is already configured.' });
    const configs = tables['adu_configs'].filter((row) => row['destination_id'] === DEST_ID);
    expect(configs).toHaveLength(1);
    expect(configs[0]?.['id']).toBe(STALE_CONFIG_ID);
    expect(tables['adu_posting_jobs']).toHaveLength(3);
    expect(tables['adu_reels']).toHaveLength(3);
  });

  it('a wipe failure fails loud and creates nothing', async () => {
    const { client, tables, hooks } = makePostFake();
    seedDestination(tables, {});
    seedStaleConfig(tables);
    hooks.failDeletesOn.add('adu_posting_jobs');
    await seedAccount(tables);
    stubGraph([graphPage()]);
    mockPostContext(client);

    const res = await POST(postAddRequest(DEST_ID), getParams());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Could not add this page. Please try again.' });
    // Nothing was created and nothing was wiped: the stale config,
    // its jobs and its reels all survive for a retry.
    expect(tables['adu_configs'].map((row) => row['id'])).toEqual([
      STALE_CONFIG_ID,
      OTHER_CONFIG_ID,
    ]);
    expect(tables['adu_posting_jobs']).toHaveLength(3);
    expect(tables['adu_reels']).toHaveLength(3);
  });
/**
 * ADU add POST — re-add of a disconnected page restores its token
 * (spec 308). The tests below run the REAL restore path end to
 * end: the route calls the real restoreDisconnectedAduDestination,
 * which runs the real discovery (global fetch stubbed to answer
 * for Facebook) and the real ensureAduDestination against the
 * in-memory tables. The dead-page test must FAIL on the pre-fix
 * code (the destination stays disconnected and tokenless while the
 * config is created anyway) and pass with the fix. The stored
 * token is asserted by decrypting it — a placeholder string would
 * not pass.
 */
describe('ADU add POST — re-add restores a disconnected page (spec 308)', () => {
  type PostRow = Record<string, unknown>;

  function postBulkAddRequest(destinationId: string): NextRequest {
    return new NextRequest('http://localhost/api/tenant/ws1/auto-download-upload', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        items: [
          {
            destinationId,
            sourcePlatform: 'tiktok',
            sourceUsername: 'newsource',
          },
        ],
        timezone: 'Asia/Karachi',
        postsPerDay: 2,
        scheduleType: 'dailyrandom',
      }),
    });
  }

  function destinationRow(tables: Record<string, PostRow[]>) {
    return tables['destinations'].find((row) => row['id'] === DEST_ID);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('re-add of a disconnected page ends with a live token + active destination', async () => {
    const { client, tables } = makePostFake();
    seedDestination(tables, {});
    seedStaleConfig(tables);
    await seedAccount(tables);
    stubGraph([graphPage()]);
    mockPostContext(client);

    const res = await POST(postAddRequest(DEST_ID), getParams());
    const body = await res.json();
    expect(res.status).toBe(201);
    expect(typeof body.id).toBe('string');

    // The destination was restored, not just left disconnected:
    // active, fresh encrypted token (decrypts to the live one),
    // current followers refreshed from Facebook (180).
    const dest = destinationRow(tables);
    expect(dest?.['status']).toBe('active');
    const stored = dest?.['encrypted_destination_token'] as string;
    expect(stored).not.toBe('fresh-page-token');
    expect(await decryptToken(stored, getTokenEncryptionKey())).toBe('fresh-page-token');
    expect(
      (dest?.['metadata'] as Record<string, unknown>)['current_followers'],
    ).toBe(180);
    // The config is brand-new (spec 307 wipe) and seeded from the
    // FRESH metadata: old baseline kept, current refreshed.
    const configs = tables['adu_configs'].filter((row) => row['destination_id'] === DEST_ID);
    expect(configs).toHaveLength(1);
    expect(configs[0]?.['id']).not.toBe(STALE_CONFIG_ID);
    expect(configs[0]).toMatchObject({
      source_username: 'newsource',
      status: 'active',
      starting_followers: 100,
      current_followers: 180,
    });
    expect(tables['adu_posting_jobs'].map((row) => row['id'])).toEqual(['job-3']);
    expect(tables['adu_reels'].map((row) => row['id'])).toEqual(['reel-3']);
  });

  it('a dead account token fails loud and creates nothing', async () => {
    const { client, tables } = makePostFake();
    seedDestination(tables, {});
    seedStaleConfig(tables);
    await seedAccount(tables);
    stubGraph([], 401);
    mockPostContext(client);

    const res = await POST(postAddRequest(DEST_ID), getParams());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Failed to query Facebook Graph API.' });
    // Nothing created, nothing wiped, destination untouched — the
    // retry can succeed once the account is reconnected.
    expect(tables['adu_configs'].map((row) => row['id'])).toEqual([
      STALE_CONFIG_ID,
      OTHER_CONFIG_ID,
    ]);
    expect(tables['adu_posting_jobs']).toHaveLength(3);
    expect(tables['adu_reels']).toHaveLength(3);
    expect(destinationRow(tables)?.['status']).toBe('disconnected');
    expect(destinationRow(tables)?.['encrypted_destination_token']).toBeUndefined();
  });

  it('a page the account no longer returns fails loud and creates nothing', async () => {
    const { client, tables } = makePostFake();
    seedDestination(tables, {});
    seedStaleConfig(tables);
    await seedAccount(tables);
    stubGraph([]);
    mockPostContext(client);

    const res = await POST(postAddRequest(DEST_ID), getParams());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'That Facebook page was not found on this account.',
    });
    expect(tables['adu_configs'].map((row) => row['id'])).toEqual([
      STALE_CONFIG_ID,
      OTHER_CONFIG_ID,
    ]);
    expect(destinationRow(tables)?.['status']).toBe('disconnected');
  });

  it('a page that returns no token is refused and creates nothing', async () => {
    const { client, tables } = makePostFake();
    seedDestination(tables, {});
    seedStaleConfig(tables);
    await seedAccount(tables);
    stubGraph([graphPage({ access_token: null })]);
    mockPostContext(client);

    const res = await POST(postAddRequest(DEST_ID), getParams());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error:
        'This page did not return a page token from Facebook and was not added: page-1.',
    });
    expect(tables['adu_configs'].map((row) => row['id'])).toEqual([
      STALE_CONFIG_ID,
      OTHER_CONFIG_ID,
    ]);
    expect(destinationRow(tables)?.['status']).toBe('disconnected');
    expect(destinationRow(tables)?.['encrypted_destination_token']).toBeUndefined();
  });

  it('a connected re-add never calls discovery', async () => {
    const { client, tables } = makePostFake();
    seedDestination(tables, { status: 'active' });
    seedStaleConfig(tables);
    const fetchMock = stubGraph([graphPage()]);
    mockPostContext(client);

    const res = await POST(postAddRequest(DEST_ID), getParams());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'This page is already configured.' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('bulk add restores a disconnected page exactly like the single add', async () => {
    const { client, tables } = makePostFake();
    seedDestination(tables, {});
    seedStaleConfig(tables);
    await seedAccount(tables);
    stubGraph([graphPage()]);
    mockPostContext(client);

    const res = await POST(postBulkAddRequest(DEST_ID), getParams());
    const body = await res.json();
    expect(res.status).toBe(201);
    expect(body.failed).toEqual([]);
    expect(body.created).toHaveLength(1);
    const dest = destinationRow(tables);
    expect(dest?.['status']).toBe('active');
    const stored = dest?.['encrypted_destination_token'] as string;
    expect(await decryptToken(stored, getTokenEncryptionKey())).toBe('fresh-page-token');
    const configs = tables['adu_configs'].filter((row) => row['destination_id'] === DEST_ID);
    expect(configs).toHaveLength(1);
    expect(configs[0]?.['id']).not.toBe(STALE_CONFIG_ID);
  });

  it('a wipe failure after a successful restore leaves the destination restored', async () => {
    const { client, tables, hooks } = makePostFake();
    seedDestination(tables, {});
    seedStaleConfig(tables);
    hooks.failDeletesOn.add('adu_posting_jobs');
    await seedAccount(tables);
    stubGraph([graphPage()]);
    mockPostContext(client);

    const res = await POST(postAddRequest(DEST_ID), getParams());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Could not add this page. Please try again.' });
    // The restore already happened (strictly an improvement: the
    // page is tokened and active again) while the stale config,
    // jobs and reels survive untouched for a retry — and the retry
    // succeeds from there, because the destination is already live.
    const dest = destinationRow(tables);
    expect(dest?.['status']).toBe('active');
    const stored = dest?.['encrypted_destination_token'] as string;
    expect(await decryptToken(stored, getTokenEncryptionKey())).toBe('fresh-page-token');
    expect(tables['adu_configs'].map((row) => row['id'])).toEqual([
      STALE_CONFIG_ID,
      OTHER_CONFIG_ID,
    ]);
    expect(tables['adu_posting_jobs']).toHaveLength(3);
    expect(tables['adu_reels']).toHaveLength(3);
  });

  it('a re-add with no account or page id fails loud and creates nothing', async () => {
    const { client, tables } = makePostFake();
    // A destination row that somehow lost its account / page ids
    // cannot be re-discovered — refuse it instead of guessing.
    seedDestination(tables, { account_id: undefined, external_destination_id: undefined });
    seedStaleConfig(tables);
    await seedAccount(tables);
    stubGraph([graphPage()]);
    mockPostContext(client);

    const res = await POST(postAddRequest(DEST_ID), getParams());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'This page could not be reconnected. Please remove it and add it again from Facebook.',
    });
    expect(tables['adu_configs'].map((row) => row['id'])).toEqual([
      STALE_CONFIG_ID,
      OTHER_CONFIG_ID,
    ]);
    expect(destinationRow(tables)?.['status']).toBe('disconnected');
  });

  it('a re-read failure after a successful restore fails loud and creates nothing', async () => {
    const { client, tables, hooks } = makePostFake();
    seedDestination(tables, {});
    seedStaleConfig(tables);
    await seedAccount(tables);
    stubGraph([graphPage()]);
    // Destinations selects in this flow: the load (1), ensure's
    // load (2), the re-read (3) — failing the third proves the
    // route fails loud instead of seeding from a missing row.
    hooks.failDestinationSelectAt = 3;
    mockPostContext(client);

    const res = await POST(postAddRequest(DEST_ID), getParams());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Could not add this page. Please try again.' });
    // The restore itself happened (the destination is tokened and
    // active, so a retry succeeds from there); nothing was created
    // and the stale config survives for the retry.
    const dest = destinationRow(tables);
    expect(dest?.['status']).toBe('active');
    const stored = dest?.['encrypted_destination_token'] as string;
    expect(await decryptToken(stored, getTokenEncryptionKey())).toBe('fresh-page-token');
    expect(tables['adu_configs'].map((row) => row['id'])).toEqual([
      STALE_CONFIG_ID,
      OTHER_CONFIG_ID,
    ]);
  });
});
});
