/** @vitest-environment jsdom */
/**
 * Media data-layer behavioural tests (spec 133 PR-133-1, T9).
 *
 * Pins the data module's contract: request dedupe across consumers,
 * named invalidation after a folder mutation, the caption mutation's
 * optimistic update + rollback, and the duplicate check's single
 * typed-client call path. The API is served by a fetch stub keyed on
 * URL; no component presentation is asserted here.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { createQueryClient } from '@/lib/data/query-client';
import {
  MEDIA_FOLDER_STALE_TIME,
  buildMediaListScope,
  checkMediaDuplicates,
  flattenMediaPages,
  mediaFolderChildrenQuery,
  mediaStorageQueryKey,
  useCreateFolder,
  useBatchDeleteMedia,
  useDeleteMediaItem,
  useMediaFolderChildren,
  useMediaItems,
  useUpdateItemCaption,
} from '@/components/media/media-data';
import { useMediaStorage } from '@/components/media/media-storage-meter';

const ITEM = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
  userId: '00000000-0000-4000-8000-000000000001',
  folderId: null,
  name: 'Reel.mp4',
  fileSize: 1024,
  mimeType: 'video/mp4',
  mediaType: 'video',
  storageKey: 'users/u1/media/m1.mp4',
  url: 'https://media.fbuploadpro.com/users/u1/media/m1.mp4',
  thumbnailKey: null,
  thumbnailUrl: null,
  durationSeconds: 12,
  aspectRatio: '9:16',
  captionText: 'original caption',
  createdAt: '2026-10-10T12:00:00.000Z',
  updatedAt: '2026-10-10T12:00:00.000Z',
};

const FOLDER = {
  id: '11111111-1111-4111-8111-111111111111',
  userId: '00000000-0000-4000-8000-000000000001',
  parentId: null,
  name: 'Campaign A',
  itemCount: 1,
  subfolderCount: 0,
  createdAt: '2026-10-10T10:00:00.000Z',
  updatedAt: '2026-10-10T10:00:00.000Z',
};

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

interface FetchCalls {
  list: number;
  folders: number;
  folderUrls: string[];
  storage: number;
  posts: Array<{ url: string; body: unknown }>;
  patches: Array<{ url: string; body: unknown }>;
}

/** Release gate for a hanging item PATCH (optimistic-update test). */
let releaseItemPatch: (() => void) | null = null;

function installFetchStub(options: { failItemPatch?: boolean } = {}): FetchCalls {
  const calls: FetchCalls = {
    list: 0,
    folders: 0,
    folderUrls: [],
    storage: 0,
    posts: [],
    patches: [],
  };
  releaseItemPatch = null;
  const stub = vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.includes('/media/folders') && method === 'GET') {
      calls.folders += 1;
      calls.folderUrls.push(url);
      const parentId = new URL(url, 'http://localhost').searchParams.get(
        'parentId'
      );
      return jsonResponse({
        folders: parentId === null ? [FOLDER] : [],
        parentId,
        unorganizedCount: 1,
      });
    }
    if (url.endsWith('/media/folders/paths') && method === 'POST') {
      calls.posts.push({ url, body: JSON.parse(String(init?.body)) as unknown });
      return jsonResponse({
        paths: [
          {
            folderId: FOLDER.id,
            path: [{ id: FOLDER.id, parentId: null, name: FOLDER.name }],
          },
        ],
      });
    }
    if (url.includes('/billing/storage') && method === 'GET') {
      calls.storage += 1;
      return jsonResponse({
        quotaBytes: 10_000,
        usedBytes: 1_024,
        remainingBytes: 8_976,
        overBytes: 0,
        state: 'normal',
        hasActivePeriod: true,
      });
    }
    if (url.includes('/media/folders') && method === 'POST') {
      calls.posts.push({ url, body: JSON.parse(String(init?.body)) as unknown });
      return jsonResponse({ ...FOLDER, id: '22222222-2222-4222-8222-222222222222', name: 'New Folder' }, 201);
    }
    if (/\/media\/[0-9a-f-]+$/.test(url) && method === 'PATCH') {
      calls.patches.push({ url, body: JSON.parse(String(init?.body)) as unknown });
      if (options.failItemPatch) {
        // Hang until the test releases the gate, then fail — this is
        // what makes the optimistic window observable.
        await new Promise<void>((resolve) => {
          releaseItemPatch = resolve;
        });
        return jsonResponse({ error: 'boom' }, 500);
      }
      return jsonResponse({ ...ITEM, captionText: 'updated caption' });
    }
    if (/\/media\/[0-9a-f-]+$/.test(url) && method === 'DELETE') {
      return jsonResponse({ success: true, mediaId: ITEM.id });
    }
    if (url.endsWith('/media/batch') && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { action: string };
      calls.posts.push({ url, body });
      return jsonResponse({
        success: true,
        action: body.action,
        affectedCount: 1,
      });
    }
    if (url.includes('/media/check-duplicates') && method === 'POST') {
      calls.posts.push({ url, body: JSON.parse(String(init?.body)) as unknown });
      return jsonResponse({ duplicates: [] });
    }
    if (url.includes('/media?') || url.endsWith('/media')) {
      calls.list += 1;
      return jsonResponse({ items: [ITEM], total: 1, limit: 500, offset: 0, nextCursor: null });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', stub);
  return calls;
}

function renderWithClient(client: QueryClient, ui: React.ReactElement) {
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const ROOT_SCOPE = buildMediaListScope({
  currentFolderId: null,
  searchQuery: '',
  mediaTypeFilter: 'all',
  sortOption: 'created_at:desc',
});

function ItemsProbe() {
  const query = useMediaItems('acme', ROOT_SCOPE);
  return (
    <span data-testid="items">
      {flattenMediaPages(query.data)
        .map((i) => `${i.name}:${i.captionText ?? ''}`)
        .join(',')}
    </span>
  );
}

function FoldersProbe() {
  const query = useMediaFolderChildren('acme', null);
  return <span data-testid="folders">{(query.data ?? []).map((f) => f.name).join(',')}</span>;
}

function StorageProbe() {
  const query = useMediaStorage('acme');
  return <span data-testid="storage">{query.data?.usedBytes ?? ''}</span>;
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('media-data queries', () => {
  it('dedupes: two consumers of the media list produce exactly one request', async () => {
    const calls = installFetchStub();
    const client = createQueryClient('acme');
    renderWithClient(
      client,
      <>
        <ItemsProbe />
        <ItemsProbe />
      </>
    );
    await waitFor(() => {
      expect(screen.getAllByTestId('items')[0]?.textContent).toContain('Reel.mp4');
    });
    expect(calls.list).toBe(1);
  });

  it('maps the list response to contracts items (caption preserved)', async () => {
    installFetchStub();
    const client = createQueryClient('acme');
    renderWithClient(client, <ItemsProbe />);
    await waitFor(() => {
      expect(screen.getByTestId('items').textContent).toBe('Reel.mp4:original caption');
    });
  });
});

describe('media-data folder/storage freshness (spec 351)', () => {
  it('does not refetch SSR-seeded root children on mount', async () => {
    const calls = installFetchStub();
    const client = createQueryClient('acme');
    // Simulate the route's server prefetch landing in the cache just
    // before hydration. The old whole-tree query inherited the 60s
    // reference staleTime from the server fetch timestamp, so this
    // mount immediately repeated the most expensive read.
    client.setQueryData(mediaFolderChildrenQuery('acme', null).queryKey, [
      FOLDER,
    ]);

    renderWithClient(client, <FoldersProbe />);

    expect(screen.getByTestId('folders').textContent).toBe('Campaign A');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(calls.folders).toBe(0);
    expect(MEDIA_FOLDER_STALE_TIME).toBe(5 * 60_000);
  });

  it('window focus does not refetch folders or storage inside the freshness window', async () => {
    const calls = installFetchStub();
    const client = createQueryClient('acme');
    client.setQueryData(mediaFolderChildrenQuery('acme', null).queryKey, [
      FOLDER,
    ]);
    client.setQueryData(mediaStorageQueryKey('acme'), {
      quotaBytes: 10_000,
      usedBytes: 1_024,
      remainingBytes: 8_976,
      overBytes: 0,
      state: 'normal',
      hasActivePeriod: true,
    });

    renderWithClient(
      client,
      <>
        <FoldersProbe />
        <StorageProbe />
      </>
    );
    expect(screen.getByTestId('folders').textContent).toBe('Campaign A');
    expect(screen.getByTestId('storage').textContent).toBe('1024');

    await act(async () => {
      window.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(calls.folders).toBe(0);
    expect(calls.storage).toBe(0);
  });

  it('requests only the selected folder level', async () => {
    const calls = installFetchStub();
    const client = createQueryClient('acme');
    function ChildFoldersProbe() {
      const query = useMediaFolderChildren('acme', FOLDER.id);
      return (
        <span data-testid="child-folders">
          {query.isPending ? 'loading' : (query.data ?? []).length}
        </span>
      );
    }
    renderWithClient(client, <ChildFoldersProbe />);
    await waitFor(() => {
      expect(screen.getByTestId('child-folders').textContent).toBe('0');
    });
    expect(calls.folderUrls).toEqual([
      `/api/tenant/acme/media/folders?parentId=${FOLDER.id}`,
    ]);
  });
});

describe('media-data mutations', () => {
  it('folder create invalidates folders + list (both refetch)', async () => {
    const calls = installFetchStub();
    const client = createQueryClient('acme');
    let createFolder: ReturnType<typeof useCreateFolder> | null = null;
    function MutationsProbe() {
      createFolder = useCreateFolder('acme');
      return null;
    }
    renderWithClient(
      client,
      <>
        <ItemsProbe />
        <FoldersProbe />
        <MutationsProbe />
      </>
    );
    await waitFor(() => {
      expect(screen.getByTestId('folders').textContent).toBe('Campaign A');
    });
    expect(calls.list).toBe(1);
    expect(calls.folders).toBe(1);

    await act(async () => {
      await createFolder?.mutateAsync({ name: 'New Folder', parentId: null });
    });

    await waitFor(() => {
      expect(calls.list).toBe(2);
      expect(calls.folders).toBe(2);
    });
    expect(calls.posts[0]?.body).toEqual({ name: 'New Folder', parentId: null });
  });

  it('item delete and batch delete invalidate folders + list + storage (counts refetch)', async () => {
    // Deleting an item drops its parent folder's itemCount (and the
    // root unorganizedCount); with the 5-minute folders staleTime
    // and no focus refetch, only invalidation refreshes the card.
    const calls = installFetchStub();
    const client = createQueryClient('acme');
    let deleteItem: ReturnType<typeof useDeleteMediaItem> | null = null;
    let batchDelete: ReturnType<typeof useBatchDeleteMedia> | null = null;
    function MutationsProbe() {
      deleteItem = useDeleteMediaItem('acme');
      batchDelete = useBatchDeleteMedia('acme');
      return null;
    }
    renderWithClient(
      client,
      <>
        <ItemsProbe />
        <FoldersProbe />
        <StorageProbe />
        <MutationsProbe />
      </>
    );
    await waitFor(() => {
      expect(screen.getByTestId('folders').textContent).toBe('Campaign A');
      expect(screen.getByTestId('storage').textContent).toBe('1024');
    });
    expect(calls.list).toBe(1);
    expect(calls.folders).toBe(1);
    expect(calls.storage).toBe(1);

    await act(async () => {
      await deleteItem?.mutateAsync(ITEM.id);
    });
    await waitFor(() => {
      expect(calls.folders).toBe(2);
      expect(calls.list).toBe(2);
      expect(calls.storage).toBe(2);
    });

    await act(async () => {
      await batchDelete?.mutateAsync([ITEM.id]);
    });
    await waitFor(() => {
      expect(calls.folders).toBe(3);
      expect(calls.list).toBe(3);
      expect(calls.storage).toBe(3);
    });
  });

  it('caption update applies optimistically and rolls back on failure', async () => {
    installFetchStub({ failItemPatch: true });
    const client = createQueryClient('acme');
    let updateCaption: ReturnType<typeof useUpdateItemCaption> | null = null;
    function MutationsProbe() {
      updateCaption = useUpdateItemCaption('acme');
      return null;
    }
    renderWithClient(
      client,
      <>
        <ItemsProbe />
        <MutationsProbe />
      </>
    );
    await waitFor(() => {
      expect(screen.getByTestId('items').textContent).toBe('Reel.mp4:original caption');
    });

    await act(async () => {
      updateCaption?.mutate({ mediaId: ITEM.id, captionText: 'optimistic' });
    });
    // Optimistic value is visible while the PATCH is still in flight.
    await waitFor(() => {
      expect(screen.getByTestId('items').textContent).toBe('Reel.mp4:optimistic');
    });
    // Release the gate: the PATCH fails and the cache rolls back.
    await act(async () => {
      releaseItemPatch?.();
    });
    await waitFor(() => {
      expect(screen.getByTestId('items').textContent).toBe('Reel.mp4:original caption');
    });
  });
});

describe('media-data duplicate check', () => {
  it('posts the entries through the typed client in a single call', async () => {
    const calls = installFetchStub();
    const result = await checkMediaDuplicates('acme', null, [
      { clientKey: '0', name: 'clip.mp4', fileSize: 10, folderId: null },
    ]);
    expect(result.duplicates).toEqual([]);
    expect(calls.posts).toHaveLength(1);
    expect(calls.posts[0]?.url).toBe('/api/tenant/acme/media/check-duplicates');
    expect(calls.posts[0]?.body).toEqual({
      folderId: null,
      entries: [{ clientKey: '0', name: 'clip.mp4', fileSize: 10, folderId: null }],
    });
  });
});
