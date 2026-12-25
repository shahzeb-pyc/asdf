/**
 * Spec 361 — account session check: probe classification plumbing,
 * immediate-probe throttle, and backfill counts. Fake Supabase +
 * injected fetch, real token encryption, no real Graph calls.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptToken, InternalError } from '@fbuploadpro/contracts';
import {
  probeFacebookSession,
  probeSessionAfterCheckpoint,
  resetSessionCheckThrottleForTests,
  runFacebookSessionCheckBackfill,
  SESSION_CHECK_THROTTLE_MS,
} from './account-session-check.js';

const MASTER_KEY =
  'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

type Row = Record<string, unknown>;

function mockResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

class FakeBuilder {
  private filters: Array<(r: Row) => boolean> = [];
  private rangeFrom: number | null = null;
  private rangeTo: number | null = null;
  private updatePatch: Row | null = null;

  constructor(private rows: Row[]) {}

  select(): this {
    return this;
  }
  eq(col: string, val: unknown): this {
    this.filters.push((r) => r[col] === val);
    return this;
  }
  order(): this {
    return this;
  }
  range(from: number, to: number): this {
    this.rangeFrom = from;
    this.rangeTo = to;
    return this;
  }
  update(patch: Row): this {
    this.updatePatch = patch;
    return this;
  }
  then(
    resolve: (value: { data: Row[] | null; error: unknown }) => void
  ): void {
    let matched = this.rows.filter((r) =>
      this.filters.every((f) => f(r))
    );
    if (this.updatePatch) {
      for (const row of matched) Object.assign(row, this.updatePatch);
      resolve({ data: matched, error: null });
      return;
    }
    if (this.rangeFrom !== null && this.rangeTo !== null) {
      matched = matched.slice(this.rangeFrom, this.rangeTo + 1);
    }
    resolve({ data: matched, error: null });
  }
}

function fakeClient(rows: Row[]): never {
  return { from: () => new FakeBuilder(rows) } as never;
}

async function seed(rows: Row[], id: string, token: string): Promise<Row> {
  const row: Row = {
    id,
    external_account_id: `fb-${id}`,
    encrypted_access_token: await encryptToken(token, MASTER_KEY),
    platform: 'facebook',
    status: 'active',
  };
  rows.push(row);
  return row;
}

beforeEach(() => {
  resetSessionCheckThrottleForTests();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

describe('probeFacebookSession (spec 361)', () => {
  it('probes /me/accounts and reports alive on 2xx', async () => {
    const seen: string[] = [];
    const result = await probeFacebookSession('tok', (async (url: string) => {
      seen.push(url);
      return mockResponse(200, { data: [{ id: '1' }] });
    }) as never);
    expect(result.verdict).toBe('session_alive');
    expect(seen[0]).toContain('/me/accounts?fields=id&limit=1');
  });

  it('checkpoint error body is session_dead with code/subcode captured', async () => {
    const result = await probeFacebookSession('tok', (async () =>
      mockResponse(400, {
        error: { code: 190, error_subcode: 464, message: 'checkpoint' },
      })) as never);
    expect(result).toEqual({
      verdict: 'session_dead',
      httpStatus: 400,
      code: 190,
      subcode: 464,
    });
  });

  it('5xx, rate-limit and network failures are inconclusive, never dead', async () => {
    for (const fetchImpl of [
      async () => mockResponse(500, {}),
      async () =>
        mockResponse(400, { error: { code: 613, message: 'rate' } }),
      async () => {
        throw new InternalError('network down');
      },
    ]) {
      const result = await probeFacebookSession('tok', fetchImpl as never);
      expect(result.verdict).toBe('inconclusive');
    }
  });
});

describe('probeSessionAfterCheckpoint throttle (spec 361)', () => {
  it('probes once per account per window, then again after it', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return mockResponse(200, { data: [] });
    }) as never;
    const t0 = 1_000_000;
    expect(
      await probeSessionAfterCheckpoint('acct-1', 'tok', {
        fetchImpl,
        now: () => t0,
      })
    ).not.toBeNull();
    expect(
      await probeSessionAfterCheckpoint('acct-1', 'tok', {
        fetchImpl,
        now: () => t0 + 60_000,
      })
    ).toBeNull();
    expect(calls).toBe(1);
    // A different account is not throttled by the first.
    expect(
      await probeSessionAfterCheckpoint('acct-2', 'tok', {
        fetchImpl,
        now: () => t0 + 60_000,
      })
    ).not.toBeNull();
    expect(
      await probeSessionAfterCheckpoint('acct-1', 'tok', {
        fetchImpl,
        now: () => t0 + SESSION_CHECK_THROTTLE_MS,
      })
    ).not.toBeNull();
    expect(calls).toBe(3);
  });
});

describe('runFacebookSessionCheckBackfill (spec 361)', () => {
  async function fixture() {
    const rows: Row[] = [];
    const alive = await seed(rows, 'alive', 'alive-token');
    const dead = await seed(rows, 'dead', 'dead-token');
    const flaky = await seed(rows, 'flaky', 'flaky-token');
    const fetchImpl = (async (url: string) => {
      if (url.includes('dead-token')) {
        return mockResponse(400, {
          error: { code: 190, error_subcode: 459, message: 'checkpoint' },
        });
      }
      if (url.includes('flaky-token')) return mockResponse(503, {});
      return mockResponse(200, { data: [] });
    }) as never;
    return { rows, alive, dead, flaky, fetchImpl };
  }

  it('dry run counts would-flip and writes nothing', async () => {
    const { rows, dead, fetchImpl } = await fixture();
    const result = await runFacebookSessionCheckBackfill(
      fakeClient(rows),
      MASTER_KEY,
      { dryRun: true, runId: 'run-dry' },
      { fetchImpl }
    );
    expect(result).toEqual({
      dryRun: true,
      checked: 3,
      flipped: 1,
      stayed: 1,
      inconclusive: 1,
      failed: 0,
    });
    expect(dead.status).toBe('active');
  });

  it('live run flips only the dead session; re-run is idempotent', async () => {
    const { rows, alive, dead, flaky, fetchImpl } = await fixture();
    const result = await runFacebookSessionCheckBackfill(
      fakeClient(rows),
      MASTER_KEY,
      { dryRun: false, runId: 'run-live' },
      { fetchImpl }
    );
    expect(result.flipped).toBe(1);
    expect(dead.status).toBe('expired');
    expect(alive.status).toBe('active');
    expect(flaky.status).toBe('active');

    const again = await runFacebookSessionCheckBackfill(
      fakeClient(rows),
      MASTER_KEY,
      { dryRun: false, runId: 'run-live-2' },
      { fetchImpl }
    );
    expect(again.checked).toBe(2);
    expect(again.flipped).toBe(0);
  });
});
