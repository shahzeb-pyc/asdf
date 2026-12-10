import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { decryptToken, encryptToken } from '../scripts/repair-adu-disconnected-readd-308.mjs';

/**
 * Repair script coverage (spec 308): the script is a standalone
 * node program, so these tests import the module (its top-level run
 * is guarded to direct execution only) and drive its exported
 * main() against an in-memory Supabase stand-in plus a stubbed
 * Facebook Graph fetch, asserting on the real outcomes: the
 * printed report and the rows the script actually updated. Nothing
 * here stubs the script's own logic — classification, discovery,
 * token crypto, the guarded update, and the concurrent-change
 * report all execute for real.
 */

class ProcessExit extends Error {
  code: number;
  constructor(code: number) {
    super(`process.exit(${code})`);
    this.code = code;
  }
}

type Row = Record<string, unknown>;

const WS_ID = 'd72422d6-0d21-4cd4-9e78-311aed90d56b';
const TEST_KEY = 'ab'.repeat(32);

const harness = vi.hoisted(() => {
  const state = {
    tables: {} as Record<string, Row[]>,
    updateResults: [] as Array<{ data: unknown; error: { message: string } | null }>,
    updatePatches: [] as Array<{ table: string; patch: unknown }>,
  };

  class FakeBuilder {
    table: string;
    private filters: Array<(row: Row) => boolean> = [];
    private isUpdate = false;
    private updatePatch: Row | null = null;
    private maybeSingleMode = false;
    constructor(table: string) {
      this.table = table;
    }
    select(): this {
      return this;
    }
    eq(key: string, value: unknown): this {
      this.filters.push((row) => row[key] === value);
      return this;
    }
    in(key: string, values: unknown[]): this {
      this.filters.push((row) => (values as unknown[]).includes(row[key]));
      return this;
    }
    range(): this {
      return this;
    }
    maybeSingle(): this {
      this.maybeSingleMode = true;
      return this;
    }
    update(patch: Row): this {
      this.isUpdate = true;
      this.updatePatch = patch;
      return this;
    }
    then(
      resolve: (value: { data: unknown; error: { message: string } | null }) => unknown,
      reject?: (reason: unknown) => unknown,
    ): Promise<unknown> {
      const rows = state.tables[this.table] ?? [];
      if (this.isUpdate) {
        state.updatePatches.push({ table: this.table, patch: this.updatePatch });
        const override = state.updateResults.shift();
        if (override) return Promise.resolve(override).then(resolve, reject);
        // The guard matters: the update only matches rows still
        // disconnected, so a concurrent change updates 0 rows.
        const matched = rows.filter((row) => this.filters.every((f) => f(row)));
        for (const row of matched) Object.assign(row, this.updatePatch);
        return Promise.resolve({
          data: matched.map((row) => ({ id: row['id'] })),
          error: null,
        }).then(resolve, reject);
      }
      const matched = rows.filter((row) => this.filters.every((f) => f(row)));
      if (this.maybeSingleMode) {
        return Promise.resolve({ data: matched[0] ?? null, error: null }).then(
          resolve,
          reject,
        );
      }
      return Promise.resolve({ data: matched, error: null }).then(resolve, reject);
    }
  }

  class FakeSupabaseClient {
    from(table: string): FakeBuilder {
      return new FakeBuilder(table);
    }
  }

  return { state, FakeSupabaseClient };
});

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => new harness.FakeSupabaseClient(),
}));

const ENV_VARS = {
  SUPABASE_URL: 'https://fake.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  TOKEN_ENCRYPTION_KEY: TEST_KEY,
};

/** Load a fresh copy of the script module with the given CLI args. */
async function loadMain(argv: string[]): Promise<() => Promise<void>> {
  const savedArgv = process.argv;
  process.argv = ['node', '/fake/repair-adu-disconnected-readd-308.mjs', ...argv];
  try {
    vi.resetModules();
    const mod = await import('../scripts/repair-adu-disconnected-readd-308.mjs');
    return mod.main as () => Promise<void>;
  } finally {
    process.argv = savedArgv;
  }
}

function reportFromLogs(logs: string[]): Record<string, unknown> {
  const json = logs.find((line) => line.startsWith('{'));
  expect(json).toBeDefined();
  return JSON.parse(json as string) as Record<string, unknown>;
}

function graphPage(overrides: Record<string, unknown> = {}) {
  return {
    id: 'fb-page-1',
    name: 'Page One',
    category: 'Digital creator',
    tasks: [],
    access_token: 'fresh-page-token',
    followers_count: 180,
    picture: { data: { url: null } },
    ...overrides,
  };
}

describe('repair-adu-disconnected-readd-308 script', () => {
  const originalEnv = process.env;
  let logs: string[] = [];
  let errors: string[] = [];

  async function seedAccount(tables: Record<string, Row[]>, accountId: string) {
    const encrypted = await encryptToken('user-token', TEST_KEY, 'v1');
    (tables['social_accounts'] ??= []).push({
      id: accountId,
      workspace_id: WS_ID,
      platform: 'facebook',
      status: 'active',
      encrypted_access_token: encrypted,
    });
  }

  function seedDestination(
    tables: Record<string, Row[]>,
    overrides: Row,
  ) {
    (tables['destinations'] ??= []).push({
      id: 'dest-1',
      workspace_id: WS_ID,
      account_id: 'acc-1',
      platform: 'facebook',
      section: 'adu',
      external_destination_id: 'fb-page-1',
      name: 'Page One',
      status: 'disconnected',
      encrypted_destination_token: null,
      metadata: { starting_followers: 100, current_followers: 150 },
      ...overrides,
    });
  }

  function seedConfig(tables: Record<string, Row[]>, destinationId: string) {
    (tables['adu_configs'] ??= []).push({
      id: `cfg-${destinationId}`,
      workspace_id: WS_ID,
      destination_id: destinationId,
      status: 'active',
    });
  }

  function stubGraph(pagesByCall: unknown[][], status = 200) {
    const fetchMock = vi.fn(async () => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => ({ data: pagesByCall.shift() ?? [] }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  beforeEach(() => {
    process.env = { ...originalEnv, ...ENV_VARS };
    harness.state.tables = {
      adu_configs: [],
      destinations: [],
      social_accounts: [],
    };
    harness.state.updateResults = [];
    harness.state.updatePatches = [];
    logs = [];
    errors = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ProcessExit(code ?? 0);
    }) as never);
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('dry run reports the restorable pages and writes nothing', async () => {
    const tables = harness.state.tables;
    await seedAccount(tables, 'acc-1');
    seedDestination(tables, {});
    seedDestination(tables, {
      id: 'dest-2',
      external_destination_id: 'fb-page-2',
      name: 'Page Two',
    });
    seedConfig(tables, 'dest-1');
    seedConfig(tables, 'dest-2');
    stubGraph([[graphPage(), graphPage({ id: 'fb-page-2', name: 'Page Two' })]]);

    const main = await loadMain(['--dry-run']);
    await main();

    const report = reportFromLogs(logs);
    expect(report.examined).toBe(2);
    expect(report.restored).toEqual(['dest-1', 'dest-2']);
    expect(report.failed).toEqual([]);
    expect(report.unrecoverable).toEqual([]);
    // Dry run: no row updates at all, despite two restorable pages.
    expect(harness.state.updatePatches).toHaveLength(0);
    expect(logs.some((l) => l.includes('Dry run complete'))).toBe(true);
    expect(process.exit).not.toHaveBeenCalled();
  });

  it('apply restores with fresh tokens, baseline kept, configs untouched', async () => {
    const tables = harness.state.tables;
    await seedAccount(tables, 'acc-1');
    seedDestination(tables, {});
    seedConfig(tables, 'dest-1');
    stubGraph([[graphPage()]]);

    const main = await loadMain(['--apply']);
    await main();

    const report = reportFromLogs(logs);
    expect(report.restored).toEqual(['dest-1']);
    expect(report.failed).toEqual([]);
    const dest = tables['destinations'][0] as Row;
    expect(dest['status']).toBe('active');
    // The stored token decrypts to exactly the live page token.
    const stored = dest['encrypted_destination_token'] as string;
    expect(stored).not.toBe('fresh-page-token');
    expect(await decryptToken(stored, TEST_KEY)).toBe('fresh-page-token');
    // Baseline kept (100), current refreshed (180) — followers
    // gained stays visible instead of zeroing.
    expect(dest['metadata']).toMatchObject({
      starting_followers: 100,
      current_followers: 180,
    });
    // Only the destination row was written; the config survives
    // byte-identically (a re-add would have wiped it — spec 307).
    expect(harness.state.updatePatches).toHaveLength(1);
    expect(harness.state.updatePatches[0].table).toBe('destinations');
    expect(tables['adu_configs']).toHaveLength(1);
    expect(logs.some((l) => l.includes('Repair complete.'))).toBe(true);
    expect(process.exit).not.toHaveBeenCalled();
  });

  it('apply skips already-active and paused destinations', async () => {
    const tables = harness.state.tables;
    await seedAccount(tables, 'acc-1');
    seedDestination(tables, { id: 'dest-active', status: 'active' });
    seedDestination(tables, {
      id: 'dest-paused',
      metadata: { starting_followers: 100, current_followers: 150, fb_status: 'paused' },
    });
    seedDestination(tables, { id: 'dest-1' });
    seedConfig(tables, 'dest-active');
    seedConfig(tables, 'dest-paused');
    seedConfig(tables, 'dest-1');
    stubGraph([[graphPage()]]);

    const main = await loadMain(['--apply']);
    await main();

    const report = reportFromLogs(logs);
    expect(report.examined).toBe(1);
    expect(report.restored).toEqual(['dest-1']);
    expect(report.skippedActive).toEqual(['dest-active']);
    expect(report.skippedPaused).toEqual(['dest-paused']);
    expect(harness.state.updatePatches).toHaveLength(1);
  });

  it('apply leaves a page the account no longer returns unrecoverable', async () => {
    const tables = harness.state.tables;
    await seedAccount(tables, 'acc-1');
    seedDestination(tables, {});
    seedConfig(tables, 'dest-1');
    stubGraph([[graphPage({ id: 'fb-page-other' })]]);

    const main = await loadMain(['--apply']);
    await main();

    const report = reportFromLogs(logs);
    expect(report.restored).toEqual([]);
    const unrecoverable = report.unrecoverable as Array<{ id: string; reason: string }>;
    expect(unrecoverable).toHaveLength(1);
    expect(unrecoverable[0].id).toBe('dest-1');
    expect(unrecoverable[0].reason).toContain('not returned by Facebook');
    // Untouched and exit 0 — unrecoverable is a data condition,
    // not a script failure.
    expect(tables['destinations'][0]?.['status']).toBe('disconnected');
    expect(harness.state.updatePatches).toHaveLength(0);
    expect(process.exit).not.toHaveBeenCalled();
  });

  it('apply leaves a tokenless page unrecoverable', async () => {
    const tables = harness.state.tables;
    await seedAccount(tables, 'acc-1');
    seedDestination(tables, {});
    seedConfig(tables, 'dest-1');
    stubGraph([[graphPage({ access_token: null })]]);

    const main = await loadMain(['--apply']);
    await main();

    const report = reportFromLogs(logs);
    const unrecoverable = report.unrecoverable as Array<{ id: string; reason: string }>;
    expect(unrecoverable).toHaveLength(1);
    expect(unrecoverable[0].reason).toContain('no page token');
    expect(tables['destinations'][0]?.['status']).toBe('disconnected');
    expect(harness.state.updatePatches).toHaveLength(0);
    expect(process.exit).not.toHaveBeenCalled();
  });

  it('apply marks a dead account token failed and exits 1', async () => {
    const tables = harness.state.tables;
    await seedAccount(tables, 'acc-1');
    seedDestination(tables, {});
    seedConfig(tables, 'dest-1');
    stubGraph([[]], 401);

    const main = await loadMain(['--apply']);
    await expect(main()).rejects.toMatchObject({ code: 1 });
    const report = reportFromLogs(logs);
    const failed = report.failed as Array<{ id: string; error: string }>;
    expect(failed).toHaveLength(1);
    expect(failed[0].id).toBe('dest-1');
    expect(failed[0].error).toContain('Facebook Graph API returned 401');
    expect(tables['destinations'][0]?.['status']).toBe('disconnected');
    expect(harness.state.updatePatches).toHaveLength(0);
  });

  it('apply reports a concurrently-changed row without failing', async () => {
    const tables = harness.state.tables;
    await seedAccount(tables, 'acc-1');
    seedDestination(tables, {});
    seedConfig(tables, 'dest-1');
    stubGraph([[graphPage()]]);
    // The update affects 0 rows: the row changed under the script.
    harness.state.updateResults = [{ data: [], error: null }];

    const main = await loadMain(['--apply']);
    await main();

    const report = reportFromLogs(logs);
    expect(report.changedConcurrently).toEqual(['dest-1']);
    expect(report.restored).toEqual([]);
    expect(process.exit).not.toHaveBeenCalled();
  });

  it('exits 2 when a required environment variable is missing', async () => {
    delete process.env.TOKEN_ENCRYPTION_KEY;
    const main = await loadMain(['--dry-run']);
    await expect(main()).rejects.toMatchObject({ code: 2 });
    expect(errors.some((e) => e.includes('TOKEN_ENCRYPTION_KEY'))).toBe(true);
  });
});
