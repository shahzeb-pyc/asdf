/**
 * ADU remove-page DELETE (spec 307). Runs the REAL wipe + strip
 * helpers through the REAL DELETE handler against an in-memory
 * Supabase stand-in, so the removal is proven end to end at the
 * route boundary:
 *
 * - removing a page wipes its setup + posts (published job history,
 *   queued reels, then the config row) and strips the destination
 *   to a saved disconnected identity row — followers + analytics
 *   are never removed;
 * - a foreign id 404s before anything is deleted;
 * - a wipe failure 500s with the destination still active (so the
 *   removal can be retried);
 * - a strip failure 500s after the wipe (the page is already
 *   addable again, so the failure is recoverable through re-add,
 *   never limbo).
 *
 * The context is admin, so the cap release is skipped (admins never
 * register) and the tests exercise the wipe + strip purely.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';

const mocks = vi.hoisted(() => ({
  aduContext: vi.fn(),
}));

vi.mock('@/lib/server/adu', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/adu')>()),
  aduContext: mocks.aduContext,
}));

import { DELETE } from './route';

type Row = Record<string, unknown>;

class DeleteFakeQuery {
  private filters: Array<(row: Row) => boolean> = [];
  private mode: 'single' | 'maybeSingle' | 'many' = 'many';

  constructor(
    private readonly table: Row[],
    private readonly op: 'select' | 'update' | 'delete',
    private readonly payload: Row | null,
    private readonly tableName: string,
    private readonly hooks: {
      failDeletesOn: Set<string>;
      failUpdatesOn: Set<string>;
    },
  ) {}

  select(): this {
    return this;
  }

  eq(key: string, value: unknown): this {
    this.filters.push((row) => row[key] === value);
    return this;
  }

  maybeSingle(): this {
    this.mode = 'maybeSingle';
    return this;
  }

  private matches(row: Row): boolean {
    return this.filters.every((filter) => filter(row));
  }

  private run(): { data: unknown; error: { code: string } | null } {
    if (this.op === 'update') {
      if (this.hooks.failUpdatesOn.has(this.tableName)) {
        return { data: null, error: { code: '42501' } };
      }
      const patch = this.payload as Row;
      const updated: Row[] = [];
      for (const row of this.table) {
        if (this.matches(row)) {
          Object.assign(row, patch);
          updated.push({ ...row });
        }
      }
      return { data: updated, error: null };
    }
    if (this.op === 'delete') {
      if (this.hooks.failDeletesOn.has(this.tableName)) {
        return { data: null, error: { code: '42501' } };
      }
      const deleted: Row[] = [];
      for (let i = this.table.length - 1; i >= 0; i -= 1) {
        if (this.matches(this.table[i] as Row)) {
          deleted.push({ ...(this.table[i] as Row) });
          this.table.splice(i, 1);
        }
      }
      return { data: deleted, error: null };
    }
    const rows = this.table.filter((row) => this.matches(row)).map((row) => ({ ...row }));
    if (this.mode === 'maybeSingle') return { data: rows[0] ?? null, error: null };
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

function makeDeleteFake() {
  const tables: Record<string, Row[]> = {
    destinations: [],
    adu_configs: [],
    adu_posting_jobs: [],
    adu_reels: [],
  };
  const hooks = {
    failDeletesOn: new Set<string>(),
    failUpdatesOn: new Set<string>(),
  };
  const client = {
    from(table: string) {
      const rows = tables[table] ?? (tables[table] = []);
      return {
        select: () => new DeleteFakeQuery(rows, 'select', null, table, hooks),
        update: (payload: Row) => new DeleteFakeQuery(rows, 'update', payload, table, hooks),
        delete: () => new DeleteFakeQuery(rows, 'delete', null, table, hooks),
      };
    },
  };
  return { client: client as unknown as SupabaseClient, tables, hooks };
}

const WS_ID = '44444444-4444-4444-8444-444444444444';
const CONFIG_ID = '22222222-2222-4222-8222-222222222222';
const DEST_ID = '11111111-1111-4111-8111-111111111111';

function seedPage(tables: Record<string, Row[]>) {
  tables['destinations'].push({
    id: DEST_ID,
    workspace_id: WS_ID,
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
  tables['adu_configs'].push({
    id: CONFIG_ID,
    workspace_id: WS_ID,
    destination_id: DEST_ID,
    status: 'active',
    analytics_1d: { views: 10 },
    analytics_7d: { views: 70 },
    analytics_28d: { views: 280 },
    analytics_locations: [{ country: 'PK', views: 5 }],
    analytics_updated_at: '2026-12-01T00:00:00.000Z',
  });
  tables['adu_posting_jobs'] = [
    { id: 'job-1', config_id: CONFIG_ID, reel_id: 'reel-1' },
    { id: 'job-2', config_id: CONFIG_ID, reel_id: 'reel-2' },
  ];
  tables['adu_reels'] = [
    { id: 'reel-1', config_id: CONFIG_ID },
    { id: 'reel-2', config_id: CONFIG_ID },
  ];
}

function deleteRequest(configId: string): NextRequest {
  return new NextRequest(
    `http://localhost/api/tenant/ws1/auto-download-upload/${configId}`,
    { method: 'DELETE' },
  );
}

function mockDeleteContext(client: SupabaseClient) {
  mocks.aduContext.mockResolvedValue({
    context: { workspaceId: WS_ID, supabase: client, userId: 'user-1', role: 'admin' },
  });
}

describe('ADU remove-page DELETE (spec 307)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('removing a page wipes its config + jobs + reels and strips the destination, keeping followers + analytics', async () => {
    const { client, tables } = makeDeleteFake();
    seedPage(tables);
    mockDeleteContext(client);

    const res = await DELETE(deleteRequest(CONFIG_ID), {
      params: Promise.resolve({ subdomain: 'ws1', id: CONFIG_ID }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });

    expect(tables['adu_configs']).toHaveLength(0);
    expect(tables['adu_posting_jobs']).toHaveLength(0);
    expect(tables['adu_reels']).toHaveLength(0);

    const dest = tables['destinations'][0] as Row;
    expect(dest['status']).toBe('disconnected');
    expect(dest['encrypted_destination_token']).toBeNull();
    expect(dest['timezone']).toBe('UTC');
    expect(dest['metadata']).toEqual({
      category: 'Digital creator',
      starting_followers: 100,
      current_followers: 150,
      followers_updated_at: '2026-12-05T00:00:00.000Z',
      analytics_updated_at: '2026-12-05T00:00:00.000Z',
    });
  });

  it('removing a page that is already gone 404s', async () => {
    const { client, tables } = makeDeleteFake();
    mockDeleteContext(client);

    const res = await DELETE(deleteRequest(CONFIG_ID), {
      params: Promise.resolve({ subdomain: 'ws1', id: CONFIG_ID }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Page not found.' });
    expect(tables['destinations']).toHaveLength(0);
  });

  it('a foreign id 404s before anything is deleted', async () => {
    const { client, tables } = makeDeleteFake();
    seedPage(tables);
    mockDeleteContext(client);

    const res = await DELETE(deleteRequest('99999999-9999-4999-8999-999999999999'), {
      params: Promise.resolve({ subdomain: 'ws1', id: '99999999-9999-4999-8999-999999999999' }),
    });
    expect(res.status).toBe(404);
    expect(tables['adu_configs']).toHaveLength(1);
    expect(tables['adu_posting_jobs']).toHaveLength(2);
    expect(tables['adu_reels']).toHaveLength(2);
    expect((tables['destinations'][0] as Row)['status']).toBe('active');
  });

  it('a wipe failure returns 500 and leaves the destination active', async () => {
    const { client, tables, hooks } = makeDeleteFake();
    seedPage(tables);
    hooks.failDeletesOn.add('adu_posting_jobs');
    mockDeleteContext(client);

    const res = await DELETE(deleteRequest(CONFIG_ID), {
      params: Promise.resolve({ subdomain: 'ws1', id: CONFIG_ID }),
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Could not remove this page.' });
    // Nothing was wiped and the destination is still active, so the
    // removal can be retried instead of reading as half-done.
    expect(tables['adu_configs']).toHaveLength(1);
    expect(tables['adu_posting_jobs']).toHaveLength(2);
    expect(tables['adu_reels']).toHaveLength(2);
    expect((tables['destinations'][0] as Row)['status']).toBe('active');
  });

  it('a strip failure returns 500 after the wipe — the page is already addable again', async () => {
    const { client, tables, hooks } = makeDeleteFake();
    seedPage(tables);
    hooks.failUpdatesOn.add('destinations');
    mockDeleteContext(client);

    const res = await DELETE(deleteRequest(CONFIG_ID), {
      params: Promise.resolve({ subdomain: 'ws1', id: CONFIG_ID }),
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Could not remove this page.' });
    // The wipe ran (config, jobs, reels gone), so the page has no
    // config left and is addable again — the failure is recoverable
    // through re-add, never limbo. The destination strip itself did
    // not apply.
    expect(tables['adu_configs']).toHaveLength(0);
    expect(tables['adu_posting_jobs']).toHaveLength(0);
    expect(tables['adu_reels']).toHaveLength(0);
    expect((tables['destinations'][0] as Row)['status']).toBe('active');
  });
});
