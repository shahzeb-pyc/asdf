import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { signSessionToken } from '@fbuploadpro/contracts';
import {
  handleListFolders,
  handleCreateFolder,
} from '../../src/app/api/tenant/[subdomain]/media/folders/route';
import {
  handleUpdateFolder,
  handleDeleteFolder,
} from '../../src/app/api/tenant/[subdomain]/media/folders/[folderId]/route';
import { handleFolderPaths } from '../../src/app/api/tenant/[subdomain]/media/folders/paths/route';
import { handleFolderImpact } from '../../src/app/api/tenant/[subdomain]/media/folders/[folderId]/impact/route';
import { MockStorageProvider } from '../helpers/mock-storage';
import type { DatabaseClient, IStorageService } from '@fbuploadpro/contracts';

const TEST_SECRET = 'super-secret-session-signing-key-minimum-32-chars-long';

describe('Nested Media Folders CRUD, Reparenting & Cascading Deletion', () => {
  const userId = '11111111-1111-4111-a111-111111111111';
  const folderId = '22222222-2222-4222-a222-222222222222';
  const childFolderId = '33333333-3333-4333-a333-333333333333';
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

  describe('List Folder Children (GET /api/tenant/[subdomain]/media/folders)', () => {
    it('rejects unauthenticated requests with 401 Unauthorized', async () => {
      const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/folders');
      const res = await handleListFolders(req, 'acme');
      expect(res.status).toBe(401);
    });

    it('rejects a non-UUID parentId with 400 instead of scanning', async () => {
      const req = new NextRequest(
        'http://localhost:3000/api/tenant/acme/media/folders?parentId=not-a-folder',
        { headers: { cookie: validSessionCookie } }
      );
      const res = await handleListFolders(req, 'acme');
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('INVALID_QUERY');
    });

    it('returns only the requested level with counts and unorganizedCount', async () => {
      const queries: Array<{ sql: string; params: unknown[] }> = [];
      const mockDb: Partial<DatabaseClient> = {
        query: vi.fn().mockImplementation((sql: string, params: unknown[] = []) => {
          queries.push({ sql, params });
          if (sql.includes('WITH children AS')) {
            const parentId = params[1] as string | null;
            if (parentId === folderId) {
              return Promise.resolve([
                {
                  id: childFolderId,
                  user_id: userId,
                  parent_id: folderId,
                  name: 'Week 1 Reels',
                  item_count: 4,
                  subfolder_count: 0,
                  created_at: new Date('2026-10-08T10:00:00Z'),
                  updated_at: new Date('2026-10-08T10:00:00Z'),
                },
              ]);
            }
            return Promise.resolve([
              {
                id: folderId,
                user_id: userId,
                parent_id: null,
                name: 'Spring Campaigns',
                item_count: 8,
                subfolder_count: 1,
                created_at: new Date('2026-10-07T10:00:00Z'),
                updated_at: new Date('2026-10-07T10:00:00Z'),
              },
            ]);
          }
          if (sql.includes('folder_id IS NULL')) {
            return Promise.resolve([{ unorganized_count: 3 }]);
          }
          return Promise.resolve([]);
        }),
      };

      const rootReq = new NextRequest('http://localhost:3000/api/tenant/acme/media/folders', {
        headers: { cookie: validSessionCookie },
      });
      const rootRes = await handleListFolders(rootReq, 'acme', mockDb as DatabaseClient);
      expect(rootRes.status).toBe(200);
      const root = await rootRes.json();
      expect(root.parentId).toBeNull();
      expect(root.folders).toHaveLength(1);
      expect(root.folders[0]).toMatchObject({
        id: folderId,
        name: 'Spring Campaigns',
        parentId: null,
        itemCount: 8,
        subfolderCount: 1,
      });
      expect(root.unorganizedCount).toBe(3);

      const childReq = new NextRequest(
        `http://localhost:3000/api/tenant/acme/media/folders?parentId=${folderId}`,
        { headers: { cookie: validSessionCookie } }
      );
      const childRes = await handleListFolders(childReq, 'acme', mockDb as DatabaseClient);
      expect(childRes.status).toBe(200);
      const child = await childRes.json();
      expect(child.parentId).toBe(folderId);
      expect(child.folders).toHaveLength(1);
      expect(child.folders[0]).toMatchObject({
        id: childFolderId,
        parentId: folderId,
        itemCount: 4,
        subfolderCount: 0,
      });

      // One grouped children query + one unorganized count per level;
      // no whole-tree folder scan and no per-item tally paging.
      expect(queries).toHaveLength(4);
      expect(queries.filter((q) => q.sql.includes('WITH children AS'))).toHaveLength(2);
      expect(queries.some((q) => /ORDER BY id\s+LIMIT/i.test(q.sql))).toBe(false);
    });

    // Supabase double for the children RPC + unorganized head count.
    // It computes the same grouped counts the SQL function returns,
    // while recording calls so tests can prove the request count is
    // constant and no PostgREST paging/tally happens.
    function createListMock(
      folders: Array<Record<string, unknown>>,
      itemFolderIds: Array<string | null>
    ) {
      const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
      const fromCalls: string[] = [];
      const selectCalls: Array<{ table: string; columns: unknown; options?: unknown }> = [];
      const mockSupabase = {
        rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
          rpcCalls.push({ fn, args });
          if (fn !== 'media_folder_children') {
            return { data: null, error: { message: `unexpected rpc ${fn}` } };
          }
          const parentId = args.p_parent_id as string | null;
          const children = folders
            .filter((folder) => (folder.parent_id ?? null) === parentId)
            .map((folder) => ({
              ...folder,
              item_count: itemFolderIds.filter((id) => id === folder.id).length,
              subfolder_count: folders.filter(
                (candidate) => candidate.parent_id === folder.id
              ).length,
            }));
          return { data: children, error: null };
        }),
        from: vi.fn((table: string) => {
          fromCalls.push(table);
          return {
            select: vi.fn((columns: unknown, options?: unknown) => {
              selectCalls.push({ table, columns, options });
              const chain: any = {
                eq: vi.fn().mockReturnValue(null),
                is: vi.fn().mockResolvedValue({
                  data: null,
                  count: itemFolderIds.filter((id) => id === null).length,
                  error: null,
                }),
              };
              chain.eq = vi.fn().mockReturnValue(chain);
              return chain;
            }),
          };
        }),
      };
      return { mockSupabase, rpcCalls, fromCalls, selectCalls };
    }

    function makeFolder(id: string, name: string, parent_id: string | null = null) {
      return {
        id,
        user_id: userId,
        parent_id,
        name,
        created_at: new Date('2026-10-07T10:00:00Z'),
        updated_at: new Date('2026-10-07T10:00:00Z'),
      };
    }

    it('counts items in one grouped RPC plus one head count', async () => {
      const folders = [makeFolder(folderId, 'Campaigns')];
      const itemFolderIds: Array<string | null> = [
        ...Array<string>(12).fill(folderId),
        ...Array<null>(5).fill(null),
      ];
      const { mockSupabase, rpcCalls, fromCalls, selectCalls } = createListMock(
        folders,
        itemFolderIds
      );

      const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/folders', {
        headers: { cookie: validSessionCookie },
      });
      const res = await handleListFolders(req, 'acme', mockSupabase as any);

      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.parentId).toBeNull();
      expect(data.folders).toHaveLength(1);
      expect(data.folders[0].itemCount).toBe(12);
      expect(data.unorganizedCount).toBe(5);
      expect(rpcCalls).toEqual([
        {
          fn: 'media_folder_children',
          args: { p_user_id: userId, p_parent_id: null },
        },
      ]);
      expect(fromCalls).toEqual(['media_items']);
      expect(selectCalls).toEqual([
        {
          table: 'media_items',
          columns: 'id',
          options: { count: 'exact', head: true },
        },
      ]);
    });

    it('issues a constant number of DB calls regardless of folder count', async () => {
      for (const folderCount of [0, 1, 5, 25]) {
        const folders = Array.from({ length: folderCount }, (_, i) =>
          makeFolder(`11111111-1111-4111-a111-${String(i).padStart(12, '0')}`, `Folder ${i}`)
        );
        const itemFolderIds: Array<string | null> =
          folderCount > 0 ? [folders[0].id as string, null, null] : [null, null];
        const { mockSupabase, rpcCalls, fromCalls } = createListMock(
          folders,
          itemFolderIds
        );

        const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/folders', {
          headers: { cookie: validSessionCookie },
        });
        const res = await handleListFolders(req, 'acme', mockSupabase as any);

        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.folders).toHaveLength(folderCount);
        expect(rpcCalls).toHaveLength(1);
        expect(fromCalls).toEqual(['media_items']);
        if (folderCount > 0) {
          expect(data.folders[0].itemCount).toBe(1);
          expect(data.folders.slice(1).every((f: any) => f.itemCount === 0)).toBe(true);
        }
        expect(data.unorganizedCount).toBe(2);
      }
    });

    it('returns correct counts at root and nested levels, including empty folders', async () => {
      const emptyFolderId = '44444444-4444-4444-a444-444444444444';
      const folders = [
        makeFolder(folderId, 'Parent'),
        makeFolder(childFolderId, 'Child', folderId),
        makeFolder(emptyFolderId, 'Empty'),
      ];
      const itemFolderIds: Array<string | null> = [
        folderId,
        folderId,
        childFolderId,
        childFolderId,
        childFolderId,
        null,
        null,
        null,
        null,
      ];
      const { mockSupabase } = createListMock(folders, itemFolderIds);

      const rootReq = new NextRequest('http://localhost:3000/api/tenant/acme/media/folders', {
        headers: { cookie: validSessionCookie },
      });
      const rootRes = await handleListFolders(rootReq, 'acme', mockSupabase as any);
      expect(rootRes.status).toBe(200);
      const root = await rootRes.json();
      expect(root.folders.map((f: any) => f.id)).toEqual([folderId, emptyFolderId]);
      const rootById = new Map<string, any>(
        root.folders.map((f: any) => [f.id, f] as [string, any])
      );
      expect(rootById.get(folderId)).toMatchObject({
        itemCount: 2,
        subfolderCount: 1,
        parentId: null,
      });
      expect(rootById.get(emptyFolderId)).toMatchObject({
        itemCount: 0,
        subfolderCount: 0,
        parentId: null,
      });
      expect(root.unorganizedCount).toBe(4);

      const childReq = new NextRequest(
        `http://localhost:3000/api/tenant/acme/media/folders?parentId=${folderId}`,
        { headers: { cookie: validSessionCookie } }
      );
      const childRes = await handleListFolders(childReq, 'acme', mockSupabase as any);
      expect(childRes.status).toBe(200);
      const child = await childRes.json();
      expect(child.parentId).toBe(folderId);
      expect(child.folders).toHaveLength(1);
      expect(child.folders[0]).toMatchObject({
        id: childFolderId,
        itemCount: 3,
        subfolderCount: 0,
        parentId: folderId,
      });
    });

    it('fails loud when the grouped-count RPC errors', async () => {
      const mockSupabase = {
        rpc: vi.fn().mockResolvedValue({
          data: null,
          error: { message: 'function unavailable' },
        }),
        from: vi.fn(() => ({
          select: vi.fn(() => {
            const chain: any = {
              eq: vi.fn(),
              is: vi.fn().mockResolvedValue({ data: null, count: 0, error: null }),
            };
            chain.eq.mockReturnValue(chain);
            return chain;
          }),
        })),
      };
      const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/folders', {
        headers: { cookie: validSessionCookie },
      });
      const res = await handleListFolders(req, 'acme', mockSupabase as any);
      expect(res.status).toBe(500);
    });
  });

  describe('Folder Paths and Impact (spec 351)', () => {
    it('returns root-first ancestry and an empty path for an unknown folder', async () => {
      const unknownFolderId = '99999999-9999-4999-a999-999999999999';
      const mockDb: Partial<DatabaseClient> = {
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('WITH RECURSIVE chain AS')) {
            return Promise.resolve([
              {
                folder_id: childFolderId,
                depth: 0,
                id: childFolderId,
                parent_id: folderId,
                name: 'Week 1 Reels',
              },
              {
                folder_id: childFolderId,
                depth: 1,
                id: folderId,
                parent_id: null,
                name: 'Spring Campaigns',
              },
            ]);
          }
          return Promise.resolve([]);
        }),
      };
      const req = new NextRequest(
        'http://localhost:3000/api/tenant/acme/media/folders/paths',
        {
          method: 'POST',
          headers: { cookie: validSessionCookie },
          body: JSON.stringify({ folderIds: [childFolderId, unknownFolderId] }),
        }
      );
      const res = await handleFolderPaths(req, 'acme', mockDb as DatabaseClient);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        paths: [
          {
            folderId: childFolderId,
            path: [
              { id: folderId, parentId: null, name: 'Spring Campaigns' },
              { id: childFolderId, parentId: folderId, name: 'Week 1 Reels' },
            ],
          },
          { folderId: unknownFolderId, path: [] },
        ],
      });
    });

    it('rejects an invalid paths body', async () => {
      const req = new NextRequest(
        'http://localhost:3000/api/tenant/acme/media/folders/paths',
        {
          method: 'POST',
          headers: { cookie: validSessionCookie },
          body: JSON.stringify({ folderIds: [] }),
        }
      );
      const res = await handleFolderPaths(req, 'acme');
      expect(res.status).toBe(400);
    });

    it('returns exact recursive impact and 404 for a folder not owned', async () => {
      const ownedDb: Partial<DatabaseClient> = {
        query: vi.fn().mockResolvedValue([
          { subfolder_count: 3, total_media_count: 14 },
        ]),
      };
      const req = new NextRequest(
        `http://localhost:3000/api/tenant/acme/media/folders/${folderId}/impact`,
        { headers: { cookie: validSessionCookie } }
      );
      const res = await handleFolderImpact(
        req,
        'acme',
        folderId,
        ownedDb as DatabaseClient
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        folderId,
        subfolderCount: 3,
        totalMediaCount: 14,
      });

      const missingDb: Partial<DatabaseClient> = {
        query: vi.fn().mockResolvedValue([]),
      };
      const missingRes = await handleFolderImpact(
        req,
        'acme',
        folderId,
        missingDb as DatabaseClient
      );
      expect(missingRes.status).toBe(404);

      // A non-UUID folderId answers the same 404 and never reaches
      // the RPC's uuid parameter (which would surface as a 500).
      const invalidDb: Partial<DatabaseClient> = {
        query: vi.fn().mockResolvedValue([]),
      };
      const invalidRes = await handleFolderImpact(
        req,
        'acme',
        'not-a-uuid',
        invalidDb as DatabaseClient
      );
      expect(invalidRes.status).toBe(404);
      expect(invalidDb.query).not.toHaveBeenCalled();
    });
  });

  describe('Create Folder (POST /api/tenant/[subdomain]/media/folders)', () => {
    it('creates new root or nested folder and returns 201 Created', async () => {
      const mockDb: Partial<DatabaseClient> = {
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('SELECT id FROM media_folders')) {
            return Promise.resolve([{ id: folderId }]);
          }
          if (sql.includes('INSERT INTO media_folders')) {
            return Promise.resolve([
              {
                id: childFolderId,
                user_id: userId,
                parent_id: folderId,
                name: 'Subfolder Reels',
                created_at: new Date('2026-10-07T10:00:00Z'),
                updated_at: new Date('2026-10-07T10:00:00Z'),
              },
            ]);
          }
          return Promise.resolve([]);
        }),
      };

      const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/folders', {
        method: 'POST',
        headers: { cookie: validSessionCookie },
        body: JSON.stringify({ name: 'Subfolder Reels', parentId: folderId }),
      });
      const res = await handleCreateFolder(req, 'acme', mockDb as DatabaseClient);

      expect(res.status).toBe(201);
      const data = await res.json();
      expect(data.id).toBe(childFolderId);
      expect(data.parentId).toBe(folderId);
      expect(data.name).toBe('Subfolder Reels');
      expect(data.itemCount).toBe(0);
      expect(data.subfolderCount).toBe(0);
    });

    it('returns 404 PARENT_FOLDER_NOT_FOUND when parentId does not belong to user', async () => {
      const mockDb: Partial<DatabaseClient> = {
        query: vi.fn().mockResolvedValue([]),
      };

      const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/folders', {
        method: 'POST',
        headers: { cookie: validSessionCookie },
        body: JSON.stringify({ name: 'Orphan Subfolder', parentId: folderId }),
      });
      const res = await handleCreateFolder(req, 'acme', mockDb as DatabaseClient);

      expect(res.status).toBe(404);
      const data = await res.json();
      expect(data.error).toBe('PARENT_FOLDER_NOT_FOUND');
    });

    it('rejects duplicate sibling folder name with 409 Conflict', async () => {
      const mockDb: Partial<DatabaseClient> = {
        query: vi.fn().mockRejectedValue({ code: '23505' }),
      };

      const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/folders', {
        method: 'POST',
        headers: { cookie: validSessionCookie },
        body: JSON.stringify({ name: 'Product Launches' }),
      });
      const res = await handleCreateFolder(req, 'acme', mockDb as DatabaseClient);

      expect(res.status).toBe(409);
      const data = await res.json();
      expect(data.error).toBe('FOLDER_NAME_ALREADY_EXISTS');
    });
  });

  describe('Update Folder (PATCH /api/tenant/[subdomain]/media/folders/[folderId])', () => {
    it('updates folder name and returns subfolderCount and itemCount', async () => {
      const mockDb: Partial<DatabaseClient> = {
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('SELECT id, user_id, parent_id')) {
            return Promise.resolve([
              {
                id: folderId,
                user_id: userId,
                parent_id: null,
                name: 'Old Name',
                created_at: new Date('2026-10-07T10:00:00Z'),
                updated_at: new Date('2026-10-07T10:00:00Z'),
              },
            ]);
          }
          if (sql.includes('UPDATE media_folders')) {
            return Promise.resolve([
              {
                id: folderId,
                user_id: userId,
                parent_id: null,
                name: 'Renamed Folder',
                created_at: new Date('2026-10-07T10:00:00Z'),
                updated_at: new Date('2026-10-07T11:00:00Z'),
              },
            ]);
          }
          if (sql.includes('COUNT(*)::int AS item_count')) {
            return Promise.resolve([{ item_count: 5 }]);
          }
          if (sql.includes('COUNT(*)::int AS subfolder_count')) {
            return Promise.resolve([{ subfolder_count: 2 }]);
          }
          return Promise.resolve([]);
        }),
      };

      const req = new NextRequest(`http://localhost:3000/api/tenant/acme/media/folders/${folderId}`, {
        method: 'PATCH',
        headers: { cookie: validSessionCookie },
        body: JSON.stringify({ name: 'Renamed Folder' }),
      });
      const res = await handleUpdateFolder(req, 'acme', folderId, mockDb as DatabaseClient);

      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.name).toBe('Renamed Folder');
      expect(data.itemCount).toBe(5);
      expect(data.subfolderCount).toBe(2);
    });

    it('rejects moving a folder into itself or one of its descendant subfolders with 400 INVALID_FOLDER_HIERARCHY', async () => {
      const mockDb: Partial<DatabaseClient> = {
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('SELECT id, user_id, parent_id')) {
            return Promise.resolve([{ id: folderId, user_id: userId, parent_id: null, name: 'Parent' }]);
          }
          if (sql.includes('WITH RECURSIVE descendants')) {
            return Promise.resolve([{ id: childFolderId }]);
          }
          if (sql.includes('SELECT id FROM media_folders')) {
            return Promise.resolve([{ id: childFolderId }]);
          }
          return Promise.resolve([]);
        }),
      };

      // Self-parenting check
      const selfReq = new NextRequest(`http://localhost:3000/api/tenant/acme/media/folders/${folderId}`, {
        method: 'PATCH',
        headers: { cookie: validSessionCookie },
        body: JSON.stringify({ parentId: folderId }),
      });
      const selfRes = await handleUpdateFolder(selfReq, 'acme', folderId, mockDb as DatabaseClient);
      expect(selfRes.status).toBe(400);
      expect((await selfRes.json()).error).toBe('INVALID_FOLDER_HIERARCHY');

      // Descendant cycle check
      const cycleReq = new NextRequest(`http://localhost:3000/api/tenant/acme/media/folders/${folderId}`, {
        method: 'PATCH',
        headers: { cookie: validSessionCookie },
        body: JSON.stringify({ parentId: childFolderId }),
      });
      const cycleRes = await handleUpdateFolder(cycleReq, 'acme', folderId, mockDb as DatabaseClient);
      expect(cycleRes.status).toBe(400);
      expect((await cycleRes.json()).error).toBe('INVALID_FOLDER_HIERARCHY');
    });

    it('returns 404 when folder is not found', async () => {
      const mockDb: Partial<DatabaseClient> = {
        query: vi.fn().mockResolvedValue([]),
      };

      const req = new NextRequest(`http://localhost:3000/api/tenant/acme/media/folders/${folderId}`, {
        method: 'PATCH',
        headers: { cookie: validSessionCookie },
        body: JSON.stringify({ name: 'Nonexistent' }),
      });
      const res = await handleUpdateFolder(req, 'acme', folderId, mockDb as DatabaseClient);

      expect(res.status).toBe(404);
    });
  });

  describe('Delete Folder Destructively with Storage Purge (DELETE /api/tenant/[subdomain]/media/folders/[folderId])', () => {
    it('recursively collects subfolder tree, purges all contained media storage keys, and deletes DB rows', async () => {
      const mockDb: Partial<DatabaseClient> = {
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('WITH RECURSIVE folder_tree')) {
            return Promise.resolve([{ id: folderId }, { id: childFolderId }]);
          }
          if (sql.includes('SELECT id FROM media_folders WHERE id = $1')) {
            return Promise.resolve([{ id: folderId }]);
          }
          if (sql.includes('SELECT id, storage_key, thumbnail_key')) {
            return Promise.resolve([
              {
                id: 'aaaa1111-1111-4111-a111-111111111111',
                storage_key: 'users/111/media/1.mp4',
                thumbnail_key: 'users/111/thumbnails/1.webp',
              },
              {
                id: 'aaaa2222-2222-4222-a222-222222222222',
                storage_key: 'users/111/media/2.jpg',
                thumbnail_key: null,
              },
            ]);
          }
          return Promise.resolve([]);
        }),
      };

      const req = new NextRequest(`http://localhost:3000/api/tenant/acme/media/folders/${folderId}`, {
        method: 'DELETE',
        headers: { cookie: validSessionCookie },
      });
      const res = await handleDeleteFolder(
        req,
        'acme',
        folderId,
        mockDb as DatabaseClient,
        mockStorage
      );

      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data).toEqual({
        success: true,
        deletedFolderId: folderId,
        deletedSubfoldersCount: 1,
        deletedItemsCount: 2,
      });
      expect(mockStorage.deletedKeys.has('users/111/media/1.mp4')).toBe(true);
      expect(mockStorage.deletedKeys.has('users/111/thumbnails/1.webp')).toBe(true);
      expect(mockStorage.deletedKeys.has('users/111/media/2.jpg')).toBe(true);
    });

    it('keeps the folder and the failed rows and answers 500 with failedKeys when a storage delete fails (spec 281 §7.4)', async () => {
      const queryMock = vi.fn().mockImplementation((sql: string) => {
        if (sql.includes('WITH RECURSIVE folder_tree')) {
          return Promise.resolve([{ id: folderId }, { id: childFolderId }]);
        }
        if (sql.includes('SELECT id FROM media_folders WHERE id = $1')) {
          return Promise.resolve([{ id: folderId }]);
        }
        if (sql.includes('SELECT id, storage_key, thumbnail_key')) {
          return Promise.resolve([
            {
              id: 'aaaa1111-1111-4111-a111-111111111111',
              storage_key: 'users/111/media/1.mp4',
              thumbnail_key: 'users/111/thumbnails/1.webp',
            },
            {
              id: 'aaaa2222-2222-4222-a222-222222222222',
              storage_key: 'users/111/media/2.jpg',
              thumbnail_key: null,
            },
          ]);
        }
        return Promise.resolve([]);
      });
      const mockDb: Partial<DatabaseClient> = { query: queryMock };
      // Item 1's media object fails to delete; item 2 deletes fully.
      const deleteObject = vi.fn(async (key: string) => {
        if (key === 'users/111/media/1.mp4') throw new Error('InternalError');
      });
      const storage = { deleteObject } as unknown as IStorageService;

      const req = new NextRequest(`http://localhost:3000/api/tenant/acme/media/folders/${folderId}`, {
        method: 'DELETE',
        headers: { cookie: validSessionCookie },
      });
      const res = await handleDeleteFolder(
        req,
        'acme',
        folderId,
        mockDb as DatabaseClient,
        storage
      );

      expect(res.status).toBe(500);
      const data = await res.json();
      expect(data.error).toBe('STORAGE_DELETE_FAILED');
      expect(data.failedKeys).toEqual(['users/111/media/1.mp4']);
      expect(data.affectedCount).toBe(1);
      // Only item 2's row is removed; the folder rows are kept.
      const itemDeletes = queryMock.mock.calls.filter(([sql]) =>
        String(sql).includes('DELETE FROM media_items')
      );
      expect(itemDeletes).toHaveLength(1);
      expect(itemDeletes[0][1]).toEqual([
        userId,
        ['aaaa2222-2222-4222-a222-222222222222'],
      ]);
      expect(
        queryMock.mock.calls.filter(([sql]) => String(sql).includes('DELETE FROM media_folders'))
      ).toHaveLength(0);
    });

    it('an idempotent retry after a storage failure completes the delete (spec 281 §10.4)', async () => {
      const rowsFor = (sql: string) => {
        if (sql.includes('WITH RECURSIVE folder_tree')) {
          return Promise.resolve([{ id: folderId }, { id: childFolderId }]);
        }
        if (sql.includes('SELECT id FROM media_folders WHERE id = $1')) {
          return Promise.resolve([{ id: folderId }]);
        }
        if (sql.includes('SELECT id, storage_key, thumbnail_key')) {
          return Promise.resolve([
            {
              id: 'aaaa1111-1111-4111-a111-111111111111',
              storage_key: 'users/111/media/1.mp4',
              thumbnail_key: null,
            },
          ]);
        }
        return Promise.resolve([]);
      };
      // First attempt: the delete throws (the Dec 3–5 failure).
      // Retry: the object is already gone, so the delete succeeds
      // — the transport treats 404 as success, which this stub
      // mirrors by resolving on the second attempt.
      let attempts = 0;
      const storage = {
        deleteObject: vi.fn(async () => {
          attempts += 1;
          if (attempts === 1) throw new Error('InternalError');
        }),
      } as unknown as IStorageService;

      const request = () =>
        new NextRequest(`http://localhost:3000/api/tenant/acme/media/folders/${folderId}`, {
          method: 'DELETE',
          headers: { cookie: validSessionCookie },
        });

      const firstDb: Partial<DatabaseClient> = { query: vi.fn().mockImplementation(rowsFor) };
      const first = await handleDeleteFolder(
        request(),
        'acme',
        folderId,
        firstDb as DatabaseClient,
        storage
      );
      expect(first.status).toBe(500);
      expect((await first.json()).failedKeys).toEqual(['users/111/media/1.mp4']);

      const secondQuery = vi.fn().mockImplementation(rowsFor);
      const secondDb: Partial<DatabaseClient> = { query: secondQuery };
      const second = await handleDeleteFolder(
        request(),
        'acme',
        folderId,
        secondDb as DatabaseClient,
        storage
      );
      expect(second.status).toBe(200);
      const data = await second.json();
      expect(data).toEqual({
        success: true,
        deletedFolderId: folderId,
        deletedSubfoldersCount: 1,
        deletedItemsCount: 1,
      });
      expect(
        secondQuery.mock.calls.filter(([sql]) => String(sql).includes('DELETE FROM media_folders'))
      ).toHaveLength(1);
    });

    it('returns 404 if folder to delete does not exist', async () => {
      const mockDb: Partial<DatabaseClient> = {
        query: vi.fn().mockResolvedValue([]),
      };

      const req = new NextRequest(`http://localhost:3000/api/tenant/acme/media/folders/${folderId}`, {
        method: 'DELETE',
        headers: { cookie: validSessionCookie },
      });
      const res = await handleDeleteFolder(
        req,
        'acme',
        folderId,
        mockDb as DatabaseClient,
        mockStorage
      );

      expect(res.status).toBe(404);
    });
  });
});

/**
 * Supabase-path paging (P1-14, P1-18): PostgREST silently caps an
 * unpaged select at 1,000 rows. This mock mirrors that cap — an
 * unpaged select returns at most 1,000 rows — while .range() pages
 * return the exact window, so tests past 1,000 rows fail against
 * the old unpaged fetches and pass against the paged ones.
 */
type MockRow = Record<string, unknown>;

function createCappedSupabaseMock(
  tables: Record<string, MockRow[]>,
  opts?: { failMediaItemsRangeAt?: number }
) {
  // Counts media_items .range() calls so a test can fail one page.
  let mediaItemsRangeCalls = 0;
  function applyFilters(
    rows: MockRow[],
    eqs: [string, unknown][],
    ins: [string, unknown[]][],
    orders: [string, boolean][],
  ): MockRow[] {
    let out = [...rows];
    for (const [col, val] of eqs) out = out.filter((r) => r[col] === val);
    for (const [col, vals] of ins) out = out.filter((r) => vals.includes(r[col]));
    for (const [col, asc] of orders) {
      out = [...out].sort((a, b) => {
        const cmp = String(a[col] ?? '').localeCompare(String(b[col] ?? ''));
        return asc ? cmp : -cmp;
      });
    }
    return out;
  }

  function builder(table: string) {
    const eqs: [string, unknown][] = [];
    const ins: [string, unknown[]][] = [];
    const orders: [string, boolean][] = [];
    let range: [number, number] | null = null;
    let limit: number | null = null;
    let isDelete = false;
    let headCount = false;
    const chain: any = {
      select: (_columns?: unknown, options?: { count?: string; head?: boolean }) => {
        headCount = options?.count === 'exact' && options?.head === true;
        return chain;
      },
      eq: ((col: string, val: unknown) => {
        eqs.push([col, val]);
        return chain;
      }) as (...args: never[]) => unknown,
      is: ((col: string, val: unknown) => {
        eqs.push([col, val]);
        return chain;
      }) as (...args: never[]) => unknown,
      in: ((col: string, vals: unknown[]) => {
        ins.push([col, vals]);
        return chain;
      }) as (...args: never[]) => unknown,
      order: ((col: string, opts: { ascending: boolean }) => {
        orders.push([col, opts.ascending]);
        return chain;
      }) as (...args: never[]) => unknown,
      limit: ((n: number) => {
        limit = n;
        return chain;
      }) as (...args: never[]) => unknown,
      range: (from: number, to: number) => {
        range = [from, to];
        if (
          table === 'media_items' &&
          opts?.failMediaItemsRangeAt !== undefined &&
          ++mediaItemsRangeCalls === opts.failMediaItemsRangeAt
        ) {
          return Promise.resolve({ data: null, error: { message: 'boom' } });
        }
        const rows = applyFilters(tables[table] ?? [], eqs, ins, orders);
        return Promise.resolve({
          data: rows.slice(from, to + 1),
          error: null,
        });
      },
      maybeSingle: () => {
        const rows = applyFilters(tables[table] ?? [], eqs, ins, orders);
        return Promise.resolve({ data: rows[0] ?? null, error: null });
      },
      delete: () => {
        isDelete = true;
        return chain;
      },
      then: (resolve: (v: unknown) => void) => {
        const rows = applyFilters(tables[table] ?? [], eqs, ins, orders);
        if (isDelete) {
          const doomed = new Set(rows);
          tables[table] = (tables[table] ?? []).filter((r) => !doomed.has(r));
          resolve({ data: null, error: null });
          return;
        }
        if (headCount) {
          resolve({ data: null, count: rows.length, error: null });
          return;
        }
        const page =
          range !== null
            ? rows.slice(range[0], range[1] + 1)
            : rows.slice(0, limit ?? 1000);
        resolve({ data: page, error: null });
      },
    };
    return chain;
  }

  return {
    from: (table: string) => builder(table),
    rpc: async (fn: string, args: Record<string, unknown>) => {
      if (fn !== 'media_folder_children') {
        return { data: null, error: { message: `unexpected rpc ${fn}` } };
      }
      const parentId = args.p_parent_id as string | null;
      const folders = tables.media_folders ?? [];
      const items = tables.media_items ?? [];
      const data = folders
        .filter(
          (folder) =>
            folder.user_id === args.p_user_id &&
            (folder.parent_id ?? null) === parentId
        )
        .map((folder) => ({
          ...folder,
          item_count: items.filter(
            (item) => item.user_id === args.p_user_id && item.folder_id === folder.id
          ).length,
          subfolder_count: folders.filter(
            (candidate) =>
              candidate.user_id === args.p_user_id && candidate.parent_id === folder.id
          ).length,
        }));
      return { data, error: null };
    },
  };
}

describe('Supabase-path grouped folder counts past the 1,000-row cap', () => {
  const userId = '11111111-1111-4111-a111-111111111111';
  const folderId = '22222222-2222-4222-a222-222222222222';
  const childFolderId = '33333333-3333-4333-a333-333333333333';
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

  function folderRow(id: string, parentId: string | null, name: string): MockRow {
    return {
      id,
      user_id: userId,
      parent_id: parentId,
      name,
      created_at: '2026-10-07T10:00:00.000Z',
      updated_at: '2026-10-07T10:00:00.000Z',
    };
  }

  it('counts folder items in full past 1,000 items', async () => {
    const items: MockRow[] = Array.from({ length: 1050 }, (_, i) => ({
      id: `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, '0')}`,
      user_id: userId,
      folder_id: folderId,
    }));
    const supabase = createCappedSupabaseMock({
      media_folders: [folderRow(folderId, null, 'Big')],
      media_items: items,
    });
    const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/folders', {
      headers: { cookie: validSessionCookie },
    });
    const res = await handleListFolders(req, 'acme', supabase as never);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.folders).toHaveLength(1);
    expect(data.folders[0].itemCount).toBe(1050);
    expect(data.unorganizedCount).toBe(0);
  });

  it('lists one level in full past 1,000 root folders via the RPC', async () => {
    const folders: MockRow[] = Array.from({ length: 1002 }, (_, i) =>
      folderRow(`bbbbbbbb-0000-4000-8000-${String(i).padStart(12, '0')}`, null, `Folder ${i}`),
    );
    const supabase = createCappedSupabaseMock({
      media_folders: folders,
      media_items: [],
    });
    const req = new NextRequest('http://localhost:3000/api/tenant/acme/media/folders', {
      headers: { cookie: validSessionCookie },
    });
    const res = await handleListFolders(req, 'acme', supabase as never);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.folders).toHaveLength(1002);
  });

  it('purges R2 keys for every item in a subtree past 1,000 items', async () => {
    const items: MockRow[] = Array.from({ length: 1050 }, (_, i) => ({
      id: `cccccccc-0000-4000-8000-${String(i).padStart(12, '0')}`,
      user_id: userId,
      folder_id: i % 2 === 0 ? folderId : childFolderId,
      storage_key: `users/${userId}/media/${i}.jpg`,
      thumbnail_key: i % 3 === 0 ? `users/${userId}/thumbs/${i}.webp` : null,
    }));
    const supabase = createCappedSupabaseMock({
      media_folders: [
        folderRow(folderId, null, 'Root'),
        folderRow(childFolderId, folderId, 'Child'),
      ],
      media_items: items,
    });
    const req = new NextRequest(`http://localhost:3000/api/tenant/acme/media/folders/${folderId}`, {
      method: 'DELETE',
      headers: { cookie: validSessionCookie },
    });
    const res = await handleDeleteFolder(req, 'acme', folderId, supabase as never, mockStorage);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.deletedItemsCount).toBe(1050);
    expect(data.deletedSubfoldersCount).toBe(1);
    for (let i = 0; i < 1050; i++) {
      expect(mockStorage.deletedKeys.has(`users/${userId}/media/${i}.jpg`)).toBe(true);
      if (i % 3 === 0) {
        expect(mockStorage.deletedKeys.has(`users/${userId}/thumbs/${i}.webp`)).toBe(true);
      }
    }
  });

  it('fails loud on a media page fetch error: no success, no DB delete, no storage purge', async () => {
    // A failed page must never be treated as end-of-data: the old
    // code returned 200 and deleted the chunk's DB rows plus the
    // folder rows, orphaning the items' R2 objects.
    const tables: Record<string, MockRow[]> = {
      media_folders: [folderRow(folderId, null, 'Root')],
      media_items: [0, 1, 2].map((i) => ({
        id: `dddddddd-0000-4000-8000-${String(i).padStart(12, '0')}`,
        user_id: userId,
        folder_id: folderId,
        storage_key: `users/${userId}/media/${i}.jpg`,
        thumbnail_key: null,
      })),
    };
    const supabase = createCappedSupabaseMock(tables, { failMediaItemsRangeAt: 1 });
    const req = new NextRequest(`http://localhost:3000/api/tenant/acme/media/folders/${folderId}`, {
      method: 'DELETE',
      headers: { cookie: validSessionCookie },
    });
    const res = await handleDeleteFolder(req, 'acme', folderId, supabase as never, mockStorage);
    expect(res.status).toBe(500);
    const data = await res.json();
    expect(data.success).not.toBe(true);
    // Nothing deleted: rows are retained so a retry can complete
    // the delete (R2 deletes are idempotent).
    expect(tables.media_items).toHaveLength(3);
    expect(tables.media_folders).toHaveLength(1);
    expect(mockStorage.deletedKeys.size).toBe(0);
  });
});

describe('Supabase-path fail-safe folder delete (spec 281 §10.4)', () => {
  const userId = '11111111-1111-4111-a111-111111111111';
  const folderId = '22222222-2222-4222-a222-222222222222';
  const childFolderId = '33333333-3333-4333-a333-333333333333';
  let validSessionCookie: string;

  beforeEach(async () => {
    process.env.SESSION_SECRET = TEST_SECRET;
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

  function folderRow(id: string, parentId: string | null, name: string): MockRow {
    return {
      id,
      user_id: userId,
      parent_id: parentId,
      name,
      created_at: '2026-10-07T10:00:00.000Z',
      updated_at: '2026-10-07T10:00:00.000Z',
    };
  }

  it('keeps the failed rows and the folder and answers 500 with failedKeys when a storage delete fails on the Supabase path', async () => {
    const item1Id = 'aaaa1111-1111-4111-a111-111111111111';
    const item2Id = 'aaaa2222-2222-4222-a222-222222222222';
    const tables: Record<string, MockRow[]> = {
      media_folders: [
        folderRow(folderId, null, 'Root'),
        folderRow(childFolderId, folderId, 'Child'),
      ],
      media_items: [
        {
          id: item1Id,
          user_id: userId,
          folder_id: folderId,
          storage_key: 'users/111/media/1.mp4',
          thumbnail_key: 'users/111/thumbnails/1.webp',
        },
        {
          id: item2Id,
          user_id: userId,
          folder_id: childFolderId,
          storage_key: 'users/111/media/2.jpg',
          thumbnail_key: null,
        },
      ],
    };
    const supabase = createCappedSupabaseMock(tables);
    // Item 1's media object fails to delete; item 2 deletes fully —
    // the Dec 3–5 folder-delete shape, on the live Supabase path.
    const deleteObject = vi.fn(async (key: string) => {
      if (key === 'users/111/media/1.mp4') throw new Error('InternalError');
    });
    const storage = { deleteObject } as unknown as IStorageService;

    const req = new NextRequest(`http://localhost:3000/api/tenant/acme/media/folders/${folderId}`, {
      method: 'DELETE',
      headers: { cookie: validSessionCookie },
    });
    const res = await handleDeleteFolder(req, 'acme', folderId, supabase as never, storage);

    expect(res.status).toBe(500);
    const data = await res.json();
    expect(data.error).toBe('STORAGE_DELETE_FAILED');
    expect(data.failedKeys).toEqual(['users/111/media/1.mp4']);
    expect(data.affectedCount).toBe(1);
    // Only item 2's row is removed; item 1's row and both folder
    // rows are kept for the retry.
    expect(tables.media_items).toHaveLength(1);
    expect(tables.media_items[0].id).toBe(item1Id);
    expect(tables.media_folders).toHaveLength(2);
  });

  it('an idempotent retry on the Supabase path completes the delete (spec 281 §10.4)', async () => {
    const itemId = 'aaaa1111-1111-4111-a111-111111111111';
    const tables: Record<string, MockRow[]> = {
      media_folders: [
        folderRow(folderId, null, 'Root'),
        folderRow(childFolderId, folderId, 'Child'),
      ],
      media_items: [
        {
          id: itemId,
          user_id: userId,
          folder_id: folderId,
          storage_key: 'users/111/media/1.mp4',
          thumbnail_key: null,
        },
      ],
    };
    // First attempt: the delete throws (the Dec 3–5 failure).
    // Retry: the object is already gone, so the delete succeeds —
    // the transport treats 404 as success, which this stub mirrors
    // by resolving on the second attempt.
    let attempts = 0;
    const storage = {
      deleteObject: vi.fn(async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('InternalError');
      }),
    } as unknown as IStorageService;

    const request = () =>
      new NextRequest(`http://localhost:3000/api/tenant/acme/media/folders/${folderId}`, {
        method: 'DELETE',
        headers: { cookie: validSessionCookie },
      });

    const firstSupabase = createCappedSupabaseMock(tables);
    const first = await handleDeleteFolder(
      request(),
      'acme',
      folderId,
      firstSupabase as never,
      storage
    );
    expect(first.status).toBe(500);
    expect((await first.json()).failedKeys).toEqual(['users/111/media/1.mp4']);
    expect(tables.media_items).toHaveLength(1);
    expect(tables.media_folders).toHaveLength(2);

    // The retry is a fresh request against the same tables: the
    // kept rows are re-fetched and the delete completes.
    const secondSupabase = createCappedSupabaseMock(tables);
    const second = await handleDeleteFolder(
      request(),
      'acme',
      folderId,
      secondSupabase as never,
      storage
    );
    expect(second.status).toBe(200);
    const data = await second.json();
    expect(data).toEqual({
      success: true,
      deletedFolderId: folderId,
      deletedSubfoldersCount: 1,
      deletedItemsCount: 1,
    });
    expect(tables.media_items).toHaveLength(0);
    expect(tables.media_folders).toHaveLength(0);
  });
});
