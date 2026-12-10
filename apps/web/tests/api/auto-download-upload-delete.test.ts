/**
 * ADU config DELETE tenant isolation: a foreign-workspace config id
 * must 404 and delete NOTHING. Before the fix, DELETE wiped the
 * foreign config's reels (unguarded delete by config_id) while the
 * workspace-filtered config delete no-op'd — one workspace could
 * destroy another workspace's reels.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { DELETE } from '../../src/app/api/tenant/[subdomain]/auto-download-upload/[id]/route';

type Row = Record<string, unknown>;

let db: Record<string, Row[]>;
let workspaceId = 'ws_1';

vi.mock('@/lib/server/adu', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/adu')>()),
  aduContext: vi.fn(async () => ({
    // Admin: the cap release is a no-op, so the test exercises the
    // wipe + strip purely.
    context: { workspaceId, supabase: fakeSupabase(), userId: 'user-1', role: 'admin' },
  })),
  loadAduConfigView: vi.fn(),
}));

interface Filter {
  col: string;
  val: unknown;
}

class FakeBuilder {
  filters: Filter[] = [];
  private mode: 'select' | 'delete' | 'update' = 'select';
  private patch: Row | null = null;
  constructor(
    private readonly table: string,
    private readonly store: Record<string, Row[]>
  ) {}

  select() {
    this.mode = 'select';
    return this;
  }

  delete() {
    this.mode = 'delete';
    return this;
  }

  update(patch: Row) {
    this.mode = 'update';
    this.patch = patch;
    return this;
  }

  eq(col: string, val: unknown) {
    this.filters.push({ col, val });
    return this;
  }

  async maybeSingle() {
    const rows = (this.store[this.table] ?? []).filter((row) =>
      this.filters.every((f) => row[f.col] === f.val)
    );
    return { data: rows[0] ?? null, error: null };
  }

  // Thenable so `await builder` executes a delete / update and
  // resolves { error }.
  then(resolve: (value: { error: null }) => void) {
    if (this.mode === 'delete') {
      this.store[this.table] = (this.store[this.table] ?? []).filter(
        (row) => !this.filters.every((f) => row[f.col] === f.val)
      );
    }
    if (this.mode === 'update') {
      for (const row of this.store[this.table] ?? []) {
        if (this.filters.every((f) => row[f.col] === f.val)) {
          Object.assign(row, this.patch);
        }
      }
    }
    resolve({ error: null });
  }
}

function fakeSupabase() {
  return {
    from: (table: string) => new FakeBuilder(table, db),
  };
}

function deleteRequest(id: string) {
  return new NextRequest(
    `http://localhost:3000/api/tenant/acme/auto-download-upload/${id}`,
    { method: 'DELETE' }
  );
}

describe('DELETE /auto-download-upload/[id]', () => {
  beforeEach(() => {
    workspaceId = 'ws_1';
    db = {
      destinations: [
        {
          id: 'dest_own',
          workspace_id: 'ws_1',
          section: 'adu',
          status: 'active',
          encrypted_destination_token: 'enc-token',
          timezone: 'Asia/Karachi',
          metadata: {
            category: 'Digital creator',
            fb_status: 'invalid_token',
            starting_followers: 100,
            current_followers: 150,
          },
        },
      ],
      adu_configs: [
        { id: 'cfg_own', workspace_id: 'ws_1', destination_id: 'dest_own' },
        { id: 'cfg_foreign', workspace_id: 'ws_other' },
      ],
      adu_posting_jobs: [
        { id: 'j1', config_id: 'cfg_own', reel_id: 'r1' },
        { id: 'j2', config_id: 'cfg_foreign', reel_id: 'r2' },
      ],
      adu_reels: [
        { id: 'r1', config_id: 'cfg_own' },
        { id: 'r2', config_id: 'cfg_foreign' },
        { id: 'r3', config_id: 'cfg_foreign' },
      ],
    };
  });

  it('deletes an own config and only its reels', async () => {
    const res = await DELETE(deleteRequest('cfg_own'), {
      params: Promise.resolve({ subdomain: 'acme', id: 'cfg_own' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(db.adu_configs.map((r) => r.id)).toEqual(['cfg_foreign']);
    expect(db.adu_reels.map((r) => r.id)).toEqual(['r2', 'r3']);
    // Spec 307: the wipe also deletes the published job history,
    // and the strip disconnects the destination while keeping its
    // followers — the foreign rows are untouched by both.
    expect(db.adu_posting_jobs.map((r) => r.id)).toEqual(['j2']);
    const dest = db.destinations[0] as Row;
    expect(dest['status']).toBe('disconnected');
    expect(dest['encrypted_destination_token']).toBeNull();
    expect(dest['metadata']).toEqual({
      category: 'Digital creator',
      starting_followers: 100,
      current_followers: 150,
    });
  });

  it('returns 404 and deletes nothing for a foreign-workspace config id', async () => {
    const res = await DELETE(deleteRequest('cfg_foreign'), {
      params: Promise.resolve({ subdomain: 'acme', id: 'cfg_foreign' }),
    });
    expect(res.status).toBe(404);
    expect(db.adu_configs.map((r) => r.id)).toEqual(['cfg_own', 'cfg_foreign']);
    expect(db.adu_reels.map((r) => r.id)).toEqual(['r1', 'r2', 'r3']);
    expect(db.adu_posting_jobs.map((r) => r.id)).toEqual(['j1', 'j2']);
    expect((db.destinations[0] as Row)['status']).toBe('active');
  });

  it('returns 404 and deletes nothing for a nonexistent config id', async () => {
    const res = await DELETE(deleteRequest('cfg_missing'), {
      params: Promise.resolve({ subdomain: 'acme', id: 'cfg_missing' }),
    });
    expect(res.status).toBe(404);
    expect(db.adu_configs).toHaveLength(2);
    expect(db.adu_reels).toHaveLength(3);
    expect(db.adu_posting_jobs).toHaveLength(2);
  });
});
