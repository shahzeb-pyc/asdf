import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { signSessionToken } from '@fbuploadpro/contracts';
import { handleBatchMedia } from '../../src/app/api/tenant/[subdomain]/media/batch/route';
import { MockStorageProvider } from '../helpers/mock-storage';
import type { DatabaseClient, IStorageService } from '@fbuploadpro/contracts';

const TEST_SECRET = 'super-secret-session-signing-key-minimum-32-chars-long';

/**
 * Minimal Supabase mock for the batch handler's chains:
 * .from('media_items').select(...).eq('user_id', …).in('id', …)
 * (awaited directly) and
 * .from('media_items').delete().eq('user_id', …).in('id', …).
 * A delete actually removes rows from the backing store, so
 * "row kept" is asserted against real state, not just a call count.
 */
function createBatchSupabaseMock(initialRows: Record<string, unknown>[]) {
  const rows = initialRows.map((r) => ({ ...r }));
  const deleteCalls: Array<{ table: string; ids: unknown[] }> = [];
  const mock = {
    from: (table: string) => {
      const eqs: [string, unknown][] = [];
      const ins: [string, unknown[]][] = [];
      let isDelete = false;
      const chain: any = {
        select: () => chain,
        eq: (col: string, val: unknown) => {
          eqs.push([col, val]);
          return chain;
        },
        in: (col: string, vals: unknown[]) => {
          ins.push([col, vals]);
          return chain;
        },
        delete: () => {
          isDelete = true;
          return chain;
        },
        then: (resolve: (v: unknown) => void) => {
          const matched = rows.filter(
            (r) =>
              eqs.every(([c, v]) => r[c] === v) &&
              ins.every(([c, vs]) => vs.includes(r[c]))
          );
          if (isDelete) {
            for (const m of matched) rows.splice(rows.indexOf(m), 1);
            deleteCalls.push({
              table,
              ids: ins.find(([c]) => c === 'id')?.[1] ?? [],
            });
            resolve({ data: null, error: null });
            return;
          }
          resolve({ data: matched, error: null });
        },
      };
      return chain;
    },
  };
  return { mock, rows, deleteCalls };
}

describe('Media Batch Operations (POST /api/tenant/[subdomain]/media/batch)', () => {
  const userId = '11111111-1111-4111-a111-111111111111';
  const folderId = '22222222-2222-4222-a222-222222222222';
  const mediaId1 = '33333333-3333-4333-a333-333333333333';
  const mediaId2 = '44444444-4444-4444-a444-444444444444';
  let validSessionCookie: string;
  let mockStorage: MockStorageProvider;

  beforeEach(async () => {
    process.env.SESSION_SECRET = TEST_SECRET;
    mockStorage = new MockStorageProvider();

    const token = await signSessionToken(
      {
        userId,
        email: 'alexander@gmail.com',
        name: 'Alex Acme',
        subdomain: 'acme',
        role: 'user',
        status: 'active',
      },
      TEST_SECRET
    );
    validSessionCookie = `fbup_session=${token}`;
  });

  it('rejects unauthenticated requests with 401 and cross-tenant requests with 403', async () => {
    const unauthReq = new NextRequest('http://localhost:3000/api/tenant/acme/media/batch', {
      method: 'POST',
      body: JSON.stringify({ action: 'delete', mediaIds: [mediaId1] }),
    });
    expect((await handleBatchMedia(unauthReq, 'acme')).status).toBe(401);

    const crossReq = new NextRequest('http://localhost:3000/api/tenant/other/media/batch', {
      method: 'POST',
      headers: { cookie: validSessionCookie },
      body: JSON.stringify({ action: 'delete', mediaIds: [mediaId1] }),
    });
    expect((await handleBatchMedia(crossReq, 'other')).status).toBe(403);
  });

  it('moves multiple media items into a target folder owned by user', async () => {
    const mockDb: Partial<DatabaseClient> = {
      query: vi.fn().mockImplementation((sql: string) => {
        if (sql.includes('SELECT id FROM media_folders')) {
          return Promise.resolve([{ id: folderId }]);
        }
        if (sql.includes('UPDATE media_items')) {
          return Promise.resolve([{ id: mediaId1 }, { id: mediaId2 }]);
        }
        return Promise.resolve([]);
      }),
    };

    const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/batch', {
      method: 'POST',
      headers: { cookie: validSessionCookie },
      body: JSON.stringify({
        action: 'move',
        mediaIds: [mediaId1, mediaId2],
        folderId,
      }),
    });

    const res = await handleBatchMedia(req, 'acme', mockDb as DatabaseClient);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toEqual({
      success: true,
      action: 'move',
      affectedCount: 2,
    });
  });

  it('returns 404 FOLDER_NOT_FOUND when moving media to a folder not owned by user', async () => {
    const mockDb: Partial<DatabaseClient> = {
      query: vi.fn().mockResolvedValue([]),
    };

    const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/batch', {
      method: 'POST',
      headers: { cookie: validSessionCookie },
      body: JSON.stringify({
        action: 'move',
        mediaIds: [mediaId1],
        folderId,
      }),
    });

    const res = await handleBatchMedia(req, 'acme', mockDb as DatabaseClient);
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('FOLDER_NOT_FOUND');
  });

  it('updates captionText in batch for multiple media items', async () => {
    const mockDb: Partial<DatabaseClient> = {
      query: vi.fn().mockResolvedValue([{ id: mediaId1 }, { id: mediaId2 }]),
    };

    const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/batch', {
      method: 'POST',
      headers: { cookie: validSessionCookie },
      body: JSON.stringify({
        action: 'caption',
        mediaIds: [mediaId1, mediaId2],
        captionText: 'Unified campaign caption',
      }),
    });

    const res = await handleBatchMedia(req, 'acme', mockDb as DatabaseClient);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toEqual({
      success: true,
      action: 'caption',
      affectedCount: 2,
    });
  });

  it('deletes multiple media items and purges storage_key and thumbnail_key', async () => {
    const mockDb: Partial<DatabaseClient> = {
      query: vi.fn().mockImplementation((sql: string) => {
        if (sql.includes('SELECT id, storage_key, thumbnail_key')) {
          return Promise.resolve([
            {
              id: mediaId1,
              storage_key: 'users/111/media/1.mp4',
              thumbnail_key: 'users/111/thumbnails/1.webp',
            },
            {
              id: mediaId2,
              storage_key: 'users/111/media/2.png',
              thumbnail_key: null,
            },
          ]);
        }
        return Promise.resolve([]);
      }),
    };

    const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/batch', {
      method: 'POST',
      headers: { cookie: validSessionCookie },
      body: JSON.stringify({
        action: 'delete',
        mediaIds: [mediaId1, mediaId2],
      }),
    });

    const res = await handleBatchMedia(req, 'acme', mockDb as DatabaseClient, mockStorage);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toEqual({
      success: true,
      action: 'delete',
      affectedCount: 2,
    });
    expect(mockStorage.deletedKeys.has('users/111/media/1.mp4')).toBe(true);
    expect(mockStorage.deletedKeys.has('users/111/thumbnails/1.webp')).toBe(true);
    expect(mockStorage.deletedKeys.has('users/111/media/2.png')).toBe(true);
  });

  it('keeps the rows whose storage delete failed and answers 500 with failedKeys (spec 281 §7.4)', async () => {
    const queryMock = vi.fn().mockImplementation((sql: string) => {
      if (sql.includes('SELECT id, storage_key, thumbnail_key')) {
        return Promise.resolve([
          {
            id: mediaId1,
            storage_key: 'users/111/media/1.mp4',
            thumbnail_key: 'users/111/thumbnails/1.webp',
          },
          {
            id: mediaId2,
            storage_key: 'users/111/media/2.png',
            thumbnail_key: null,
          },
        ]);
      }
      return Promise.resolve([]);
    });
    const mockDb: Partial<DatabaseClient> = { query: queryMock };
    // Only item 1's thumbnail delete throws: item 2 deletes fully,
    // item 1 keeps its row even though its media object deleted.
    const deleteObject = vi.fn(async (key: string) => {
      if (key === 'users/111/thumbnails/1.webp') throw new Error('InternalError');
    });
    const storage = { deleteObject } as unknown as IStorageService;

    const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/batch', {
      method: 'POST',
      headers: { cookie: validSessionCookie },
      body: JSON.stringify({
        action: 'delete',
        mediaIds: [mediaId1, mediaId2],
      }),
    });

    const res = await handleBatchMedia(req, 'acme', mockDb as DatabaseClient, storage);
    expect(res.status).toBe(500);
    const data = await res.json();
    expect(data.error).toBe('STORAGE_DELETE_FAILED');
    expect(data.failedKeys).toEqual(['users/111/thumbnails/1.webp']);
    expect(data.affectedCount).toBe(1);
    // Only the fully-deleted item's row is removed.
    const deletes = queryMock.mock.calls.filter(([sql]) =>
      String(sql).includes('DELETE FROM media_items')
    );
    expect(deletes).toHaveLength(1);
    expect(deletes[0][1]).toEqual([userId, [mediaId2]]);
    // The failed key was attempted (and the media key too).
    expect(deleteObject).toHaveBeenCalledWith('users/111/media/1.mp4');
    expect(deleteObject).toHaveBeenCalledWith('users/111/media/2.png');
  });

  it('deletes no rows at all when every storage delete fails', async () => {
    const queryMock = vi.fn().mockImplementation((sql: string) => {
      if (sql.includes('SELECT id, storage_key, thumbnail_key')) {
        return Promise.resolve([
          {
            id: mediaId1,
            storage_key: 'users/111/media/1.mp4',
            thumbnail_key: null,
          },
        ]);
      }
      return Promise.resolve([]);
    });
    const mockDb: Partial<DatabaseClient> = { query: queryMock };
    const storage = {
      deleteObject: vi.fn(async () => {
        throw new Error('InternalError');
      }),
    } as unknown as IStorageService;

    const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/batch', {
      method: 'POST',
      headers: { cookie: validSessionCookie },
      body: JSON.stringify({
        action: 'delete',
        mediaIds: [mediaId1],
      }),
    });

    const res = await handleBatchMedia(req, 'acme', mockDb as DatabaseClient, storage);
    expect(res.status).toBe(500);
    const data = await res.json();
    expect(data.error).toBe('STORAGE_DELETE_FAILED');
    expect(data.failedKeys).toEqual(['users/111/media/1.mp4']);
    expect(data.affectedCount).toBe(0);
    expect(
      queryMock.mock.calls.filter(([sql]) => String(sql).includes('DELETE FROM media_items'))
    ).toHaveLength(0);
  });

  it('keeps the rows whose storage delete failed and answers 500 with failedKeys on the Supabase path (spec 281 §10.3)', async () => {
    const { mock, rows, deleteCalls } = createBatchSupabaseMock([
      {
        id: mediaId1,
        user_id: userId,
        storage_key: 'users/111/media/1.mp4',
        thumbnail_key: 'users/111/thumbnails/1.webp',
      },
      {
        id: mediaId2,
        user_id: userId,
        storage_key: 'users/111/media/2.png',
        thumbnail_key: null,
      },
    ]);
    // Only item 1's thumbnail delete throws: item 2 deletes fully,
    // item 1 keeps its row even though its media object deleted —
    // the Dec 3–5 shape, on the live Supabase path.
    const deleteObject = vi.fn(async (key: string) => {
      if (key === 'users/111/thumbnails/1.webp') throw new Error('InternalError');
    });
    const storage = { deleteObject } as unknown as IStorageService;

    const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/batch', {
      method: 'POST',
      headers: { cookie: validSessionCookie },
      body: JSON.stringify({
        action: 'delete',
        mediaIds: [mediaId1, mediaId2],
      }),
    });

    const res = await handleBatchMedia(req, 'acme', mock as never, storage);
    expect(res.status).toBe(500);
    const data = await res.json();
    expect(data.error).toBe('STORAGE_DELETE_FAILED');
    expect(data.failedKeys).toEqual(['users/111/thumbnails/1.webp']);
    expect(data.affectedCount).toBe(1);
    // Only the fully-deleted item's row is removed.
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0].ids).toEqual([mediaId2]);
    expect(rows.map((r) => r.id)).toEqual([mediaId1]);
    // The failed key was attempted (and the media key too).
    expect(deleteObject).toHaveBeenCalledWith('users/111/media/1.mp4');
    expect(deleteObject).toHaveBeenCalledWith('users/111/media/2.png');
  });
});
