/**
 * @file account-expiry-propagation.test.ts
 * @description Account-expiry propagation (Facebook Accounts audit,
 * BG1/BG2/BG4): an account flipping to 'expired' flips its 'active'
 * destinations to 'error' and leaves every other destination status
 * alone; the destination-queue gate rejects queueing to an expired
 * account; and the SQL surfaces that cannot run in this environment
 * (the trigger, the slot-claim RPCs) are guarded by assertions on
 * their migration text so an edit that drops the active-only
 * predicate fails here instead of silently in production.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isAccountExpiredForEnqueue,
  type DestinationForEnqueue,
} from '@/lib/publishing/destination-enqueue';
import {
  propagateExpiredAccountDestinations,
  propagateRevokedAccount,
} from '@/lib/publishing/account-expiry-propagation';

const ACCOUNT_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';

function baseDestination(
  overrides: Partial<DestinationForEnqueue> = {}
): DestinationForEnqueue {
  return {
    id: 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
    platform: 'facebook',
    timezone: 'UTC',
    status: 'active',
    // Main's DestinationForEnqueue now requires this field (it was
    // optional on the branch base); production toDestination always
    // sets it (null when absent).
    externalDestinationId: null,
    metadata: null,
    accountId: ACCOUNT_ID,
    accountStatus: 'active',
    accountTokenExpiresAt: '2999-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('isAccountExpiredForEnqueue', () => {
  it('rejects a stored expired status', () => {
    expect(
      isAccountExpiredForEnqueue(baseDestination({ accountStatus: 'expired' }))
    ).toBe(true);
  });

  it('rejects a lapsed token even while the stored status is still active', () => {
    expect(
      isAccountExpiredForEnqueue(
        baseDestination({
          accountStatus: 'active',
          accountTokenExpiresAt: '2020-01-01T00:00:00.000Z',
        })
      )
    ).toBe(true);
  });

  it('allows an active account with a future token expiry', () => {
    expect(isAccountExpiredForEnqueue(baseDestination())).toBe(false);
  });

  it('allows an active account with no token expiry recorded', () => {
    expect(
      isAccountExpiredForEnqueue(
        baseDestination({ accountTokenExpiresAt: null })
      )
    ).toBe(false);
  });

  it('does not trust a destination whose account row cannot be seen', () => {
    expect(
      isAccountExpiredForEnqueue(baseDestination({ accountId: '' }))
    ).toBe(true);
  });
});

describe('propagateExpiredAccountDestinations (legacy SQL path)', () => {
  it('flips active destinations to error and nothing else', async () => {
    type Row = { id: string; account_id: string; status: string };
    const rows: Row[] = [
      { id: 'd-active', account_id: ACCOUNT_ID, status: 'active' },
      { id: 'd-paused', account_id: ACCOUNT_ID, status: 'disconnected' },
      { id: 'd-plain-disconnected', account_id: ACCOUNT_ID, status: 'disconnected' },
      { id: 'd-error', account_id: ACCOUNT_ID, status: 'error' },
      { id: 'd-rate-limited', account_id: ACCOUNT_ID, status: 'rate_limited' },
      { id: 'd-other-account', account_id: 'cccccccc-cccc-4ccc-cccc-cccccccccccc', status: 'active' },
    ];
    const seen: string[] = [];
    const legacy = {
      query: async (sql: string, params: unknown[]) => {
        seen.push(sql);
        // Simulate the UPDATE predicate, not just the call: only
        // rows matching account_id AND status='active' flip.
        const flipped: Array<{ id: string }> = [];
        for (const row of rows) {
          if (row.account_id === params[0] && row.status === 'active') {
            row.status = 'error';
            flipped.push({ id: row.id });
          }
        }
        return flipped;
      },
    };
    const count = await propagateExpiredAccountDestinations(
      legacy as never,
      ACCOUNT_ID
    );
    expect(count).toBe(1);
    expect(rows.find((r) => r.id === 'd-active')?.status).toBe('error');
    expect(rows.find((r) => r.id === 'd-paused')?.status).toBe('disconnected');
    expect(rows.find((r) => r.id === 'd-plain-disconnected')?.status).toBe('disconnected');
    expect(rows.find((r) => r.id === 'd-error')?.status).toBe('error');
    expect(rows.find((r) => r.id === 'd-rate-limited')?.status).toBe('rate_limited');
    expect(rows.find((r) => r.id === 'd-other-account')?.status).toBe('active');
    expect(seen.join('\n')).toContain("status = 'active'");
    expect(seen.join('\n')).toContain("status = 'error'");
    // Re-running is a no-op: the flipped row is no longer active.
    expect(
      await propagateExpiredAccountDestinations(legacy as never, ACCOUNT_ID)
    ).toBe(0);
  });
});

describe('propagateExpiredAccountDestinations (Supabase path)', () => {
  it('updates only active destinations for the account', async () => {
    const calls: Array<{ table: string; filters: Array<[string, unknown]> }> = [];
    const supabase = {
      from: (table: string) => {
        const filters: Array<[string, unknown]> = [];
        calls.push({ table, filters });
        const builder: Record<string, unknown> = {};
        builder.update = () => builder;
        builder.eq = (column: string, value: unknown) => {
          filters.push([column, value]);
          return builder;
        };
        builder.select = () =>
          Promise.resolve({ data: [{ id: 'd-active' }], error: null });
        return builder;
      },
    };
    const count = await propagateExpiredAccountDestinations(
      supabase as never,
      ACCOUNT_ID
    );
    expect(count).toBe(1);
    expect(calls[0]?.table).toBe('destinations');
    expect(calls[0]?.filters).toContainEqual(['account_id', ACCOUNT_ID]);
    expect(calls[0]?.filters).toContainEqual(['status', 'active']);
  });

  it('throws on a database error instead of silently succeeding', async () => {
    const supabase = {
      from: () => {
        const builder: Record<string, unknown> = {};
        builder.update = () => builder;
        builder.eq = () => builder;
        builder.select = () =>
          Promise.resolve({ data: null, error: new Error('boom') });
        return builder;
      },
    };
    await expect(
      propagateExpiredAccountDestinations(supabase as never, ACCOUNT_ID)
    ).rejects.toThrow('boom');
  });
});

describe('SQL surfaces that cannot run in this environment', () => {
  // No Postgres is available in the test environment, so the trigger
  // and slot-claim RPCs cannot be executed here. These assertions
  // guard their migration text instead: an edit that drops the
  // active-only predicate, or the account scoping, fails this test.
  // A live smoke check of the trigger belongs in the migration's
  // prod-application step, not in this suite.
  // Web tests run with cwd = apps/web (two levels below the repo
  // root); fall back to other plausible cwds so the guard still
  // runs when the suite is launched from the repo root.
  const candidates = [
    join(process.cwd(), '..', '..'),
    process.cwd(),
    join(process.cwd(), '..'),
  ];
  const readMigration = (name: string) => {
    const found = candidates.find((root) =>
      existsSync(join(root, 'supabase', 'migrations', name))
    );
    if (!found) throw new Error(`migration not found: ${name}`);
    return readFileSync(join(found, 'supabase', 'migrations', name), 'utf8');
  };

  it('the expiry trigger flips only active destinations of the flipped account', () => {
    const sql = readMigration(
      '20261030120000_account_expiry_propagation_trigger.sql'
    );
    expect(sql).toContain("NEW.status = 'expired'");
    expect(sql).toContain('WHERE account_id = NEW.id');
    expect(sql).toContain("AND status = 'active'");
    expect(sql).toContain("SET status = 'error'");
    expect(sql).toContain('ON public.social_accounts');
  });

  it('the slot-claim RPCs only consider active destinations, so a propagated page cannot claim a slot', () => {
    const sql = readMigration(
      '20261027130000_publisher_driven_posting_times.sql'
    );
    expect(sql).toContain("d.status = 'active'");
  });

  it('the P0-2 slot-claim migration also requires an active owning account', () => {
    const sql = readMigration(
      '20261031030000_slot_claim_require_active_account.sql'
    );
    expect(sql).toContain('claim_posting_slot_item');
    expect(sql).toContain('list_active_facebook_posting_slots');
    // Both functions gate on the owning account, not just the page.
    expect(sql.match(/sa\.status = 'active'/g)?.length).toBeGreaterThanOrEqual(2);
    expect(sql).toContain("v_account_status IS DISTINCT FROM 'active'");
  });
});

describe('isAccountExpiredForEnqueue (revoked, P0-2)', () => {
  it('rejects a revoked account the same way it rejects an expired one', () => {
    expect(
      isAccountExpiredForEnqueue(baseDestination({ accountStatus: 'revoked' }))
    ).toBe(true);
  });
});

describe('propagateRevokedAccount (legacy SQL path)', () => {
  it('flips only active destinations to error and cancels only their queued items', async () => {
    type DestRow = {
      id: string;
      account_id: string;
      status: string;
      metadata: Record<string, unknown> | null;
    };
    type ItemRow = { id: string; destination_id: string; status: string };
    const dests: DestRow[] = [
      // Pre-existing metadata keys must survive the marker stamp
      // (the SQL merges fb_status into metadata, it does not replace
      // the object) — and a null metadata still gets the marker.
      { id: 'd-active', account_id: ACCOUNT_ID, status: 'active', metadata: { keep_me: 'yes' } },
      { id: 'd-null-meta', account_id: ACCOUNT_ID, status: 'active', metadata: null },
      { id: 'd-paused', account_id: ACCOUNT_ID, status: 'disconnected', metadata: { fb_status: 'paused' } },
      { id: 'd-error', account_id: ACCOUNT_ID, status: 'error', metadata: { fb_status: 'checkpoint' } },
      { id: 'd-rate-limited', account_id: ACCOUNT_ID, status: 'rate_limited', metadata: null },
      { id: 'd-other-account', account_id: 'cccccccc-cccc-4ccc-cccc-cccccccccccc', status: 'active', metadata: null },
    ];
    const items: ItemRow[] = [
      { id: 'q-on-flipped', destination_id: 'd-active', status: 'queued' },
      { id: 'q-on-flipped-2', destination_id: 'd-null-meta', status: 'queued' },
      { id: 'q-published', destination_id: 'd-active', status: 'published' },
      { id: 'q-on-paused', destination_id: 'd-paused', status: 'queued' },
      { id: 'q-on-other', destination_id: 'd-other-account', status: 'queued' },
    ];
    const seen: string[] = [];
    const legacy = {
      query: async (sql: string, params: unknown[]) => {
        seen.push(sql);
        if (sql.includes('UPDATE destinations')) {
          // Simulate the UPDATE predicate, not just the call.
          const flipped: Array<{ id: string }> = [];
          for (const row of dests) {
            if (row.account_id === params[0] && row.status === 'active') {
              row.status = 'error';
              // Simulate the metadata merge in the same statement:
              // fb_status is added, every other key is kept.
              row.metadata = { ...(row.metadata ?? {}), fb_status: 'invalid_token' };
              flipped.push({ id: row.id });
            }
          }
          return flipped;
        }
        if (sql.includes('UPDATE queue_items')) {
          const cancelled: Array<{ id: string }> = [];
          const targets = new Set(params[0] as string[]);
          for (const row of items) {
            if (row.status === 'queued' && targets.has(row.destination_id)) {
              row.status = 'cancelled';
              cancelled.push({ id: row.id });
            }
          }
          return cancelled;
        }
        return [];
      },
    };
    const result = await propagateRevokedAccount(legacy as never, ACCOUNT_ID);
    expect(result).toEqual({ destinationsFlipped: 2, itemsCancelled: 2 });
    expect(dests.find((r) => r.id === 'd-active')?.status).toBe('error');
    expect(dests.find((r) => r.id === 'd-null-meta')?.status).toBe('error');
    // Spec 319 §1: every flipped destination carries the reason.
    // This fails on the old code (no marker stamped).
    expect(dests.find((r) => r.id === 'd-active')?.metadata).toEqual({
      keep_me: 'yes',
      fb_status: 'invalid_token',
    });
    expect(dests.find((r) => r.id === 'd-null-meta')?.metadata).toEqual({
      fb_status: 'invalid_token',
    });
    // Untouched destinations keep their marker (or lack of one).
    expect(dests.find((r) => r.id === 'd-paused')?.metadata).toEqual({ fb_status: 'paused' });
    expect(dests.find((r) => r.id === 'd-error')?.metadata).toEqual({ fb_status: 'checkpoint' });
    expect(dests.find((r) => r.id === 'd-rate-limited')?.metadata).toBeNull();
    expect(dests.find((r) => r.id === 'd-paused')?.status).toBe('disconnected');
    expect(dests.find((r) => r.id === 'd-error')?.status).toBe('error');
    expect(dests.find((r) => r.id === 'd-rate-limited')?.status).toBe('rate_limited');
    expect(dests.find((r) => r.id === 'd-other-account')?.status).toBe('active');
    expect(items.find((r) => r.id === 'q-on-flipped')?.status).toBe('cancelled');
    expect(items.find((r) => r.id === 'q-on-flipped-2')?.status).toBe('cancelled');
    expect(items.find((r) => r.id === 'q-published')?.status).toBe('published');
    expect(items.find((r) => r.id === 'q-on-paused')?.status).toBe('queued');
    expect(items.find((r) => r.id === 'q-on-other')?.status).toBe('queued');
    expect(seen.join('\n')).toContain("status = 'error'");
    expect(seen.join('\n')).toContain("status = 'cancelled'");
    // Pin the active-only predicate in the SQL text itself, not just
    // in the mock's simulated behaviour.
    expect(seen.join('\n')).toContain("status = 'active'");
    // Pin the marker stamp in the same statement as the flip — the
    // spec-294 trigger's expression, not a second write.
    expect(seen.join('\n')).toContain('fb_status');
    expect(seen.join('\n')).toContain('"invalid_token"');
    expect(seen.join('\n')).toContain("COALESCE(metadata, '{}'::jsonb)");
    // Re-running is a no-op: nothing is active anymore.
    expect(await propagateRevokedAccount(legacy as never, ACCOUNT_ID)).toEqual({
      destinationsFlipped: 0,
      itemsCancelled: 0,
    });
  });
});

describe('propagateRevokedAccount (Supabase path)', () => {
  function supabaseMock(destRows: Array<{ id: string }>, itemRows: Array<{ id: string }>) {
    const calls: Array<{ table: string; filters: Array<[string, unknown]>; inFilters: Array<[string, unknown[]]> }> = [];
    const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
    const supabase = {
      from: (table: string) => {
        const entry = { table, filters: [] as Array<[string, unknown]>, inFilters: [] as Array<[string, unknown[]]> };
        calls.push(entry);
        const builder: Record<string, unknown> = {};
        builder.update = () => builder;
        builder.eq = (column: string, value: unknown) => {
          entry.filters.push([column, value]);
          return builder;
        };
        builder.in = (column: string, values: unknown[]) => {
          entry.inFilters.push([column, values]);
          return builder;
        };
        builder.select = () =>
          Promise.resolve({
            data: table === 'destinations' ? destRows : itemRows,
            error: null,
          });
        return builder;
      },
      rpc: (fn: string, args: Record<string, unknown>) => {
        rpcCalls.push({ fn, args });
        return Promise.resolve({ data: null, error: null });
      },
    };
    return { supabase, calls, rpcCalls };
  }

  it('updates only active destinations and cancels only their queued items', async () => {
    const { supabase, calls, rpcCalls } = supabaseMock(
      [{ id: 'd-active' }],
      [{ id: 'q-1' }, { id: 'q-2' }]
    );
    const result = await propagateRevokedAccount(supabase as never, ACCOUNT_ID);
    expect(result).toEqual({ destinationsFlipped: 1, itemsCancelled: 2 });
    expect(calls[0]?.table).toBe('destinations');
    expect(calls[0]?.filters).toContainEqual(['account_id', ACCOUNT_ID]);
    expect(calls[0]?.filters).toContainEqual(['status', 'active']);
    expect(calls[1]?.table).toBe('queue_items');
    expect(calls[1]?.filters).toContainEqual(['status', 'queued']);
    expect(calls[1]?.inFilters).toContainEqual([ 'destination_id', ['d-active'] ]);
    // Spec 319 §1: every flipped destination is stamped invalid_token
    // via the single-statement marker RPC, before the queue cancel.
    // This fails on the old code (no RPC call at all).
    expect(rpcCalls).toEqual([
      {
        fn: 'apply_destination_fb_status_marker',
        args: { p_destination_id: 'd-active', p_marker: 'invalid_token' },
      },
    ]);
  });

  it('stamps one marker per flipped destination', async () => {
    const { supabase, rpcCalls } = supabaseMock(
      [{ id: 'd-one' }, { id: 'd-two' }],
      []
    );
    await propagateRevokedAccount(supabase as never, ACCOUNT_ID);
    expect(rpcCalls).toEqual([
      {
        fn: 'apply_destination_fb_status_marker',
        args: { p_destination_id: 'd-one', p_marker: 'invalid_token' },
      },
      {
        fn: 'apply_destination_fb_status_marker',
        args: { p_destination_id: 'd-two', p_marker: 'invalid_token' },
      },
    ]);
  });

  it('throws on a database error instead of silently succeeding', async () => {
    const supabase = {
      from: () => {
        const builder: Record<string, unknown> = {};
        builder.update = () => builder;
        builder.eq = () => builder;
        builder.select = () =>
          Promise.resolve({ data: null, error: new Error('boom') });
        return builder;
      },
    };
    await expect(
      propagateRevokedAccount(supabase as never, ACCOUNT_ID)
    ).rejects.toThrow('boom');
  });

  it('throws when the marker RPC fails instead of leaving a marker-less error row', async () => {
    const supabase = {
      from: () => {
        const builder: Record<string, unknown> = {};
        builder.update = () => builder;
        builder.eq = () => builder;
        builder.select = () =>
          Promise.resolve({ data: [{ id: 'd-active' }], error: null });
        return builder;
      },
      rpc: () =>
        Promise.resolve({ data: null, error: new Error('rpc boom') }),
    };
    await expect(
      propagateRevokedAccount(supabase as never, ACCOUNT_ID)
    ).rejects.toThrow('rpc boom');
  });

  it('touches no queue items when no destination flips', async () => {
    const { supabase, calls, rpcCalls } = supabaseMock([], []);
    const result = await propagateRevokedAccount(supabase as never, ACCOUNT_ID);
    expect(result).toEqual({ destinationsFlipped: 0, itemsCancelled: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.table).toBe('destinations');
    expect(rpcCalls).toEqual([]);
  });
});
