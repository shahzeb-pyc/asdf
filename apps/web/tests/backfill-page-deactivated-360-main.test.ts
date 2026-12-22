import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Spec 360 backfill main() coverage: drive the real script against
 * in-memory PostgREST-shaped fakes + a stubbed Graph /me/accounts,
 * asserting the dry-run writes nothing and --apply restores exactly
 * the proven-healthy rows, parks the dead page, and leaves the
 * unproven sibling alone. Classification/planning logic executes
 * for real; only Supabase transport and Graph are faked.
 */

const KEY_HEX = '00'.repeat(32);
const MSG = 'This Page access token belongs to a Page that is not accessible';

type Row = Record<string, unknown>;

async function encryptToken(plain: string): Promise<string> {
  const keyBytes = new Uint8Array(32);
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, [
    'encrypt',
  ]);
  const iv = new Uint8Array(12).fill(7);
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(plain)
  );
  const hex = (b: Uint8Array) =>
    [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `v1:${hex(iv)}:${hex(new Uint8Array(cipher))}`;
}

function makeTables(encrypted: string): Record<string, Row[]> {
  return {
    publish_logs: [
      {
        destination_id: 'dest-dead',
        response_code: 190,
        response_message: MSG,
        created_at: '2026-12-20T10:13:00.000Z',
      },
    ],
    adu_posting_jobs: [
      {
        config_id: 'cfg-dead',
        last_error_code: '190',
        last_error_message: MSG,
        updated_at: '2026-12-20T10:14:00.000Z',
      },
    ],
    mirrors: [
      {
        id: 'mir-1',
        workspace_id: 'ws1',
        target_external_id: '849',
        status: 'error',
        fb_status: 'invalid_token',
        fb_rate_limited_at: null,
        last_error: MSG,
        updated_at: '2026-12-20T10:15:00.000Z',
      },
    ],
    destinations: [
      {
        id: 'dest-dead',
        workspace_id: 'ws1',
        account_id: 'acc1',
        platform: 'facebook',
        external_destination_id: '849',
        name: 'Dead Page',
        section: 'schedule',
        status: 'error',
        metadata: { fb_status: 'invalid_token' },
      },
      {
        id: 'dest-sib1',
        workspace_id: 'ws1',
        account_id: 'acc1',
        platform: 'facebook',
        external_destination_id: '201',
        name: 'Sibling One',
        section: 'schedule',
        status: 'error',
        metadata: { fb_status: 'invalid_token', category: 'News' },
      },
      {
        id: 'dest-sib2',
        workspace_id: 'ws1',
        account_id: 'acc1',
        platform: 'facebook',
        external_destination_id: '202',
        name: 'Sibling Two',
        section: 'adu',
        status: 'error',
        metadata: { fb_status: 'invalid_token' },
      },
      {
        id: 'dest-gone',
        workspace_id: 'ws1',
        account_id: 'acc1',
        platform: 'facebook',
        external_destination_id: '203',
        name: 'Unproven',
        section: 'schedule',
        status: 'error',
        metadata: { fb_status: 'invalid_token' },
      },
    ],
    social_accounts: [
      {
        id: 'acc1',
        workspace_id: 'ws1',
        display_name: 'Profile 184',
        status: 'expired',
        encrypted_access_token: encrypted,
      },
    ],
    adu_configs: [
      { id: 'cfg-dead', destination_id: 'dest-dead', status: 'invalid_token', rate_limited_at: null },
      { id: 'cfg-sib', destination_id: 'dest-sib2', status: 'invalid_token', rate_limited_at: null },
    ],
  };
}

class FakeBuilder {
  table: string;
  tables: Record<string, Row[]>;
  filters: Array<(r: Row) => boolean> = [];
  patch: Row | null = null;
  rangeFrom = 0;
  rangeTo = Number.MAX_SAFE_INTEGER;
  constructor(table: string, tables: Record<string, Row[]>) {
    this.table = table;
    this.tables = tables;
  }
  select(): this {
    return this;
  }
  eq(col: string, val: unknown): this {
    this.filters.push((r) => r[col] === val);
    return this;
  }
  is(col: string, val: unknown): this {
    this.filters.push((r) => (r[col] ?? null) === val);
    return this;
  }
  in(col: string, vals: unknown[]): this {
    this.filters.push((r) => vals.includes(r[col]));
    return this;
  }
  ilike(col: string, pattern: string): this {
    const needle = pattern.replaceAll('%', '').toLowerCase();
    this.filters.push((r) => String(r[col] ?? '').toLowerCase().includes(needle));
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
    this.patch = patch;
    return this;
  }
  matched(): Row[] {
    return this.tables[this.table].filter((r) => this.filters.every((f) => f(r)));
  }
  then(
    resolve: (v: { data: Row[]; error: null }) => unknown,
    reject: (e: unknown) => unknown
  ): Promise<unknown> {
    try {
      let rows = this.matched();
      if (this.patch) {
        for (const row of rows) Object.assign(row, this.patch);
        rows = rows.map((r) => ({ id: r.id }));
      } else {
        rows = rows.slice(this.rangeFrom, this.rangeTo + 1).map((r) => ({ ...r }));
      }
      return Promise.resolve(resolve({ data: rows, error: null }));
    } catch (err) {
      return Promise.resolve(reject(err));
    }
  }
}

const harness = vi.hoisted(() => ({
  tables: {} as Record<string, Array<Record<string, unknown>>>,
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (table: string) => new FakeBuilder(table, harness.tables),
  }),
}));

async function loadScript(apply: boolean) {
  vi.resetModules();
  process.argv = apply ? ['node', 'script', '--apply'] : ['node', 'script'];
  return import('../scripts/backfill-page-deactivated-360.mjs');
}

describe('backfill-page-deactivated-360 main (spec 360)', () => {
  const originalArgv = process.argv;
  const originalFetch = globalThis.fetch;
  let logs: string[] = [];

  beforeEach(async () => {
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
    process.env.TOKEN_ENCRYPTION_KEY = KEY_HEX;
    delete process.env.TOKEN_ENCRYPTION_KEYS_PREVIOUS;
    harness.tables = makeTables(await encryptToken('account-token'));
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          { id: '201', name: 'Sibling One', access_token: 'page-token-1' },
          { id: '202', name: 'Sibling Two', access_token: 'page-token-2' },
        ],
      }),
    })) as never;
  });

  afterEach(() => {
    process.argv = originalArgv;
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function report(): Record<string, never> {
    const json = logs.find((l) => l.trimStart().startsWith('{'));
    expect(json).toBeDefined();
    return JSON.parse(json as string);
  }

  it('dry-run prints the exact population and writes nothing', async () => {
    const script = await loadScript(false);
    await script.main();
    const r = report() as unknown as {
      population: Record<string, number>;
      before: Record<string, number>;
      after: Record<string, number>;
      restoredAccounts: string[];
      restoredDestinations: string[];
      parkedDestinations: string[];
      unprovenDestinations: string[];
    };
    expect(r.population).toEqual({
      publishLogRows: 1,
      aduJobRows: 1,
      mirrorRows: 1,
      deadDestinations: 1,
      accounts: 1,
    });
    expect(r.before).toEqual({
      expiredAccounts: 1,
      errorInvalidDestinations: 4,
      invalidConfigs: 2,
    });
    expect(r.restoredAccounts).toEqual(['acc1']);
    expect(r.restoredDestinations.sort()).toEqual(['dest-sib1', 'dest-sib2']);
    expect(r.parkedDestinations).toEqual(['dest-dead']);
    expect(r.unprovenDestinations).toEqual(['dest-gone']);
    expect(r.after.expiredAccounts).toBe(0);
    // Nothing actually written.
    expect(harness.tables.social_accounts[0].status).toBe('expired');
    expect(harness.tables.destinations.every((d) => d.status === 'error')).toBe(true);
  });

  it('--apply restores proven rows, parks the dead page, leaves unproven alone', async () => {
    const script = await loadScript(true);
    await script.main();
    const byId = (table: string, id: string) =>
      harness.tables[table].find((r) => r.id === id) as Row;
    expect(byId('social_accounts', 'acc1').status).toBe('active');
    expect(byId('destinations', 'dest-sib1').status).toBe('active');
    expect(byId('destinations', 'dest-sib1').metadata).toEqual({ category: 'News' });
    expect(byId('destinations', 'dest-sib2').status).toBe('active');
    const dead = byId('destinations', 'dest-dead');
    expect(dead.status).toBe('rate_limited');
    expect(dead.metadata).toEqual({
      fb_status: 'page_not_accessible',
      rate_limited_at: '2026-12-20T10:13:00.000Z',
    });
    expect(byId('destinations', 'dest-gone').status).toBe('error');
    expect(byId('adu_configs', 'cfg-sib').status).toBe('active');
    const cfgDead = byId('adu_configs', 'cfg-dead');
    expect(cfgDead.status).toBe('page_not_accessible');
    expect(cfgDead.rate_limited_at).toBe('2026-12-20T10:13:00.000Z');
    const mirror = byId('mirrors', 'mir-1');
    expect(mirror.fb_status).toBe('page_not_accessible');
    expect(mirror.fb_rate_limited_at).toBe('2026-12-20T10:15:00.000Z');
    const r = report() as unknown as { after: Record<string, number> };
    expect(r.after).toEqual({
      expiredAccounts: 0,
      errorInvalidDestinations: 1,
      invalidConfigs: 0,
    });
  });

  it('second --apply run is a no-op (idempotent)', async () => {
    const script = await loadScript(true);
    await script.main();
    logs = [];
    await script.main();
    const r = report() as unknown as {
      restoredAccounts: string[];
      restoredDestinations: string[];
      parkedDestinations: string[];
      after: Record<string, number>;
    };
    expect(r.restoredAccounts).toEqual([]);
    expect(r.restoredDestinations).toEqual([]);
    expect(r.parkedDestinations).toEqual([]);
    expect(r.after.expiredAccounts).toBe(0);
  });

  it('decryptToken: legacy payload, retired key, and loud failures', async () => {
    const script = await loadScript(false);
    const encrypted = await encryptToken('secret-token');
    const [, iv, cipher] = encrypted.split(':');
    await expect(script.decryptToken(`${iv}:${cipher}`, KEY_HEX)).resolves.toBe(
      'secret-token'
    );
    await expect(
      script.decryptToken(`v0:${iv}:${cipher}`, '11'.repeat(32), { v0: KEY_HEX })
    ).resolves.toBe('secret-token');
    await expect(script.decryptToken(`v9:${iv}:${cipher}`, KEY_HEX)).rejects.toThrow(
      'no key available'
    );
    await expect(script.decryptToken('garbage', KEY_HEX)).rejects.toThrow(
      'Invalid encrypted token payload'
    );
    await expect(script.decryptToken(encrypted, 'short')).rejects.toThrow('256 bits');
  });

  it('Graph paging is followed when proving the account token', async () => {
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        json: async () =>
          calls === 1
            ? {
                data: [{ id: '201', access_token: 't1' }],
                paging: { next: 'https://graph.facebook.com/v26.0/me/accounts?after=x' },
              }
            : { data: [{ id: '202', access_token: 't2' }] },
      };
    }) as never;
    const script = await loadScript(false);
    await script.main();
    expect(calls).toBe(2);
    const r = report() as unknown as { restoredDestinations: string[] };
    expect(r.restoredDestinations.sort()).toEqual(['dest-sib1', 'dest-sib2']);
  });

  it('unproven account token restores nothing for that account', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 401,
      json: async () => ({}),
    })) as never;
    const script = await loadScript(true);
    await script.main();
    expect(harness.tables.social_accounts[0].status).toBe('expired');
    expect(harness.tables.destinations.every((d) => d.status === 'error')).toBe(true);
    const r = report() as unknown as { unprovenAccounts: string[] };
    expect(r.unprovenAccounts).toEqual(['acc1']);
  });
});
