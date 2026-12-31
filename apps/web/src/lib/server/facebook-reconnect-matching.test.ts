/**
 * Spec 365 — reconnect matching across Meta apps.
 *
 * A reconnect through a different Meta app returns a different
 * app-scoped user id for the same person. The callback must match
 * the existing account by page overlap (page ids are stable across
 * apps) and refresh it — no duplicate row, destinations keep their
 * account and get fresh tokens from the refresh that follows.
 * Ambiguous overlap must never merge the wrong accounts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/auth/clients', () => ({
  getSupabaseAdminClient: vi.fn(() => null),
}));
vi.mock('@/lib/server-analytics', () => ({
  logServerError: vi.fn(),
  trackServerEvent: vi.fn(),
}));

import {
  decideReconnectMatch,
  upsertConnectedFacebookAccount,
} from './facebook-oauth-callback';

const WORKSPACE_ID = 'ws-1';
const OLD_EXT_ID = '122110489881549734';
const NEW_EXT_ID = '122122415559549734';

type Row = Record<string, unknown>;

/** Minimal in-memory PostgREST fake over two tables. */
class FakeQuery {
  private filters: Array<(row: Row) => boolean> = [];
  private mode: 'select' | 'update' | 'delete' | 'upsert' = 'select';
  private payload: Row | null = null;
  private rangeSlice: [number, number] | null = null;
  private limitCount: number | null = null;

  constructor(
    private table: string,
    private store: Record<string, Row[]>,
    private nextId: () => string
  ) {}

  select() {
    return this;
  }
  eq(column: string, value: unknown) {
    this.filters.push((row) => row[column] === value);
    return this;
  }
  in(column: string, values: unknown[]) {
    this.filters.push((row) => values.includes(row[column]));
    return this;
  }
  order() {
    return this;
  }
  range(from: number, to: number) {
    this.rangeSlice = [from, to];
    return this;
  }
  limit(count: number) {
    this.limitCount = count;
    return this;
  }
  update(payload: Row) {
    this.mode = 'update';
    this.payload = payload;
    return this;
  }
  delete() {
    this.mode = 'delete';
    return this;
  }
  upsert(payload: Row) {
    this.mode = 'upsert';
    this.payload = payload;
    return this;
  }

  private matching(): Row[] {
    let rows = (this.store[this.table] ?? []).filter((row) =>
      this.filters.every((f) => f(row))
    );
    if (this.rangeSlice) {
      rows = rows.slice(this.rangeSlice[0], this.rangeSlice[1] + 1);
    }
    if (this.limitCount !== null) rows = rows.slice(0, this.limitCount);
    return rows;
  }

  private execute(): { data: unknown; error: null } {
    if (this.mode === 'update' && this.payload) {
      for (const row of this.matching()) Object.assign(row, this.payload);
      return { data: null, error: null };
    }
    if (this.mode === 'delete') {
      if (this.store.__deleteError) {
        return {
          data: null,
          error: { message: 'delete refused' },
        } as unknown as { data: unknown; error: null };
      }
      const doomed = new Set(this.matching());
      this.store[this.table] = (this.store[this.table] ?? []).filter(
        (row) => !doomed.has(row)
      );
      return { data: null, error: null };
    }
    if (this.mode === 'upsert' && this.payload) {
      const payload = this.payload;
      const existing = (this.store[this.table] ?? []).find(
        (row) =>
          row.workspace_id === payload.workspace_id &&
          row.platform === payload.platform &&
          row.external_account_id === payload.external_account_id
      );
      if (existing) {
        Object.assign(existing, payload);
        return { data: [{ id: existing.id }], error: null };
      }
      const row = { id: this.nextId(), ...payload };
      (this.store[this.table] ??= []).push(row);
      return { data: [{ id: row.id }], error: null };
    }
    return { data: this.matching(), error: null };
  }

  async maybeSingle() {
    const rows = this.matching();
    return { data: rows[0] ?? null, error: null };
  }
  async single() {
    const result = this.execute();
    const rows = result.data as Row[];
    return { data: rows[0] ?? null, error: null };
  }
  then(
    onFulfilled: (value: { data: unknown; error: null }) => unknown,
    onRejected?: (reason: unknown) => unknown
  ) {
    return Promise.resolve(this.execute()).then(onFulfilled, onRejected);
  }
}

function fakeDb(accounts: Row[], destinations: Row[]) {
  const store: Record<string, Row[]> = {
    social_accounts: accounts,
    destinations,
  };
  let counter = 0;
  return {
    store,
    from: (table: string) =>
      new FakeQuery(table, store, () => `new-row-${++counter}`),
  };
}

function accountRow(overrides: Row = {}): Row {
  return {
    id: 'acct-original',
    workspace_id: WORKSPACE_ID,
    platform: 'facebook',
    external_account_id: OLD_EXT_ID,
    display_name: 'Nova Home',
    status: 'expired',
    metadata: {},
    encrypted_access_token: 'enc:old',
    ...overrides,
  };
}

function destinationRow(overrides: Row = {}): Row {
  return {
    id: 'dest-1',
    workspace_id: WORKSPACE_ID,
    platform: 'facebook',
    account_id: 'acct-original',
    external_destination_id: 'page-1',
    status: 'error',
    metadata: {},
    ...overrides,
  };
}

const profile = { id: NEW_EXT_ID, name: 'Nova Home' } as never;

async function connect(
  db: ReturnType<typeof fakeDb>,
  options?: Parameters<typeof upsertConnectedFacebookAccount>[6]
) {
  return upsertConnectedFacebookAccount(
    db as never,
    'user-1',
    WORKSPACE_ID,
    profile,
    'enc:fresh',
    new Date('2027-03-01T00:00:00Z'),
    options
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('decideReconnectMatch (spec 365)', () => {
  it('expected account among candidates matches even with several candidates', () => {
    expect(
      decideReconnectMatch({
        exactAccountRowId: null,
        candidateAccountRowIds: ['a', 'b'],
        expectedAccountRowId: 'b',
        profileName: 'Nova Home',
      }).matchedAccountRowId
    ).toBe('b');
  });

  it('multiple candidates without expected is ambiguous — no merge', () => {
    const decision = decideReconnectMatch({
      exactAccountRowId: null,
      candidateAccountRowIds: ['a', 'b'],
      candidateDisplayName: 'Nova Home',
      profileName: 'Nova Home',
    });
    expect(decision.matchedAccountRowId).toBeNull();
    expect(decision.reason).toBe('ambiguous-page-overlap');
  });

  it('name alone never matches without page overlap', () => {
    expect(
      decideReconnectMatch({
        exactAccountRowId: null,
        candidateAccountRowIds: [],
        candidateDisplayName: 'Nova Home',
        profileName: 'Nova Home',
      }).matchedAccountRowId
    ).toBeNull();
  });
});

describe('upsertConnectedFacebookAccount reconnect matching (spec 365)', () => {
  it('changed app-scoped id + page overlap refreshes the existing account, no duplicate', async () => {
    const db = fakeDb(
      [accountRow()],
      [
        destinationRow(),
        destinationRow({
          id: 'dest-2',
          external_destination_id: 'page-2',
          section: 'adu',
        }),
      ]
    );
    const result = await connect(db, {
      discoveredPageIds: ['page-1', 'page-2', 'page-other'],
    });
    expect(result.accountRowId).toBe('acct-original');
    expect(result.matchedExisting).toBe(true);
    expect(result.alreadyExisted).toBe(true);
    expect(db.store.social_accounts).toHaveLength(1);
    const row = db.store.social_accounts[0];
    expect(row.external_account_id).toBe(NEW_EXT_ID);
    expect(row.status).toBe('active');
    expect(row.encrypted_access_token).toBe('enc:fresh');
    // Destinations stay on the same account for the token refresh.
    expect(
      db.store.destinations.every((d) => d.account_id === 'acct-original')
    ).toBe(true);
  });

  it('existing duplicate shell with no destinations is removed and the original adopts the new id', async () => {
    const db = fakeDb(
      [
        accountRow(),
        accountRow({
          id: 'acct-shell',
          external_account_id: NEW_EXT_ID,
          status: 'active',
        }),
      ],
      [destinationRow()]
    );
    const result = await connect(db, { discoveredPageIds: ['page-1'] });
    expect(result.accountRowId).toBe('acct-original');
    expect(result.matchedExisting).toBe(true);
    expect(db.store.social_accounts).toHaveLength(1);
    expect(db.store.social_accounts[0].id).toBe('acct-original');
    expect(db.store.social_accounts[0].external_account_id).toBe(NEW_EXT_ID);
    expect(db.store.social_accounts[0].status).toBe('active');
  });

  it('genuinely new account with no page overlap creates a new row', async () => {
    const db = fakeDb([accountRow()], [destinationRow()]);
    const result = await connect(db, {
      discoveredPageIds: ['page-unrelated'],
    });
    expect(result.matchedExisting).toBe(false);
    expect(result.alreadyExisted).toBe(false);
    expect(db.store.social_accounts).toHaveLength(2);
    expect(db.store.social_accounts[0].status).toBe('expired');
  });

  it('ambiguous overlap never merges the wrong account', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = fakeDb(
      [
        accountRow(),
        accountRow({
          id: 'acct-other',
          external_account_id: '999',
          display_name: 'Nova Home',
        }),
      ],
      [
        destinationRow(),
        destinationRow({
          id: 'dest-2',
          account_id: 'acct-other',
          external_destination_id: 'page-2',
        }),
      ]
    );
    const result = await connect(db, {
      discoveredPageIds: ['page-1', 'page-2'],
    });
    expect(result.matchedExisting).toBe(false);
    expect(db.store.social_accounts).toHaveLength(3);
    expect(
      db.store.social_accounts.find((a) => a.id === 'acct-original')?.status
    ).toBe('expired');
    expect(
      db.store.social_accounts.find((a) => a.id === 'acct-other')?.status
    ).toBe('expired');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('ambiguous-page-overlap')
    );
  });

  it('single candidate with a different name does not merge', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = fakeDb(
      [accountRow({ display_name: 'Someone Else' })],
      [destinationRow()]
    );
    const result = await connect(db, { discoveredPageIds: ['page-1'] });
    expect(result.matchedExisting).toBe(false);
    expect(db.store.social_accounts).toHaveLength(2);
  });

  it('expected account disambiguates overlap even when the name changed', async () => {
    const db = fakeDb(
      [
        accountRow({ display_name: 'Old Name' }),
        accountRow({ id: 'acct-other', external_account_id: '999' }),
      ],
      [
        destinationRow(),
        destinationRow({
          id: 'dest-2',
          account_id: 'acct-other',
          external_destination_id: 'page-2',
        }),
      ]
    );
    const result = await connect(db, {
      discoveredPageIds: ['page-1', 'page-2'],
      expectedFbAccountId: OLD_EXT_ID,
    });
    expect(result.accountRowId).toBe('acct-original');
    expect(result.matchedExisting).toBe(true);
    expect(db.store.social_accounts).toHaveLength(2);
  });

  it('same-id reconnect is unchanged', async () => {
    const db = fakeDb(
      [accountRow({ external_account_id: NEW_EXT_ID })],
      [destinationRow()]
    );
    const result = await connect(db, { discoveredPageIds: ['page-1'] });
    expect(result.accountRowId).toBe('acct-original');
    expect(result.matchedExisting).toBe(false);
    expect(result.alreadyExisted).toBe(true);
    expect(db.store.social_accounts).toHaveLength(1);
    expect(db.store.social_accounts[0].status).toBe('active');
  });

  it('disconnected matched account reads as fresh connect; destinations untouched by the save', async () => {
    const db = fakeDb(
      [accountRow({ status: 'disconnected' })],
      [destinationRow({ status: 'disconnected' })]
    );
    const result = await connect(db, { discoveredPageIds: ['page-1'] });
    expect(result.matchedExisting).toBe(true);
    expect(result.wasDisconnected).toBe(true);
    expect(db.store.destinations[0].status).toBe('disconnected');
  });

  it('negative control: without discovered page ids the duplicate is created (old behaviour)', async () => {
    const db = fakeDb([accountRow()], [destinationRow()]);
    const result = await connect(db, { discoveredPageIds: null });
    expect(result.matchedExisting).toBe(false);
    expect(db.store.social_accounts).toHaveLength(2);
  });

  it('legacy DB shape: changed id + overlap updates the existing row, no insert', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.includes('SELECT DISTINCT account_id')) {
        return [{ account_id: 'acct-original' }];
      }
      if (sql.includes('display_name FROM social_accounts')) {
        return [
          { id: 'acct-original', status: 'expired', display_name: 'Nova Home' },
        ];
      }
      return [];
    });
    const result = await upsertConnectedFacebookAccount(
      { query } as never,
      'user-1',
      WORKSPACE_ID,
      profile,
      'enc:fresh',
      new Date('2027-03-01T00:00:00Z'),
      { discoveredPageIds: ['page-1'] }
    );
    expect(result.accountRowId).toBe('acct-original');
    expect(result.matchedExisting).toBe(true);
    expect(calls.some((c) => c.sql.includes('UPDATE social_accounts'))).toBe(
      true
    );
    expect(calls.some((c) => c.sql.includes('INSERT INTO social_accounts'))).toBe(
      false
    );
  });

  it('exact-id shell owning its own destinations is ambiguous — no merge', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = fakeDb(
      [
        accountRow(),
        accountRow({
          id: 'acct-shell',
          external_account_id: NEW_EXT_ID,
          status: 'active',
        }),
      ],
      [
        destinationRow(),
        destinationRow({
          id: 'dest-shell',
          account_id: 'acct-shell',
          external_destination_id: 'page-9',
        }),
      ]
    );
    const result = await connect(db, { discoveredPageIds: ['page-1'] });
    expect(result.matchedExisting).toBe(false);
    expect(result.accountRowId).toBe('acct-shell');
    expect(db.store.social_accounts).toHaveLength(2);
    expect(
      db.store.social_accounts.find((a) => a.id === 'acct-original')?.status
    ).toBe('expired');
  });

  it('shell removal failure still refreshes the matched account and warns loud', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = fakeDb(
      [
        accountRow(),
        accountRow({
          id: 'acct-shell',
          external_account_id: NEW_EXT_ID,
          status: 'active',
        }),
      ],
      [destinationRow()]
    );
    db.store.__deleteError = [{}];
    const result = await connect(db, { discoveredPageIds: ['page-1'] });
    expect(result.accountRowId).toBe('acct-original');
    expect(result.matchedExisting).toBe(true);
    const original = db.store.social_accounts.find(
      (a) => a.id === 'acct-original'
    );
    expect(original?.status).toBe('active');
    expect(original?.encrypted_access_token).toBe('enc:fresh');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('duplicate shell removal failed')
    );
  });

  it('legacy DB shape: ambiguous overlap inserts instead of merging', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('SELECT DISTINCT account_id')) {
        return [{ account_id: 'acct-a' }, { account_id: 'acct-b' }];
      }
      if (sql.includes('INSERT INTO social_accounts')) {
        return [{ id: 'acct-new' }];
      }
      return [];
    });
    const result = await upsertConnectedFacebookAccount(
      { query } as never,
      'user-1',
      WORKSPACE_ID,
      profile,
      'enc:fresh',
      new Date('2027-03-01T00:00:00Z'),
      { discoveredPageIds: ['page-1', 'page-2'] }
    );
    expect(result.matchedExisting).toBe(false);
    expect(result.accountRowId).toBe('acct-new');
  });

  it('legacy DB shape: shell removal failure still refreshes matched account', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('SELECT DISTINCT account_id')) {
        return [{ account_id: 'acct-original' }];
      }
      if (sql.includes('display_name FROM social_accounts')) {
        return [
          { id: 'acct-original', status: 'expired', display_name: 'Nova Home' },
        ];
      }
      if (sql.includes('SELECT id, status FROM social_accounts')) {
        return [{ id: 'acct-shell', status: 'active' }];
      }
      if (sql.startsWith('DELETE FROM social_accounts')) {
        throw new Error('delete refused');
      }
      return [];
    });
    const result = await upsertConnectedFacebookAccount(
      { query } as never,
      'user-1',
      WORKSPACE_ID,
      profile,
      'enc:fresh',
      new Date('2027-03-01T00:00:00Z'),
      { discoveredPageIds: ['page-1'] }
    );
    expect(result.accountRowId).toBe('acct-original');
    expect(result.matchedExisting).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('duplicate shell removal failed')
    );
  });
});
