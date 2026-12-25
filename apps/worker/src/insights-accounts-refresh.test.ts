/**
 * Spec 295 — the accounts half: one queue message per run refreshes
 * every active Facebook account's display_name / avatar_url from
 * GET /me, once per account, with the same omit-if-absent rule as
 * the page identity. Tested against a small fake Supabase client
 * with REAL token encryption (decryptToken in the handler) and an
 * injected fetch — no real database, no real Graph calls.
 *
 * - One /me call per account (two accounts, two calls; never one
 *   per page — the refresh is per account, not per page).
 * - A fresh name + picture updates the row; a missing picture
 *   keeps the stored avatar_url; an empty name keeps the stored
 *   display_name. Spec 339: a silhouette picture (no profile
 *   photo) writes avatar_url null so cards render initials.
 * - A dead token (Graph 400) or an undecryptable token leaves the
 *   row untouched and the run continues with the other accounts.
 * - Expired / revoked / error rows and non-Facebook rows are never
 *   listed, so they get zero Graph calls.
 * - The list is paged (500-row bounds, ordered by id): the live
 *   count is 1,195 active accounts, over PostgREST's 1,000-row
 *   silent truncation — one unbounded select would quietly skip
 *   ~195 accounts.
 * - fetchAccountIdentityFromGraph itself is unit-tested with a
 *   mock fetch: URL/fields/token, non-2xx (429 included), lenient
 *   identity parse, and the abort timeout.
 */
import { describe, expect, it, vi } from 'vitest';
import { encryptToken, InternalError } from '@fbuploadpro/contracts';
import {
  fetchAccountIdentityFromGraph,
  INSIGHTS_ACCOUNTS_PAGE_SIZE,
  InsightsAccountsRefreshMessageSchema,
  InsightsGraphError,
  refreshFacebookAccounts,
  type InsightsAccountsDb,
} from './insights-accounts-refresh.js';

const MASTER_KEY =
  'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const NOW = new Date('2026-11-10T22:00:00.000Z'); // 03:00 PKT
const NOW_ISO = NOW.toISOString();
const RUN_ID = '00000000-0000-4000-8000-000000000001';

type Row = Record<string, unknown>;

interface FakeDb {
  social_accounts: Row[];
  /** Every range() call the list made (pins the bounded, paged scan). */
  ranges: Array<{ table: string; from: number | null; to: number | null }>;
  /** Every update the handler applied (table + patch + matched rows). */
  updates: Array<{ table: string; patch: Row; count: number }>;
}

class FakeBuilder {
  private filters: Array<(r: Row) => boolean> = [];
  private rangeFrom: number | null = null;
  private rangeTo: number | null = null;
  private orderColumn: string | null = null;
  private orderAscending = true;
  private updatePatch: Row | null = null;

  constructor(
    private db: FakeDb,
    private table: string
  ) {}

  select(): this {
    return this;
  }

  eq(col: string, val: unknown): this {
    this.filters.push((r) => r[col] === val);
    return this;
  }

  order(column: string, opts?: { ascending?: boolean }): this {
    this.orderColumn = column;
    this.orderAscending = opts?.ascending ?? true;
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

  private matched(): Row[] {
    return this.db.social_accounts.filter((r) => this.filters.every((f) => f(r)));
  }

  then(
    resolve: (value: { data: Row[] | null; error: unknown; count: number | null }) => void
  ): void {
    if (this.updatePatch) {
      const matched = this.matched();
      for (const row of matched) Object.assign(row, this.updatePatch);
      this.db.updates.push({ table: this.table, patch: this.updatePatch, count: matched.length });
      resolve({ data: matched, error: null, count: null });
      return;
    }
    this.db.ranges.push({ table: this.table, from: this.rangeFrom, to: this.rangeTo });
    let matched = this.matched();
    if (this.orderColumn !== null) {
      const column = this.orderColumn;
      const ascending = this.orderAscending;
      matched = [...matched].sort((a, b) => {
        const av = a[column];
        const bv = b[column];
        if (av === bv) return 0;
        if (av === undefined || av === null) return 1;
        if (bv === undefined || bv === null) return -1;
        const cmp = String(av) < String(bv) ? -1 : 1;
        return ascending ? cmp : -cmp;
      });
    }
    if (this.rangeFrom !== null && this.rangeTo !== null) {
      matched = matched.slice(this.rangeFrom, this.rangeTo + 1);
    }
    resolve({ data: matched, error: null, count: null });
  }
}

function fakeDb(): FakeDb {
  return { social_accounts: [], ranges: [], updates: [] };
}

function fakeClient(db: FakeDb): unknown {
  return { from: (table: string) => new FakeBuilder(db, table) };
}

async function seedAccount(
  db: FakeDb,
  overrides: Partial<Row> = {}
): Promise<Row> {
  const token = await encryptToken('acct-token-A', MASTER_KEY);
  const row: Row = {
    id: 'acct-a',
    external_account_id: 'fb-user-a',
    encrypted_access_token: token,
    platform: 'facebook',
    status: 'active',
    display_name: 'Old Name',
    avatar_url: 'https://platform-lookaside.fbsbx.com/old.jpg',
    ...overrides,
  };
  db.social_accounts.push(row);
  return row;
}

/** Minimal Response stand-in: only what the reader touches. */
function mockResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

describe('InsightsAccountsRefreshMessageSchema', () => {
  it('accepts a well-formed accounts message and rejects malformed ones', () => {
    const good = { runId: RUN_ID };
    expect(InsightsAccountsRefreshMessageSchema.safeParse(good).success).toBe(true);
    for (const bad of [
      { runId: 'not-a-uuid' },
      { runId: RUN_ID, extra: 'nope' },
      {},
    ]) {
      expect(InsightsAccountsRefreshMessageSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('fetchAccountIdentityFromGraph', () => {
  it('requests /me with id, name and picture{url,is_silhouette} and returns the identity', async () => {
    const seen: string[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      seen.push(url);
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return mockResponse(200, {
        id: 'fb-user-a',
        name: 'Fresh Name',
        picture: { data: { url: 'https://platform-lookaside.fbsbx.com/fresh.jpg' } },
      });
    };
    const identity = await fetchAccountIdentityFromGraph(
      'fb-user-a',
      'tok/en x&y',
      fetchImpl as never
    );
    expect(identity).toEqual({
      name: 'Fresh Name',
      picture: {
        kind: 'url',
        url: 'https://platform-lookaside.fbsbx.com/fresh.jpg',
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(
      'https://graph.facebook.com/v26.0/me?fields=id,name,picture{url,is_silhouette}&access_token=tok%2Fen%20x%26y'
    );
  });

  it('a non-2xx response throws with its status (429 included)', async () => {
    for (const status of [429, 500, 400]) {
      const err = await fetchAccountIdentityFromGraph(
        'fb-user-a',
        'token',
        (async () => mockResponse(status, { error: { message: 'nope' } })) as never
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(InsightsGraphError);
      expect((err as InsightsGraphError).status).toBe(status);
      expect((err as Error).message).toContain(`HTTP ${status}`);
    }
  });

  it('a missing, empty or non-string name yields null while the picture still returns', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const body of [
        { id: 'x', picture: { data: { url: 'https://example.com/p.jpg' } } },
        { id: 'x', name: '', picture: { data: { url: 'https://example.com/p.jpg' } } },
        { id: 'x', name: 42, picture: { data: { url: 'https://example.com/p.jpg' } } },
      ]) {
        const out = await fetchAccountIdentityFromGraph(
          'fb-user-a',
          'token',
          (async () => mockResponse(200, body)) as never
        );
        expect(out.name).toBeNull();
        expect(out.picture).toEqual({
          kind: 'url',
          url: 'https://example.com/p.jpg',
        });
      }
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('identity incomplete (missing: name)')
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('a missing or non-https picture URL yields missing while the name still returns', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const body of [
        { id: 'x', name: 'Name' },
        { id: 'x', name: 'Name', picture: { data: { url: 'http://example.com/p.jpg' } } },
      ]) {
        const out = await fetchAccountIdentityFromGraph(
          'fb-user-a',
          'token',
          (async () => mockResponse(200, body)) as never
        );
        expect(out.name).toBe('Name');
        expect(out.picture).toEqual({ kind: 'missing' });
      }
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('identity incomplete (missing: picture)')
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('a silhouette picture is a definite no-photo, not missing data (spec 339)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const out = await fetchAccountIdentityFromGraph(
        'fb-user-a',
        'token',
        (async () =>
          mockResponse(200, {
            id: 'x',
            name: 'Name',
            picture: {
              data: {
                url: 'https://scontent.xx.fbcdn.net/v/t1.30497-1/84628273_default.jpg',
                is_silhouette: true,
              },
            },
          })) as never
      );
      expect(out.name).toBe('Name');
      expect(out.picture).toEqual({ kind: 'silhouette' });
      // No incomplete-identity warning: Facebook answered clearly.
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('a fetch rejection throws without a status', async () => {
    const err = await fetchAccountIdentityFromGraph(
      'fb-user-a',
      'token',
      (async () => {
        // Regression guardrail: worker code throws DomainError, never
        // a bare Error — same as the tick test's rejection case.
        throw new InternalError('network down');
      }) as never
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InsightsGraphError);
    expect((err as InsightsGraphError).status).toBeUndefined();
    expect((err as Error).message).toContain('network down');
  });

  it('the abort timeout fires when Graph never answers', async () => {
    const err = await fetchAccountIdentityFromGraph(
      'fb-user-a',
      'token',
      ((_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        })) as never,
      5
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InsightsGraphError);
    expect((err as InsightsGraphError).status).toBeUndefined();
  });
});

describe('refreshFacebookAccounts', () => {
  /** Counts /me calls per token (the URL's access_token param). */
  function countingFetch(
    handler: (token: string) => { status: number; body: unknown }
  ): { fetchImpl: never; callsByToken: Map<string, number> } {
    const callsByToken = new Map<string, number>();
    const fetchImpl = (async (url: string) => {
      const token = new URL(url).searchParams.get('access_token') ?? '';
      callsByToken.set(token, (callsByToken.get(token) ?? 0) + 1);
      const { status, body } = handler(token);
      return mockResponse(status, body);
    }) as never;
    return { fetchImpl, callsByToken };
  }

  const freshBody = {
    id: 'fb-user-a',
    name: 'Fresh Name',
    picture: { data: { url: 'https://platform-lookaside.fbsbx.com/fresh.jpg' } },
  };

  it('one session probe + one /me call per account, and a fresh name + picture updates the row', async () => {
    const db = fakeDb();
    const first = await seedAccount(db);
    const second = await seedAccount(db, {
      id: 'acct-b',
      external_account_id: 'fb-user-b',
      encrypted_access_token: await encryptToken('acct-token-B', MASTER_KEY),
    });
    const { fetchImpl, callsByToken } = countingFetch(() => ({
      status: 200,
      body: freshBody,
    }));
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const result = await refreshFacebookAccounts(
        fakeClient(db) as unknown as InsightsAccountsDb,
        MASTER_KEY,
        RUN_ID,
        NOW,
        { fetchImpl }
      );
      expect(result).toEqual({ scanned: 2, updated: 2, skipped: 0, failed: 0, expired: 0 });
      expect(callsByToken.get('acct-token-A')).toBe(2); // spec 361 probe + identity
      expect(callsByToken.get('acct-token-B')).toBe(2);
      expect(first.display_name).toBe('Fresh Name');
      expect(first.avatar_url).toBe('https://platform-lookaside.fbsbx.com/fresh.jpg');
      expect(first.updated_at).toBe(NOW_ISO);
      expect(second.display_name).toBe('Fresh Name');
      expect(second.avatar_url).toBe('https://platform-lookaside.fbsbx.com/fresh.jpg');
      // Exactly one finished line for the run.
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining(`run finished runId=${RUN_ID}`)
      );
      expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('scanned=2'));
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('a dead token and an undecryptable token leave their rows untouched and the run continues', async () => {
    const db = fakeDb();
    const good = await seedAccount(db);
    const deadToken = await encryptToken('dead-token', MASTER_KEY);
    const dead = await seedAccount(db, {
      id: 'acct-dead',
      external_account_id: 'fb-user-dead',
      encrypted_access_token: deadToken,
    });
    const undecryptable = await seedAccount(db, {
      id: 'acct-bad',
      external_account_id: 'fb-user-bad',
      encrypted_access_token: 'not-a-token',
    });
    const { fetchImpl } = countingFetch((token) =>
      token === 'dead-token'
        ? { status: 400, body: { error: { message: 'checkpoint' } } }
        : { status: 200, body: freshBody }
    );
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await refreshFacebookAccounts(
        fakeClient(db) as unknown as InsightsAccountsDb,
        MASTER_KEY,
        RUN_ID,
        NOW,
        { fetchImpl }
      );
      expect(result).toEqual({ scanned: 3, updated: 1, skipped: 0, failed: 2, expired: 0 });
      expect(good.display_name).toBe('Fresh Name');
      // The failed rows are byte-identical: name, picture, timestamp.
      expect(dead.display_name).toBe('Old Name');
      expect(dead.avatar_url).toBe('https://platform-lookaside.fbsbx.com/old.jpg');
      expect(dead.updated_at).toBeUndefined();
      expect(undecryptable.display_name).toBe('Old Name');
      expect(undecryptable.avatar_url).toBe('https://platform-lookaside.fbsbx.com/old.jpg');
      expect(undecryptable.updated_at).toBeUndefined();
      // The finished line is loud (error) when any account failed.
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`run finished runId=${RUN_ID}`)
      );
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('failed=2'));
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('expired, revoked and error rows are skipped with zero Graph calls', async () => {
    const db = fakeDb();
    const active = await seedAccount(db);
    await seedAccount(db, { id: 'acct-exp', external_account_id: 'fb-user-exp', status: 'expired' });
    await seedAccount(db, { id: 'acct-rev', external_account_id: 'fb-user-rev', status: 'revoked' });
    await seedAccount(db, { id: 'acct-err', external_account_id: 'fb-user-err', status: 'error' });
    const { fetchImpl, callsByToken } = countingFetch(() => ({
      status: 200,
      body: freshBody,
    }));
    const result = await refreshFacebookAccounts(
      fakeClient(db) as unknown as InsightsAccountsDb,
      MASTER_KEY,
      RUN_ID,
      NOW,
      { fetchImpl }
    );
    expect(result).toEqual({ scanned: 1, updated: 1, skipped: 0, failed: 0, expired: 0 });
    expect(callsByToken.size).toBe(1);
    expect(callsByToken.get('acct-token-A')).toBe(2); // spec 361 probe + identity
    expect(active.display_name).toBe('Fresh Name');
  });

  it('non-Facebook accounts are never fetched', async () => {
    const db = fakeDb();
    const fb = await seedAccount(db);
    await seedAccount(db, {
      id: 'acct-ig',
      external_account_id: 'ig-user',
      platform: 'instagram',
      encrypted_access_token: await encryptToken('ig-token', MASTER_KEY),
    });
    const { fetchImpl, callsByToken } = countingFetch(() => ({
      status: 200,
      body: freshBody,
    }));
    const result = await refreshFacebookAccounts(
      fakeClient(db) as unknown as InsightsAccountsDb,
      MASTER_KEY,
      RUN_ID,
      NOW,
      { fetchImpl }
    );
    expect(result).toEqual({ scanned: 1, updated: 1, skipped: 0, failed: 0, expired: 0 });
    expect(callsByToken.has('ig-token')).toBe(false);
    expect(fb.display_name).toBe('Fresh Name');
  });

  it('a missing picture keeps the stored avatar_url while the name updates', async () => {
    const db = fakeDb();
    const account = await seedAccount(db);
    const { fetchImpl } = countingFetch(() => ({
      status: 200,
      body: { id: 'fb-user-a', name: 'Fresh Name' },
    }));
    const result = await refreshFacebookAccounts(
      fakeClient(db) as unknown as InsightsAccountsDb,
      MASTER_KEY,
      RUN_ID,
      NOW,
      { fetchImpl }
    );
    expect(result).toEqual({ scanned: 1, updated: 1, skipped: 0, failed: 0, expired: 0 });
    expect(account.display_name).toBe('Fresh Name');
    expect(account.avatar_url).toBe('https://platform-lookaside.fbsbx.com/old.jpg');
  });

  it('a silhouette picture clears avatar_url to null, even over a stored real photo (spec 339)', async () => {
    const db = fakeDb();
    const account = await seedAccount(db, {
      avatar_url: 'https://scontent.xx.fbcdn.net/v/t39.30808-1/real.jpg',
    });
    const { fetchImpl } = countingFetch(() => ({
      status: 200,
      body: {
        id: 'fb-user-a',
        name: 'Fresh Name',
        picture: {
          data: {
            url: 'https://scontent.xx.fbcdn.net/v/t1.30497-1/84628273_default.jpg',
            is_silhouette: true,
          },
        },
      },
    }));
    const result = await refreshFacebookAccounts(
      fakeClient(db) as unknown as InsightsAccountsDb,
      MASTER_KEY,
      RUN_ID,
      NOW,
      { fetchImpl }
    );
    expect(result).toEqual({ scanned: 1, updated: 1, skipped: 0, failed: 0, expired: 0 });
    expect(account.display_name).toBe('Fresh Name');
    // Null, not the silhouette URL: the card renders initials.
    expect(account.avatar_url).toBeNull();
  });

  it('a real photo after a silhouette self-heals avatar_url (spec 339)', async () => {
    const db = fakeDb();
    const account = await seedAccount(db, { avatar_url: null });
    const { fetchImpl } = countingFetch(() => ({
      status: 200,
      body: {
        id: 'fb-user-a',
        name: 'Fresh Name',
        picture: {
          data: {
            url: 'https://scontent.xx.fbcdn.net/v/t39.30808-1/real.jpg',
            is_silhouette: false,
          },
        },
      },
    }));
    const result = await refreshFacebookAccounts(
      fakeClient(db) as unknown as InsightsAccountsDb,
      MASTER_KEY,
      RUN_ID,
      NOW,
      { fetchImpl }
    );
    expect(result).toEqual({ scanned: 1, updated: 1, skipped: 0, failed: 0, expired: 0 });
    expect(account.avatar_url).toBe(
      'https://scontent.xx.fbcdn.net/v/t39.30808-1/real.jpg'
    );
  });

  it('an account with no usable name and no usable picture is skipped, not NULLed', async () => {
    const db = fakeDb();
    const account = await seedAccount(db);
    const { fetchImpl } = countingFetch(() => ({
      status: 200,
      body: { id: 'fb-user-a' },
    }));
    const result = await refreshFacebookAccounts(
      fakeClient(db) as unknown as InsightsAccountsDb,
      MASTER_KEY,
      RUN_ID,
      NOW,
      { fetchImpl }
    );
    expect(result).toEqual({ scanned: 1, updated: 0, skipped: 1, failed: 0, expired: 0 });
    expect(account.display_name).toBe('Old Name');
    expect(account.avatar_url).toBe('https://platform-lookaside.fbsbx.com/old.jpg');
    expect(account.updated_at).toBeUndefined();
    expect(db.updates).toEqual([]);
  });

  it('a 429 retries with backoff and then succeeds', async () => {
    const db = fakeDb();
    const account = await seedAccount(db);
    let attempts = 0;
    const sleeps: number[] = [];
    const fetchImpl = (async (url: string) => {
      // Spec 361 session probe answers alive; identity fetch 429s.
      if (url.includes('/me/accounts')) return mockResponse(200, { data: [] });
      attempts += 1;
      if (attempts <= 2) return mockResponse(429, {});
      return mockResponse(200, freshBody);
    }) as never;
    const result = await refreshFacebookAccounts(
      fakeClient(db) as unknown as InsightsAccountsDb,
      MASTER_KEY,
      RUN_ID,
      NOW,
      {
        fetchImpl,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }
    );
    expect(result).toEqual({ scanned: 1, updated: 1, skipped: 0, failed: 0, expired: 0 });
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([1000, 2000]);
    expect(account.display_name).toBe('Fresh Name');
  });

  it('spec 361: checkpoint probe flips to Session expired and skips identity', async () => {
    const db = fakeDb();
    const account = await seedAccount(db);
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return mockResponse(400, {
        error: { code: 190, error_subcode: 459, message: 'checkpoint' },
      });
    }) as never;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await refreshFacebookAccounts(
        fakeClient(db) as unknown as InsightsAccountsDb,
        MASTER_KEY,
        RUN_ID,
        NOW,
        { fetchImpl }
      );
      expect(result).toEqual({
        scanned: 1, updated: 0, skipped: 0, failed: 0, expired: 1,
      });
      expect(account.status).toBe('expired');
      expect(account.display_name).toBe('Old Name');
      expect(urls).toHaveLength(1);
      expect(urls[0]).toContain('/me/accounts');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('spec 361: transient probe failure never flips; identity still refreshes', async () => {
    const db = fakeDb();
    const account = await seedAccount(db);
    const fetchImpl = (async (url: string) =>
      url.includes('/me/accounts')
        ? mockResponse(500, { error: { message: 'oops' } })
        : mockResponse(200, freshBody)) as never;
    const result = await refreshFacebookAccounts(
      fakeClient(db) as unknown as InsightsAccountsDb,
      MASTER_KEY,
      RUN_ID,
      NOW,
      { fetchImpl }
    );
    expect(result).toEqual({
      scanned: 1, updated: 1, skipped: 0, failed: 0, expired: 0,
    });
    expect(account.status).toBe('active');
    expect(account.display_name).toBe('Fresh Name');
  });

  it('the list is paged in 500-row bounds, ordered by id', async () => {
    const db = fakeDb();
    const token = await encryptToken('acct-token-A', MASTER_KEY);
    for (let i = 0; i < INSIGHTS_ACCOUNTS_PAGE_SIZE + 1; i += 1) {
      db.social_accounts.push({
        id: `acct-${String(i).padStart(4, '0')}`,
        external_account_id: `fb-user-${i}`,
        encrypted_access_token: token,
        platform: 'facebook',
        status: 'active',
        display_name: 'Old Name',
        avatar_url: 'https://platform-lookaside.fbsbx.com/old.jpg',
      });
    }
    const { fetchImpl, callsByToken } = countingFetch(() => ({
      status: 200,
      body: freshBody,
    }));
    const result = await refreshFacebookAccounts(
      fakeClient(db) as unknown as InsightsAccountsDb,
      MASTER_KEY,
      RUN_ID,
      NOW,
      { fetchImpl }
    );
    expect(result.scanned).toBe(INSIGHTS_ACCOUNTS_PAGE_SIZE + 1);
    expect(result.updated).toBe(INSIGHTS_ACCOUNTS_PAGE_SIZE + 1);
    // Spec 361: probe + identity = 2 calls per row for one shared token.
    expect(callsByToken.get('acct-token-A')).toBe(
      2 * (INSIGHTS_ACCOUNTS_PAGE_SIZE + 1)
    );
    // Two bounded pages, ordered by id: 0–499, then 500–999 (1 row).
    expect(db.ranges).toEqual([
      { table: 'social_accounts', from: 0, to: INSIGHTS_ACCOUNTS_PAGE_SIZE - 1 },
      {
        table: 'social_accounts',
        from: INSIGHTS_ACCOUNTS_PAGE_SIZE,
        to: 2 * INSIGHTS_ACCOUNTS_PAGE_SIZE - 1,
      },
    ]);
  });
});
