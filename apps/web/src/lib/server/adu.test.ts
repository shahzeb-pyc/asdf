import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  aduDestinationKeysForCap,
  ensureAduDestination,
  registerAduConfigUsage,
  releaseAduConfigUsage,
  restoreDisconnectedAduDestination,
  stripAduDestinationOnRemove,
  wipeAduConfigData,
  type AduContext,
  type AduDiscoveredGraphPage,
} from './adu';
import {
  decryptToken,
  encryptToken,
  getTokenEncryptionKey,
} from '@fbuploadpro/contracts';
import {
  assertFeatureAddWithinCap,
  getEntitlement,
  getUsageCount,
  SubscriptionGateError,
} from '@/lib/billing/entitlement';

/**
 * Plan-check B1 — Threads Auto Download must register its cap unit.
 *
 * Before this fix, the Threads ADU route cap-checked at add but never
 * called registerUsage, and its DELETE never released — so a user
 * could add unlimited Threads ADU configs. These tests run the REAL
 * entitlement engine (registerUsage / assertFeatureAddWithinCap /
 * releaseUsageForFeature) against an in-memory Supabase stand-in, so
 * they prove the behaviour end to end at the adu.ts boundary:
 * a Threads config consumes one Threads unit, deleting it frees it,
 * at-cap blocks the add, and the add-gate and the register agree on
 * the destination key (external_destination_id ?? id).
 *
 * Fake pattern follows usage-publish-now.test.ts: filters AND
 * together, a duplicate (user, platform, destination_key) insert
 * fails with 23505 like the real unique index, and a delete
 * followed by .select() returns the deleted rows (what
 * releaseUsageForFeature reads).
 */
type Row = Record<string, unknown>;

const billingClientHolder: { client: SupabaseClient | null } = { client: null };

vi.mock('@/lib/billing/route-helpers', () => ({
  getBillingAdminClient: () => billingClientHolder.client,
}));

class FakeQuery {
  private filters: Array<(row: Row) => boolean> = [];
  private limitCount: number | null = null;
  private mode: 'single' | 'maybeSingle' | 'many' = 'many';
  private head = false;
  private selectCalled = false;
  private upsertOpts: { onConflict?: string } | undefined = undefined;

  constructor(
    private readonly table: Row[],
    private readonly op: 'select' | 'insert' | 'update' | 'delete' | 'upsert',
    private readonly payload: Row | Row[] | null,
    private readonly idSeq: () => string,
    private readonly tableName: string,
    private readonly hooks?: {
      ops?: Array<{ table: string; op: string }>;
      failOn?: ((table: string, op: string) => boolean) | null;
    }
  ) {}

  select(_cols?: string, opts?: { count?: string; head?: boolean }): this {
    this.selectCalled = true;
    if (opts?.head) this.head = true;
    return this;
  }

  insert(): this {
    return this;
  }

  update(): this {
    return this;
  }

  delete(): this {
    return this;
  }

  upsert(opts?: { onConflict?: string }): this {
    this.upsertOpts = opts;
    return this;
  }

  eq(key: string, value: unknown): this {
    this.filters.push((row) => row[key] === value);
    return this;
  }

  neq(key: string, value: unknown): this {
    this.filters.push((row) => row[key] !== value);
    return this;
  }

  in(key: string, values: unknown[]): this {
    this.filters.push((row) => values.includes(row[key]));
    return this;
  }

  is(key: string, value: unknown): this {
    this.filters.push((row) => row[key] === value);
    return this;
  }

  lte(key: string, value: string): this {
    this.filters.push((row) => typeof row[key] === 'string' && (row[key] as string) <= value);
    return this;
  }

  gt(key: string, value: string): this {
    this.filters.push((row) => typeof row[key] === 'string' && (row[key] as string) > value);
    return this;
  }

  order(): this {
    return this;
  }

  limit(count: number): this {
    this.limitCount = count;
    return this;
  }

  single(): this {
    this.mode = 'single';
    return this;
  }

  maybeSingle(): this {
    this.mode = 'maybeSingle';
    return this;
  }

  private matches(row: Row): boolean {
    return this.filters.every((filter) => filter(row));
  }

  private run(): { data: unknown; error: { code: string } | null; count?: number } {
    // Spec 307: the ops log proves the wipe's delete order, and
    // failOn injects a database error at one step so a test can
    // prove a half-wipe fails loud instead of reading as done.
    this.hooks?.ops?.push({ table: this.tableName, op: this.op });
    if (this.hooks?.failOn?.(this.tableName, this.op)) {
      return { data: null, error: { code: '42501' } };
    }
    if (this.op === 'upsert') {
      const rows = Array.isArray(this.payload) ? this.payload : [this.payload as Row];
      const conflictCols = (this.upsertOpts?.onConflict ?? '')
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean);
      const upserted: Row[] = [];
      for (const row of rows) {
        const existing =
          conflictCols.length > 0
            ? this.table.find((candidate) =>
                conflictCols.every((col) => candidate[col] === row[col]),
              )
            : undefined;
        if (existing) {
          Object.assign(existing, row);
          upserted.push({ ...existing });
        } else {
          const fresh: Row = { id: this.idSeq(), ...row };
          this.table.push(fresh);
          upserted.push({ ...fresh });
        }
      }
      if (this.mode === 'single') return { data: upserted[0] ?? null, error: null };
      if (this.mode === 'maybeSingle') return { data: upserted[0] ?? null, error: null };
      return { data: upserted, error: null };
    }
    if (this.op === 'insert') {
      const rows = Array.isArray(this.payload) ? this.payload : [this.payload as Row];
      for (const row of rows) {
        if (this.tableName === 'subscription_usage') {
          // Spec 174 PR 2B: the fake unique index mirrors the real
          // one — (user, platform, section, key).
          const clash = this.table.some(
            (existing) =>
              existing['user_id'] === row['user_id'] &&
              existing['platform'] === row['platform'] &&
              existing['section'] === row['section'] &&
              existing['destination_key'] === row['destination_key']
          );
          if (clash) return { data: null, error: { code: '23505' } };
        }
      }
      const inserted = rows.map((row) => {
        const fresh: Row = { id: this.idSeq(), ...row };
        this.table.push(fresh);
        return { ...fresh };
      });
      return { data: inserted, error: null };
    }
    if (this.op === 'update') {
      const patch = this.payload as Row;
      const updated: Row[] = [];
      for (const row of this.table) {
        if (this.matches(row)) {
          Object.assign(row, patch);
          updated.push({ ...row });
        }
      }
      return { data: this.selectCalled ? updated : [], error: null };
    }
    if (this.op === 'delete') {
      const deleted: Row[] = [];
      for (let i = this.table.length - 1; i >= 0; i -= 1) {
        if (this.matches(this.table[i] as Row)) {
          deleted.push({ ...(this.table[i] as Row) });
          this.table.splice(i, 1);
        }
      }
      return { data: this.selectCalled ? deleted : [], error: null };
    }
    let rows = this.table.filter((row) => this.matches(row)).map((row) => ({ ...row }));
    const count = rows.length;
    if (this.limitCount !== null) rows = rows.slice(0, this.limitCount);
    if (this.head) return { data: [], error: null, count };
    if (this.mode === 'single') return { data: rows[0] ?? null, error: null };
    if (this.mode === 'maybeSingle') return { data: rows[0] ?? null, error: null };
    return { data: rows, error: null, count };
  }

  then(
    resolve: (value: { data: unknown; error: { code: string } | null; count?: number }) => unknown,
    reject?: (reason: unknown) => unknown
  ): Promise<unknown> {
    return Promise.resolve()
      .then(() => this.run())
      .then(resolve, reject);
  }
}

/**
 * Plan-check C2 fix-up — the `get_entitlement` RPC answer,
 * computed straight from the fixture tables the way the SQL
 * function does (active period window, per-platform counts with
 * the disconnected exclusion and the legacy publish-now
 * exclusion, ever-paid flag). A real implementation against the
 * tables, not a canned success — a broken RPC still fails the
 * parity tests.
 */
const RPC_PLATFORMS = ['facebook', 'instagram', 'threads', 'x', 'tiktok', 'youtube'] as const;
const RPC_LEGACY_FEATURES = ['publish-now', 'instagram-publish-now', 'threads-publish-now'];

function computeEntitlementRpc(
  tables: Record<string, Row[]>,
  userId: string,
  nowIso: string
): Row {
  const periods = (tables['subscription_periods'] ?? []).filter(
    (row) => row['user_id'] === userId
  );
  const sortedActive = periods
    .filter(
      (row) =>
        row['superseded_at'] === null &&
        typeof row['starts_at'] === 'string' &&
        (row['starts_at'] as string) <= nowIso &&
        typeof row['ends_at'] === 'string' &&
        (row['ends_at'] as string) > nowIso
    )
    .sort((a, b) => String(b['ends_at']).localeCompare(String(a['ends_at'])));
  const active: Row | null = sortedActive.length > 0 ? sortedActive[0] : null;
  const workspaceIds = new Set(
    (tables['workspaces'] ?? [])
      .filter((row) => row['owner_id'] === userId)
      .map((row) => row['id'] as string)
  );
  const disconnectedByPlatform = new Map<string, Set<string>>();
  for (const dest of tables['destinations'] ?? []) {
    if (
      dest['status'] === 'disconnected' &&
      workspaceIds.has(dest['workspace_id'] as string) &&
      (RPC_PLATFORMS as readonly string[]).includes(dest['platform'] as string)
    ) {
      const set = disconnectedByPlatform.get(dest['platform'] as string) ?? new Set<string>();
      set.add(dest['id'] as string);
      disconnectedByPlatform.set(dest['platform'] as string, set);
    }
  }
  const usage: Row = {};
  for (const platform of RPC_PLATFORMS) {
    usage[platform] = (tables['subscription_usage'] ?? []).filter(
      (row) =>
        row['user_id'] === userId &&
        row['platform'] === platform &&
        !RPC_LEGACY_FEATURES.includes(row['feature'] as string) &&
        !(
          typeof row['destination_id'] === 'string' &&
          (disconnectedByPlatform.get(platform) ?? new Set<string>()).has(
            row['destination_id'] as string
          )
        )
    ).length;
  }
  return {
    period: active ? { ...active } : null,
    usage,
    has_prior_period: periods.length > 0,
  };
}

function makeClient() {
  const tables: Record<string, Row[]> = {
    subscription_periods: [],
    subscription_usage: [],
    destinations: [],
    workspaces: [{ id: 'ws-1', owner_id: 'user-1' }],
    adu_configs: [],
    subscription_payments: [],
    seller_commissions: [],
  };
  let seq = 0;
  const idSeq = () => `fake-${++seq}`;
  // Spec 307: shared hooks for the wipe tests — `ops` records every
  // query in order (proves the wipe's delete order), `failOn` makes
  // one step fail (proves a half-wipe fails loud).
  const ops: Array<{ table: string; op: string }> = [];
  const hooks: {
    ops: Array<{ table: string; op: string }>;
    failOn: ((table: string, op: string) => boolean) | null;
  } = { ops, failOn: null };
  const client = {
    from(table: string) {
      const rows = tables[table] ?? (tables[table] = []);
      return {
        select: (cols?: string, opts?: { count?: string; head?: boolean }) =>
          new FakeQuery(rows, 'select', null, idSeq, table, hooks).select(cols, opts),
        insert: (payload: Row | Row[]) => new FakeQuery(rows, 'insert', payload, idSeq, table, hooks),
        update: (payload: Row) => new FakeQuery(rows, 'update', payload, idSeq, table, hooks),
        delete: () => new FakeQuery(rows, 'delete', null, idSeq, table, hooks),
        upsert: (payload: Row | Row[], opts?: { onConflict?: string }) =>
          new FakeQuery(rows, 'upsert', payload, idSeq, table, hooks).upsert(opts),
      };
    },
    rpc(fn: string, args: { p_user_id: string; p_now: string }) {
      if (fn !== 'get_entitlement') {
        return Promise.resolve({ data: null, error: { message: `unknown function ${fn}` } });
      }
      return Promise.resolve({
        data: computeEntitlementRpc(tables, args.p_user_id, args.p_now),
        error: null,
      });
    },
  };
  return { client: client as unknown as SupabaseClient, tables, ops, hooks };
}

const DAY = 86_400_000;

function seedActivePeriod(tables: Record<string, Row[]>, threadsCount: number) {
  const now = Date.now();
  tables['subscription_periods'].push({
    id: 'period-1',
    user_id: 'user-1',
    facebook_count: 0,
    instagram_count: 0,
    threads_count: threadsCount,
    x_count: 0,
    tiktok_count: 0,
    youtube_count: 0,
    starts_at: new Date(now - 10 * DAY).toISOString(),
    ends_at: new Date(now + 20 * DAY).toISOString(),
    superseded_at: null,
  });
}

function seedThreadsDestination(
  tables: Record<string, Row[]>,
  id: string,
  externalId: string | null
) {
  tables['destinations'].push({
    id,
    workspace_id: 'ws-1',
    platform: 'threads',
    external_destination_id: externalId,
    status: 'active',
  });
}

function seedConfig(tables: Record<string, Row[]>, configId: string, destinationId: string) {
  tables['adu_configs'].push({ id: configId, workspace_id: 'ws-1', destination_id: destinationId });
}

function makeCtx(client: SupabaseClient, role = 'user'): AduContext {
  return { workspaceId: 'ws-1', supabase: client, userId: 'user-1', role };
}

describe('Threads ADU cap registration (plan-check B1)', () => {
  beforeEach(() => {
    billingClientHolder.client = null;
  });

  it('the cap key for a Threads destination is its external id', async () => {
    const { client, tables } = makeClient();
    seedThreadsDestination(tables, 'dest-1', 'threads-acct-1');
    seedThreadsDestination(tables, 'dest-2', null);
    const keys = await aduDestinationKeysForCap(client, 'ws-1', 'threads', [
      'dest-1',
      'dest-2',
    ]);
    // Order follows the row order returned by the query; both keys
    // must be present and the null-external destination falls back
    // to its row id.
    expect(keys).toHaveLength(2);
    expect(keys).toContain('threads-acct-1');
    expect(keys).toContain('dest-2');
  });

  it('registering a Threads ADU config consumes one Threads unit', async () => {
    const { client, tables } = makeClient();
    billingClientHolder.client = client;
    seedActivePeriod(tables, 2);
    seedThreadsDestination(tables, 'dest-1', 'threads-acct-1');
    seedConfig(tables, 'config-1', 'dest-1');

    const reg = await registerAduConfigUsage(makeCtx(client), 'threads', 'dest-1', 'config-1');
    expect(reg.ok).toBe(true);
    expect(tables['subscription_usage']).toHaveLength(1);
    expect(tables['subscription_usage'][0]).toMatchObject({
      user_id: 'user-1',
      platform: 'threads',
      destination_key: 'threads-acct-1',
      feature: 'auto-download-upload',
      // Spec 174 PR 2B: the row carries the section its feature maps to.
      section: 'adu',
      destination_id: 'dest-1',
    });
    expect(await getUsageCount(client, 'user-1', 'threads')).toBe(1);
    // The config survives: registration succeeded, so no rollback.
    expect(tables['adu_configs']).toHaveLength(1);
  });

  it('the add-gate sees the registered unit under the same key', async () => {
    const { client, tables } = makeClient();
    billingClientHolder.client = client;
    seedActivePeriod(tables, 1);
    seedThreadsDestination(tables, 'dest-1', 'threads-acct-1');
    seedThreadsDestination(tables, 'dest-2', 'threads-acct-2');
    seedConfig(tables, 'config-1', 'dest-1');

    // Before registering, the gate sees 0 used and the new key fits.
    const keys = await aduDestinationKeysForCap(client, 'ws-1', 'threads', ['dest-1']);
    const before = await assertFeatureAddWithinCap(client, 'user-1', 'threads', keys, 'adu');
    expect(before).toMatchObject({ allowed: 1, used: 0, newCount: 1 });

    await registerAduConfigUsage(makeCtx(client), 'threads', 'dest-1', 'config-1');

    // After registering, the SAME key is already used (newCount 0,
    // so re-adding it passes), while a different key is now at cap.
    // Plan-check C1 (rework): the register above wrote a usage
    // row, so these gates read raw and pass the result in — the
    // hard-rule shape (a gate after a write must see the write).
    // Reading raw here is also what the gates' default does.
    const fresh = await getEntitlement(client, 'user-1');
    const same = await assertFeatureAddWithinCap(
      client,
      'user-1',
      'threads',
      keys,
      'adu',
      undefined,
      fresh
    );
    expect(same).toMatchObject({ allowed: 1, used: 1, newCount: 0 });
    const otherKeys = await aduDestinationKeysForCap(client, 'ws-1', 'threads', ['dest-2']);
    await expect(
      assertFeatureAddWithinCap(client, 'user-1', 'threads', otherKeys, 'adu', undefined, fresh)
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_CAP_REACHED' });
  });

  it('at cap, registering fails with SUBSCRIPTION_CAP_REACHED and rolls the config back', async () => {
    const { client, tables } = makeClient();
    billingClientHolder.client = client;
    seedActivePeriod(tables, 1);
    seedThreadsDestination(tables, 'dest-1', 'threads-acct-1');
    seedThreadsDestination(tables, 'dest-2', 'threads-acct-2');
    seedConfig(tables, 'config-1', 'dest-1');
    seedConfig(tables, 'config-2', 'dest-2');

    expect(
      await registerAduConfigUsage(makeCtx(client), 'threads', 'dest-1', 'config-1')
    ).toEqual({ ok: true });
    const reg = await registerAduConfigUsage(makeCtx(client), 'threads', 'dest-2', 'config-2');
    expect(reg.ok).toBe(false);
    if (reg.ok) throw new Error('expected the at-cap registration to fail');
    expect(reg.error).toBeInstanceOf(SubscriptionGateError);
    expect((reg.error as SubscriptionGateError).code).toBe('SUBSCRIPTION_CAP_REACHED');
    // Only the first unit counts, and the second config was rolled
    // back (deleted) — a config can never exist without its unit.
    expect(tables['subscription_usage']).toHaveLength(1);
    expect(await getUsageCount(client, 'user-1', 'threads')).toBe(1);
    expect(tables['adu_configs'].map((row) => row['id'])).toEqual(['config-1']);
  });

  it('a free user cannot register: the gate refuses and the config is rolled back', async () => {
    const { client, tables } = makeClient();
    billingClientHolder.client = client;
    // No period seeded: Free user, never paid.
    seedThreadsDestination(tables, 'dest-1', 'threads-acct-1');
    seedConfig(tables, 'config-1', 'dest-1');

    const reg = await registerAduConfigUsage(makeCtx(client), 'threads', 'dest-1', 'config-1');
    expect(reg.ok).toBe(false);
    if (reg.ok) throw new Error('expected the free-user registration to fail');
    expect((reg.error as SubscriptionGateError).code).toBe('SUBSCRIPTION_REQUIRED');
    expect(tables['subscription_usage']).toHaveLength(0);
    expect(tables['adu_configs']).toHaveLength(0);
  });

  it('deleting a Threads ADU config frees its unit', async () => {
    const { client, tables } = makeClient();
    billingClientHolder.client = client;
    seedActivePeriod(tables, 1);
    seedThreadsDestination(tables, 'dest-1', 'threads-acct-1');
    seedConfig(tables, 'config-1', 'dest-1');

    await registerAduConfigUsage(makeCtx(client), 'threads', 'dest-1', 'config-1');
    expect(await getUsageCount(client, 'user-1', 'threads')).toBe(1);

    await releaseAduConfigUsage(makeCtx(client), 'threads', 'dest-1');
    expect(tables['subscription_usage']).toHaveLength(0);
    expect(await getUsageCount(client, 'user-1', 'threads')).toBe(0);

    // The freed unit is usable again: a different destination
    // registers cleanly at the same cap of 1.
    seedThreadsDestination(tables, 'dest-2', 'threads-acct-2');
    seedConfig(tables, 'config-2', 'dest-2');
    const reg = await registerAduConfigUsage(makeCtx(client), 'threads', 'dest-2', 'config-2');
    expect(reg.ok).toBe(true);
    expect(await getUsageCount(client, 'user-1', 'threads')).toBe(1);
  });

  it('release keeps the row when another feature still uses the destination', async () => {
    const { client, tables } = makeClient();
    billingClientHolder.client = client;
    seedActivePeriod(tables, 1);
    seedThreadsDestination(tables, 'dest-1', 'threads-acct-1');
    // The destination was registered first by queueing, not by ADU.
    tables['subscription_usage'].push({
      id: 'usage-queue',
      user_id: 'user-1',
      platform: 'threads',
      destination_key: 'threads-acct-1',
      feature: 'destination-queue',
      // Spec 174 PR 2B: a queue row lives in section 'schedule', so
      // the ADU release (section 'adu') must not touch it.
      section: 'schedule',
      destination_id: 'dest-1',
    });

    await releaseAduConfigUsage(makeCtx(client), 'threads', 'dest-1');
    expect(tables['subscription_usage']).toHaveLength(1);
    expect(tables['subscription_usage'][0]?.['feature']).toBe('destination-queue');
  });

  it('admins never register usage', async () => {
    const { client, tables } = makeClient();
    billingClientHolder.client = client;
    seedActivePeriod(tables, 1);
    seedThreadsDestination(tables, 'dest-1', 'threads-acct-1');
    seedConfig(tables, 'config-1', 'dest-1');

    const reg = await registerAduConfigUsage(makeCtx(client, 'admin'), 'threads', 'dest-1', 'config-1');
    expect(reg.ok).toBe(true);
    expect(tables['subscription_usage']).toHaveLength(0);
    expect(tables['adu_configs']).toHaveLength(1);
  });
});

/**
 * ADU re-add starts fresh (spec 307). Runs the REAL wipe/strip
 * helpers and the REAL ensureAduDestination against the same
 * in-memory Supabase stand-in as the B1 tests above, so they prove
 * the behaviour at the adu.ts boundary:
 *
 * - the wipe deletes published job history, queued reels, then the
 *   config — in that order — and nothing else, returning the wiped
 *   config's analytics so a re-add can seed the new row;
 * - a step that errors fails loud and stops, never reading as done;
 * - the removal strip disconnects the destination and drops its
 *   token + working data, never its followers or analytics;
 * - re-adding a disconnected page keeps the OLD follower baseline
 *   and refreshes the current count, so followers gained stays
 *   visible instead of zeroing (decision e).
 */
describe('ADU re-add starts fresh (spec 307)', () => {
  function seedConfigWithAnalytics(
    tables: Record<string, Row[]>,
    configId: string,
    destinationId: string,
  ) {
    tables['adu_configs'].push({
      id: configId,
      workspace_id: 'ws-1',
      destination_id: destinationId,
      status: 'active',
      analytics_1d: { views: 10 },
      analytics_7d: { views: 70 },
      analytics_28d: { views: 280 },
      analytics_locations: [{ country: 'PK', views: 5 }],
      analytics_updated_at: '2026-12-01T00:00:00.000Z',
    });
  }

  function seedWipeTables(tables: Record<string, Row[]>) {
    seedConfigWithAnalytics(tables, 'config-1', 'dest-1');
    seedConfigWithAnalytics(tables, 'config-2', 'dest-2');
    tables['adu_posting_jobs'] = [
      { id: 'job-1', config_id: 'config-1', reel_id: 'reel-1' },
      { id: 'job-2', config_id: 'config-1', reel_id: 'reel-2' },
      { id: 'job-3', config_id: 'config-2', reel_id: 'reel-3' },
    ];
    tables['adu_reels'] = [
      { id: 'reel-1', config_id: 'config-1' },
      { id: 'reel-2', config_id: 'config-1' },
      { id: 'reel-3', config_id: 'config-2' },
    ];
  }

  it('wipe deletes jobs, then reels, then the config — and nothing else', async () => {
    const { client, tables, ops } = makeClient();
    seedWipeTables(tables);

    const wiped = await wipeAduConfigData(client, 'ws-1', 'config-1');
    expect(wiped).toEqual({
      ok: true,
      preserved: {
        analytics1d: { views: 10 },
        analytics7d: { views: 70 },
        analytics28d: { views: 280 },
        analyticsLocations: [{ country: 'PK', views: 5 }],
        analyticsUpdatedAt: '2026-12-01T00:00:00.000Z',
      },
    });
    expect(tables['adu_configs'].map((row) => row['id'])).toEqual(['config-2']);
    expect(tables['adu_posting_jobs'].map((row) => row['id'])).toEqual(['job-3']);
    expect(tables['adu_reels'].map((row) => row['id'])).toEqual(['reel-3']);
    // Delete order is the dependency order: jobs, then reels, then config.
    const deletes = ops.filter((op) => op.op === 'delete').map((op) => op.table);
    expect(deletes).toEqual(['adu_posting_jobs', 'adu_reels', 'adu_configs']);
  });

  it('wiping a config that is already gone is a success with nothing preserved', async () => {
    const { client, tables } = makeClient();
    seedConfigWithAnalytics(tables, 'config-2', 'dest-2');

    const wiped = await wipeAduConfigData(client, 'ws-1', 'config-1');
    expect(wiped).toEqual({ ok: true, preserved: null });
    expect(tables['adu_configs']).toHaveLength(1);
  });

  it('a failing jobs delete fails loud and stops before the reels', async () => {
    const { client, tables, hooks } = makeClient();
    seedWipeTables(tables);
    hooks.failOn = (table, op) => table === 'adu_posting_jobs' && op === 'delete';

    const wiped = await wipeAduConfigData(client, 'ws-1', 'config-1');
    expect(wiped).toEqual({ ok: false });
    // Nothing was wiped: the config, its reels and its jobs all
    // survive, so the removal can be retried instead of reading as
    // half-done.
    expect(tables['adu_configs']).toHaveLength(2);
    expect(tables['adu_reels']).toHaveLength(3);
    expect(tables['adu_posting_jobs']).toHaveLength(3);
  });

  it('a failing reels delete fails loud and keeps the config', async () => {
    const { client, tables, hooks } = makeClient();
    seedWipeTables(tables);
    hooks.failOn = (table, op) => table === 'adu_reels' && op === 'delete';

    const wiped = await wipeAduConfigData(client, 'ws-1', 'config-1');
    expect(wiped).toEqual({ ok: false });
    // The jobs are already gone (they delete first), but the config
    // and its reels survive — a retry wipes the rest, so the page is
    // never left half-removed without an error.
    expect(tables['adu_posting_jobs'].map((row) => row['id'])).toEqual(['job-3']);
    expect(tables['adu_reels']).toHaveLength(3);
    expect(tables['adu_configs']).toHaveLength(2);
  });

  it('a failing config delete fails loud and keeps the config', async () => {
    const { client, tables, hooks } = makeClient();
    seedWipeTables(tables);
    hooks.failOn = (table, op) => table === 'adu_configs' && op === 'delete';

    const wiped = await wipeAduConfigData(client, 'ws-1', 'config-1');
    expect(wiped).toEqual({ ok: false });
    expect(tables['adu_posting_jobs'].map((row) => row['id'])).toEqual(['job-3']);
    expect(tables['adu_reels'].map((row) => row['id'])).toEqual(['reel-3']);
    expect(tables['adu_configs']).toHaveLength(2);
  });

  it('strip disconnects the destination and drops working data, never followers or analytics', async () => {
    const { client, tables } = makeClient();
    tables['destinations'].push({
      id: 'dest-1',
      workspace_id: 'ws-1',
      platform: 'facebook',
      section: 'adu',
      status: 'active',
      encrypted_destination_token: 'enc-token',
      timezone: 'Asia/Karachi',
      metadata: {
        category: 'Digital creator',
        fb_status: 'invalid_token',
        rate_limited_at: '2026-12-01T00:00:00.000Z',
        tasks: ['task-1'],
        starting_followers: 100,
        current_followers: 150,
        followers_updated_at: '2026-12-05T00:00:00.000Z',
        analytics_updated_at: '2026-12-05T00:00:00.000Z',
      },
    });

    const stripped = await stripAduDestinationOnRemove(client, 'ws-1', 'dest-1');
    expect(stripped).toEqual({ ok: true });
    const row = tables['destinations'][0] as Row;
    expect(row['status']).toBe('disconnected');
    expect(row['encrypted_destination_token']).toBeNull();
    expect(row['timezone']).toBe('UTC');
    expect(row['metadata']).toEqual({
      category: 'Digital creator',
      starting_followers: 100,
      current_followers: 150,
      followers_updated_at: '2026-12-05T00:00:00.000Z',
      analytics_updated_at: '2026-12-05T00:00:00.000Z',
    });
  });

  it('stripping a destination that is already gone is a success', async () => {
    const { client, tables } = makeClient();
    const stripped = await stripAduDestinationOnRemove(client, 'ws-1', 'dest-1');
    expect(stripped).toEqual({ ok: true });
    expect(tables['destinations']).toHaveLength(0);
  });

  it('a failing strip fails loud', async () => {
    const { client, tables, hooks } = makeClient();
    tables['destinations'].push({
      id: 'dest-1',
      workspace_id: 'ws-1',
      platform: 'facebook',
      section: 'adu',
      status: 'active',
      metadata: { starting_followers: 100, current_followers: 150 },
    });
    hooks.failOn = (table, op) => table === 'destinations' && op === 'update';

    const stripped = await stripAduDestinationOnRemove(client, 'ws-1', 'dest-1');
    expect(stripped).toEqual({ ok: false });
    expect((tables['destinations'][0] as Row)['status']).toBe('active');
  });

  function discoveredPage(followers: number | null): AduDiscoveredGraphPage {
    return {
      fbPageId: 'fb-page-109',
      pageName: 'Disconnected ADU Page',
      category: 'Digital creator',
      tasks: [],
      followers,
      profilePictureUrl: null,
      accessToken: 'page-token',
    };
  }

  function seedDestination(
    tables: Record<string, Row[]>,
    overrides: Row,
  ) {
    tables['destinations'].push({
      id: 'dest-1',
      workspace_id: 'ws-1',
      account_id: 'acc-1',
      platform: 'facebook',
      section: 'adu',
      external_destination_id: 'fb-page-109',
      name: 'Disconnected ADU Page',
      ...overrides,
    });
  }

  it('re-adding a disconnected page keeps the old baseline and refreshes the current count', async () => {
    const { client, tables } = makeClient();
    seedDestination(tables, {
      status: 'disconnected',
      metadata: { starting_followers: 100, current_followers: 150 },
    });

    const result = await ensureAduDestination(client, 'ws-1', 'acc-1', discoveredPage(180));
    expect(result).toEqual({ ok: true, destinationId: 'dest-1' });
    const row = tables['destinations'][0] as Row;
    expect(row['status']).toBe('active');
    expect(row['metadata']).toMatchObject({
      starting_followers: 100,
      current_followers: 180,
    });
    // Followers gained stays visible: 180 − 100, not zeroed.
    expect((row['metadata'] as Row)['current_followers']).toBe(180);
  });

  it('re-adding a paused page keeps the baseline and stays disconnected', async () => {
    const { client, tables } = makeClient();
    seedDestination(tables, {
      status: 'disconnected',
      metadata: { starting_followers: 100, current_followers: 150, fb_status: 'paused' },
    });

    const result = await ensureAduDestination(client, 'ws-1', 'acc-1', discoveredPage(180));
    expect(result).toEqual({ ok: true, destinationId: 'dest-1' });
    const row = tables['destinations'][0] as Row;
    expect(row['status']).toBe('disconnected');
    expect(row['metadata']).toMatchObject({
      starting_followers: 100,
      current_followers: 180,
      fb_status: 'paused',
    });
  });

  it('re-adding an active page keeps the baseline (unchanged behaviour)', async () => {
    const { client, tables } = makeClient();
    seedDestination(tables, {
      status: 'active',
      metadata: { starting_followers: 100, current_followers: 150 },
    });

    const result = await ensureAduDestination(client, 'ws-1', 'acc-1', discoveredPage(180));
    expect(result).toEqual({ ok: true, destinationId: 'dest-1' });
    const row = tables['destinations'][0] as Row;
    expect(row['status']).toBe('active');
    expect(row['metadata']).toMatchObject({
      starting_followers: 100,
      current_followers: 180,
    });
  });

  it('a first add with unknown followers seeds null/null and no check stamp (spec 347)', async () => {
    const { client, tables } = makeClient();

    const result = await ensureAduDestination(client, 'ws-1', 'acc-1', discoveredPage(null));
    expect(result.ok).toBe(true);
    const metadata = (tables['destinations'][0] as Row)['metadata'] as Row;
    expect(metadata['starting_followers']).toBeNull();
    expect(metadata['current_followers']).toBeNull();
    expect('followers_updated_at' in metadata).toBe(false);
  });

  it('a first add with a real 0 seeds 0/0 with a check stamp (spec 347)', async () => {
    const { client, tables } = makeClient();

    const result = await ensureAduDestination(client, 'ws-1', 'acc-1', discoveredPage(0));
    expect(result.ok).toBe(true);
    const metadata = (tables['destinations'][0] as Row)['metadata'] as Row;
    expect(metadata['starting_followers']).toBe(0);
    expect(metadata['current_followers']).toBe(0);
    expect(typeof metadata['followers_updated_at']).toBe('string');
  });

  it('re-adding with unknown followers preserves stored baseline, current and stamp (spec 347)', async () => {
    const { client, tables } = makeClient();
    seedDestination(tables, {
      status: 'disconnected',
      metadata: {
        starting_followers: 100,
        current_followers: 150,
        followers_updated_at: '2026-12-01T00:00:00.000Z',
      },
    });

    const result = await ensureAduDestination(client, 'ws-1', 'acc-1', discoveredPage(null));
    expect(result).toEqual({ ok: true, destinationId: 'dest-1' });
    const metadata = (tables['destinations'][0] as Row)['metadata'] as Row;
    expect(metadata['starting_followers']).toBe(100);
    expect(metadata['current_followers']).toBe(150);
    expect(metadata['followers_updated_at']).toBe('2026-12-01T00:00:00.000Z');
  });

  it('no baseline + unknown + stored current seeds the baseline from stored current (spec 347)', async () => {
    const { client, tables } = makeClient();
    seedDestination(tables, {
      status: 'disconnected',
      metadata: { starting_followers: null, current_followers: 150 },
    });

    const result = await ensureAduDestination(client, 'ws-1', 'acc-1', discoveredPage(null));
    expect(result.ok).toBe(true);
    const metadata = (tables['destinations'][0] as Row)['metadata'] as Row;
    expect(metadata['starting_followers']).toBe(150);
    expect(metadata['current_followers']).toBe(150);
  });

  it('re-adding with a known count sets the baseline only when it was unknown (spec 347)', async () => {
    const { client, tables } = makeClient();
    seedDestination(tables, {
      status: 'disconnected',
      metadata: { starting_followers: null, current_followers: null },
    });

    const result = await ensureAduDestination(client, 'ws-1', 'acc-1', discoveredPage(180));
    expect(result.ok).toBe(true);
    const metadata = (tables['destinations'][0] as Row)['metadata'] as Row;
    expect(metadata['starting_followers']).toBe(180);
    expect(metadata['current_followers']).toBe(180);
    expect(typeof metadata['followers_updated_at']).toBe('string');
  });

  it('a first add seeds the baseline from the discovered count', async () => {
    const { client, tables } = makeClient();

    const result = await ensureAduDestination(client, 'ws-1', 'acc-1', discoveredPage(180));
    expect(result.ok).toBe(true);
    expect(tables['destinations']).toHaveLength(1);
    const row = tables['destinations'][0] as Row;
    expect(row['status']).toBe('active');
    expect(row['metadata']).toMatchObject({
      starting_followers: 180,
      current_followers: 180,
    });
  });
});

/**
 * Restoring a disconnected ADU destination through live discovery
 * (spec 308). Runs the REAL restore helper — real discovery (with
 * the global fetch stubbed to answer for Facebook), real
 * decryption, real ensureAduDestination — against the in-memory
 * Supabase stand-in, so the helper is proven end to end at the
 * adu.ts boundary:
 *
 * - a disconnected destination whose page is returned with a
 *   token ends active with that exact token (decrypted and
 *   compared), baseline kept, current refreshed;
 * - a page the account no longer returns, or one returning no
 *   token, is refused and the destination stays disconnected;
 * - a dead account token fails loud and the destination is
 *   untouched.
 */
describe('restoreDisconnectedAduDestination (spec 308)', () => {
  const ACCOUNT_TOKEN = 'user-token';
  const PAGE_TOKEN = 'fresh-page-token';

  async function seedAccount(tables: Record<string, Row[]>) {
    const encrypted = await encryptToken(ACCOUNT_TOKEN, getTokenEncryptionKey());
    tables['social_accounts'] = [
      {
        id: 'acc-1',
        workspace_id: 'ws-1',
        platform: 'facebook',
        status: 'active',
        encrypted_access_token: encrypted,
      },
    ];
  }

  function seedDisconnectedDestination(tables: Record<string, Row[]>) {
    tables['destinations'].push({
      id: 'dest-1',
      workspace_id: 'ws-1',
      account_id: 'acc-1',
      platform: 'facebook',
      section: 'adu',
      external_destination_id: 'fb-page-109',
      name: 'Disconnected ADU Page',
      status: 'disconnected',
      encrypted_destination_token: null,
      metadata: { starting_followers: 100, current_followers: 150 },
    });
  }

  function graphPage(overrides: Record<string, unknown> = {}) {
    return {
      id: 'fb-page-109',
      name: 'Disconnected ADU Page',
      category: 'Digital creator',
      tasks: [],
      access_token: PAGE_TOKEN,
      followers_count: 180,
      picture: { data: { url: null } },
      ...overrides,
    };
  }

  function stubGraph(pages: unknown[], status = 200) {
    vi.stubGlobal(
      'fetch',
      async () => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => ({ data: pages }),
      }),
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('restores a disconnected destination with the live page token', async () => {
    const { client, tables } = makeClient();
    await seedAccount(tables);
    seedDisconnectedDestination(tables);
    stubGraph([graphPage()]);

    const result = await restoreDisconnectedAduDestination(client, 'ws-1', {
      id: 'dest-1',
      account_id: 'acc-1',
      external_destination_id: 'fb-page-109',
    });
    expect(result).toEqual({ ok: true, destinationId: 'dest-1' });

    const row = tables['destinations'][0] as Row;
    expect(row['status']).toBe('active');
    // The stored token decrypts to exactly the token Facebook
    // returned for this page — no stale or placeholder value.
    const stored = row['encrypted_destination_token'] as string;
    expect(stored).not.toBe(PAGE_TOKEN);
    expect(await decryptToken(stored, getTokenEncryptionKey())).toBe(PAGE_TOKEN);
    expect(row['metadata']).toMatchObject({
      starting_followers: 100,
      current_followers: 180,
    });
  });

  it('a Graph page without followers_count restores as unknown, never 0 (spec 347)', async () => {
    const { client, tables } = makeClient();
    await seedAccount(tables);
    seedDisconnectedDestination(tables);
    const page = graphPage();
    delete (page as Record<string, unknown>)['followers_count'];
    stubGraph([page]);

    const result = await restoreDisconnectedAduDestination(client, 'ws-1', {
      id: 'dest-1',
      account_id: 'acc-1',
      external_destination_id: 'fb-page-109',
    });
    expect(result).toEqual({ ok: true, destinationId: 'dest-1' });
    const metadata = (tables['destinations'][0] as Row)['metadata'] as Row;
    // Stored numbers preserved; the unknown reading overwrote
    // nothing and stamped no fresh check time.
    expect(metadata['starting_followers']).toBe(100);
    expect(metadata['current_followers']).toBe(150);
    expect('followers_updated_at' in metadata).toBe(false);
  });

  it('a garbled followers_count restores as unknown, never 0 (spec 347)', async () => {
    const { client, tables } = makeClient();
    await seedAccount(tables);
    seedDisconnectedDestination(tables);
    stubGraph([graphPage({ followers_count: 'many' })]);

    const result = await restoreDisconnectedAduDestination(client, 'ws-1', {
      id: 'dest-1',
      account_id: 'acc-1',
      external_destination_id: 'fb-page-109',
    });
    expect(result).toEqual({ ok: true, destinationId: 'dest-1' });
    const metadata = (tables['destinations'][0] as Row)['metadata'] as Row;
    expect(metadata['starting_followers']).toBe(100);
    expect(metadata['current_followers']).toBe(150);
  });

  it('refuses a page the account no longer returns', async () => {
    const { client, tables } = makeClient();
    await seedAccount(tables);
    seedDisconnectedDestination(tables);
    stubGraph([graphPage({ id: 'fb-page-other', access_token: 'other-token' })]);

    const result = await restoreDisconnectedAduDestination(client, 'ws-1', {
      id: 'dest-1',
      account_id: 'acc-1',
      external_destination_id: 'fb-page-109',
    });
    expect(result).toEqual({
      ok: false,
      error: 'That Facebook page was not found on this account.',
    });
    const row = tables['destinations'][0] as Row;
    expect(row['status']).toBe('disconnected');
    expect(row['encrypted_destination_token']).toBeNull();
  });

  it('refuses a page that returns no token', async () => {
    const { client, tables } = makeClient();
    await seedAccount(tables);
    seedDisconnectedDestination(tables);
    stubGraph([graphPage({ access_token: null })]);

    const result = await restoreDisconnectedAduDestination(client, 'ws-1', {
      id: 'dest-1',
      account_id: 'acc-1',
      external_destination_id: 'fb-page-109',
    });
    expect(result).toEqual({
      ok: false,
      error:
        'This page did not return a page token from Facebook and was not added: fb-page-109.',
    });
    const row = tables['destinations'][0] as Row;
    expect(row['status']).toBe('disconnected');
    expect(row['encrypted_destination_token']).toBeNull();
  });

  it('a dead account token fails loud and the destination is untouched', async () => {
    const { client, tables } = makeClient();
    await seedAccount(tables);
    seedDisconnectedDestination(tables);
    stubGraph([], 401);

    const result = await restoreDisconnectedAduDestination(client, 'ws-1', {
      id: 'dest-1',
      account_id: 'acc-1',
      external_destination_id: 'fb-page-109',
    });
    expect(result).toEqual({ ok: false, error: 'Failed to query Facebook Graph API.' });
    const row = tables['destinations'][0] as Row;
    expect(row['status']).toBe('disconnected');
    expect(row['encrypted_destination_token']).toBeNull();
  });
});
