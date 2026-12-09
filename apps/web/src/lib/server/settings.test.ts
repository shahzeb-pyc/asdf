/**
 * Spec 305 — workspace list sorted alphabetically by name.
 *
 * `listWorkspaces` must return workspaces in case-insensitive,
 * numeric-aware (natural) name order — "Copyright 9" before
 * "Copyright 10" — with creation order as the tiebreak for equal
 * names. The DB query itself stays on creation order (the rows
 * arrive oldest-first; the sort happens in the data function,
 * because PostgREST `.order('name')` is plain lexicographic and
 * would put "Copyright 10" before "Copyright 9").
 *
 * These tests fail on the pre-305 creation-order code: the fake
 * returns rows in seeded (creation) order and the assertions demand
 * alphabetical order, so an unsorted pass-through cannot pass. (An
 * empty name is not tested: the response schema requires name min(1),
 * so such a row throws before returning — pre-existing behaviour.)
 */
import { describe, it, expect } from 'vitest';
import type { SessionPayload } from '@fbuploadpro/contracts';
import { listWorkspaces } from './settings';

type Row = Record<string, unknown>;

/** Chainable Supabase query-builder fake: returns rows in seeded order. */
class FakeQuery {
  public orderCalls: Array<{ column: string; options: unknown }> = [];
  public eqCalls: Array<[string, unknown]> = [];

  public constructor(private readonly rows: Row[]) {}

  public select(): this {
    return this;
  }

  public eq(column: string, value: unknown): this {
    this.eqCalls.push([column, value]);
    return this;
  }

  public order(column: string, options?: unknown): this {
    this.orderCalls.push({ column, options });
    return this;
  }

  public then<TResult1 = { data: Row[] | null; error: unknown }>(
    onFulfilled?: ((value: { data: Row[] | null; error: unknown }) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: unknown) => TResult1 | PromiseLike<TResult1>) | null
  ): Promise<TResult1> {
    return Promise.resolve({ data: this.rows, error: null }).then(onFulfilled, onRejected);
  }
}

class FakeSupabase {
  public readonly query: FakeQuery;

  public constructor(rows: Row[]) {
    this.query = new FakeQuery(rows);
  }

  public from(table: string): FakeQuery {
    if (table !== 'workspaces') throw new Error(`unexpected table: ${table}`);
    return this.query;
  }
}

const USER_ID = '11111111-1111-4111-a111-111111111111';

const SESSION = {
  userId: USER_ID,
  email: 'owner@gmail.com',
  name: 'Owner',
  subdomain: 'teamx',
  role: 'user',
  status: 'active',
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 86400,
} satisfies SessionPayload;

let rowCounter = 0;

function row(name: string, subdomain: string, createdAt: string): Row {
  rowCounter += 1;
  return {
    // Valid UUID: the response schema enforces uuid() on id/ownerId.
    id: `00000000-0000-4000-8000-${String(rowCounter).padStart(12, '0')}`,
    owner_id: USER_ID,
    name,
    subdomain,
    created_at: createdAt,
    updated_at: createdAt,
  };
}

async function listNames(rows: Row[]): Promise<string[]> {
  const fake = new FakeSupabase(rows);
  const result = await listWorkspaces({
    session: SESSION,
    dbClient: fake as never,
  });
  return result.workspaces.map((w) => w.name);
}

describe('listWorkspaces sorts alphabetically by name (spec 305)', () => {
  it('numbers sort naturally: 9 before 10, not after 13', async () => {
    const names = await listNames([
      row('Copyright 10', 'c10', '2026-12-09T11:09:35.000Z'),
      row('Copyright 9', 'c9', '2026-12-09T11:08:32.000Z'),
      row('Copyright 2', 'c2', '2026-12-09T10:51:47.000Z'),
      row('Copyright 1', 'c1', '2026-12-09T10:49:58.000Z'),
      row('Copyright 13', 'c13', '2026-12-09T11:31:08.000Z'),
    ]);
    expect(names).toEqual([
      'Copyright 1',
      'Copyright 2',
      'Copyright 9',
      'Copyright 10',
      'Copyright 13',
    ]);
  });

  it('sorting is case-insensitive', async () => {
    const names = await listNames([
      row('banana', 'banana', '2026-12-09T10:00:00.000Z'),
      row('Apple', 'apple', '2026-12-09T10:01:00.000Z'),
      row('cherry', 'cherry', '2026-12-09T10:02:00.000Z'),
    ]);
    expect(names).toEqual(['Apple', 'banana', 'cherry']);
  });

  it('ties keep creation order', async () => {
    // Seeded in creation order, as the DB query returns them; equal
    // names must come out in that same order (stable sort).
    const fake = new FakeSupabase([
      row('Same', 'same-old', '2026-12-09T10:00:00.000Z'),
      row('Same', 'same-mid', '2026-12-09T10:30:00.000Z'),
      row('Same', 'same-new', '2026-12-09T11:00:00.000Z'),
    ]);
    const result = await listWorkspaces({ session: SESSION, dbClient: fake as never });
    expect(result.workspaces.map((w) => w.subdomain)).toEqual([
      'same-old',
      'same-mid',
      'same-new',
    ]);
  });

  it('duplicate names sort deterministically, in creation order', async () => {
    // An empty name can never come out of listWorkspaces: the response
    // schema requires name min(1), so it throws before returning. The
    // duplicate case below is the meaningful edge: same name, stable order.
    const names = await listNames([
      row('Beta', 'beta-2', '2026-12-09T10:02:00.000Z'),
      row('alpha', 'alpha', '2026-12-09T10:01:00.000Z'),
      row('Beta', 'beta-1', '2026-12-09T10:03:00.000Z'),
    ]);
    expect(names).toEqual(['alpha', 'Beta', 'Beta']);
  });

  it('owner teamx fixture: Copyright 1–13, Original 1–4, teamx last', async () => {
    const names = await listNames([
      row('teamx', 'teamx', '2026-12-09T10:05:24.000Z'),
      row('Copyright 1', 'teamxuvbe', '2026-12-09T10:49:58.000Z'),
      row('Copyright 2', 'teamxkvlu', '2026-12-09T10:51:47.000Z'),
      row('Copyright 3', 'teamxynrr', '2026-12-09T10:54:15.000Z'),
      row('Copyright 4', 'teamxrlot', '2026-12-09T10:55:36.000Z'),
      row('Original 1', 'teamxhsuf', '2026-12-09T10:57:04.000Z'),
      row('Original 2', 'teamxnrev', '2026-12-09T10:59:03.000Z'),
      row('Original 3', 'teamxuzra', '2026-12-09T11:00:52.000Z'),
      row('Original 4', 'teamxdevm', '2026-12-09T11:06:14.000Z'),
      row('Copyright 9', 'teamxxsql', '2026-12-09T11:08:32.000Z'),
      row('Copyright 10', 'teamxhlkk', '2026-12-09T11:09:35.000Z'),
      row('Copyright 11', 'teamxcbwd', '2026-12-09T11:14:33.000Z'),
      row('Copyright 12', 'teamxfryb', '2026-12-09T11:17:00.000Z'),
      row('Copyright 13', 'teamxldgz', '2026-12-09T11:31:08.000Z'),
    ]);
    expect(names).toEqual([
      'Copyright 1',
      'Copyright 2',
      'Copyright 3',
      'Copyright 4',
      'Copyright 9',
      'Copyright 10',
      'Copyright 11',
      'Copyright 12',
      'Copyright 13',
      'Original 1',
      'Original 2',
      'Original 3',
      'Original 4',
      'teamx',
    ]);
  });

  it('the DB query is unchanged: still creation order, owner-scoped', async () => {
    const fake = new FakeSupabase([row('Beta', 'beta', '2026-12-09T10:00:00.000Z')]);
    await listWorkspaces({ session: SESSION, dbClient: fake as never });
    expect(fake.query.eqCalls).toEqual([['owner_id', USER_ID]]);
    expect(fake.query.orderCalls).toEqual([
      { column: 'created_at', options: { ascending: true } },
    ]);
  });

  it('row fields travel with their names after sorting', async () => {
    const fake = new FakeSupabase([
      row('Zulu', 'zulu', '2026-12-09T10:00:00.000Z'),
      row('Alpha', 'alpha', '2026-12-09T10:01:00.000Z'),
    ]);
    const result = await listWorkspaces({ session: SESSION, dbClient: fake as never });
    expect(result.workspaces).toEqual([
      expect.objectContaining({ name: 'Alpha', subdomain: 'alpha' }),
      expect.objectContaining({ name: 'Zulu', subdomain: 'zulu' }),
    ]);
  });
});
