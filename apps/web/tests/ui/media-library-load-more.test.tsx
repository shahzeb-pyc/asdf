/**
 * @file media-library-load-more.test.tsx
 * @description Behavioural tests for scoped Media Library paging
 * (spec 335): the explorer and picker query the current view —
 * folder, search, filters, sort — server-side, Load more pages
 * within that scope, and the Showing label/button describe the
 * directory on screen. Regression pinned: Team X root rendered
 * "Load more (Showing 0 of 11915)" because the whole library was
 * paged and filtered client-side. Rendered live (Testing Library,
 * jsdom project); the API is stubbed at the typed-client boundary
 * and answers by query scope, like the real endpoint.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { MediaFolder, MediaItemResponse } from '@fbuploadpro/contracts';
import { MediaLibraryExplorer } from '@/components/media/media-library-explorer';
import { MediaLibraryPicker } from '@/components/pages/dedicated/create-posts/media-library-picker';
import { api } from '@/lib/api';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useParams: () => ({ subdomain: 'acme' }),
  usePathname: () => '/media',
  useSearchParams: () => new URLSearchParams(),
}));

const FOLDER_ID = '11111111-1111-4111-8111-111111111111';
const FOLDER_B_ID = '22222222-2222-4222-8222-222222222222';

function folder(id: string, name: string, itemCount: number): MediaFolder {
  return {
    id,
    userId: '00000000-0000-4000-8000-000000000001',
    parentId: null,
    name,
    itemCount,
    subfolderCount: 0,
    createdAt: '2026-10-10T10:00:00.000Z',
    updatedAt: '2026-10-10T10:00:00.000Z',
  };
}

function item(
  id: string,
  name: string,
  folderId: string | null = null
): MediaItemResponse {
  return {
    id,
    userId: '00000000-0000-4000-8000-000000000001',
    folderId,
    name,
    mediaType: 'image',
    mimeType: 'image/png',
    fileSize: 1024,
    storageKey: `users/u1/media/${id}.png`,
    url: `https://media.example.com/users/u1/media/${id}.png`,
    thumbnailKey: null,
    thumbnailUrl: null,
    durationSeconds: null,
    aspectRatio: '1:1',
    captionText: '',
    createdAt: '2026-10-10T12:00:00.000Z',
    updatedAt: '2026-10-10T12:00:00.000Z',
  };
}

type MediaQuery = Record<string, string | number | undefined>;

/** Stub the typed client the way the real endpoint answers: by scope. */
function stubApi(
  folders: MediaFolder[],
  list: (query: MediaQuery) => { items: MediaItemResponse[]; total: number }
) {
  vi.spyOn(api, 'post').mockImplementation(async (...args: unknown[]) => {
    const path = args[0] as string;
    if (path.includes('/media/folders/paths')) {
      const body = args[1] as { folderIds: string[] };
      return {
        paths: body.folderIds.map((folderId) => {
          const pathEntries: Array<{
            id: string;
            parentId: string | null;
            name: string;
          }> = [];
          let cursor = folders.find((folder) => folder.id === folderId);
          while (cursor) {
            pathEntries.unshift({
              id: cursor.id,
              parentId: cursor.parentId,
              name: cursor.name,
            });
            cursor = cursor.parentId
              ? folders.find((folder) => folder.id === cursor!.parentId)
              : undefined;
          }
          return { folderId, path: pathEntries };
        }),
      } as never;
    }
    throw new Error(`Unexpected POST ${path}`);
  });
  return vi
    .spyOn(api, 'get')
    .mockImplementation(async (...args: unknown[]) => {
      const path = args[0] as string;
      const options = args[1] as { query?: MediaQuery } | undefined;
      if (path.includes('/media/folders')) {
        const parentId = (options?.query?.parentId as string | undefined) ?? null;
        return {
          folders: folders.filter(
            (folder) => (folder.parentId ?? null) === parentId
          ),
          parentId,
          unorganizedCount: 0,
        } as never;
      }
      if (path.includes('/billing/storage')) {
        throw new Error('no storage meter in tests');
      }
      const query = options?.query ?? {};
      const { items, total } = list(query);
      return {
        items,
        total,
        limit: query.limit ?? 500,
        offset: query.offset ?? 0,
        nextCursor: null,
      } as never;
    });
}

function renderWithClient(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>
  );
}

describe('Media Library scoped paging (spec 335)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('opens a folder with its own items even when none are in the newest whole-library page', async () => {
    const folderItems = [
      item('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', 'Leonor One.png', FOLDER_ID),
      item('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', 'Leonor Two.png', FOLDER_ID),
    ];
    const getSpy = stubApi([folder(FOLDER_ID, 'Leonor', 2)], (query) => {
      if (query.folderId === FOLDER_ID) {
        return { items: folderItems, total: 2 };
      }
      // The newest whole-library page: other folders' files only.
      return {
        items: [
          item(
            'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
            'Newest Elsewhere.png',
            FOLDER_B_ID
          ),
        ],
        total: 11915,
      };
    });

    renderWithClient(
      <MediaLibraryExplorer
        subdomain="acme"
        initialCurrentFolderId={FOLDER_ID}
      />
    );

    expect(await screen.findByText('Leonor One.png')).toBeInTheDocument();
    expect(screen.getByText('Leonor Two.png')).toBeInTheDocument();
    expect(screen.queryByText('Newest Elsewhere.png')).not.toBeInTheDocument();
    // Scope total reached: no Load more, label reads this folder.
    expect(screen.queryByTestId('load-more-media-btn')).not.toBeInTheDocument();
    expect(screen.getByTestId('media-loaded-count')).toHaveTextContent(
      'Showing 2 of 2 files'
    );
    expect(getSpy).toHaveBeenCalledWith(
      expect.stringContaining('/media'),
      expect.objectContaining({
        query: expect.objectContaining({ folderId: FOLDER_ID, limit: 500, offset: 0 }),
      })
    );
  });

  it('shows no Load more on an empty root even when folders hold 11,915 files', async () => {
    stubApi([folder(FOLDER_ID, 'Leonor', 11915)], (query) => {
      if (query.folderId === 'unorganized') {
        return { items: [], total: 0 };
      }
      // Whole-library page, as the old code fetched it.
      return {
        items: Array.from({ length: 500 }, (_, i) =>
          item(
            `bbbbbbbb-bbbb-4bbb-8bbb-${String(i).padStart(12, '0')}`,
            `Folder File ${i}.png`,
            FOLDER_ID
          )
        ),
        total: 11915,
      };
    });

    renderWithClient(
      <MediaLibraryExplorer subdomain="acme" initialCurrentFolderId={null} />
    );

    // Root is empty; the folder card is there, the button is not.
    expect(
      await screen.findByTestId(`folder-card-${FOLDER_ID}`)
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByTestId('load-more-media-btn')).not.toBeInTheDocument();
    });
    expect(screen.queryByText(/Showing 0 of 11915/)).not.toBeInTheDocument();
  });

  it('pages within the scope and the label counts this directory', async () => {
    const getSpy = stubApi([], (query) => {
      if (query.offset === 2) {
        return {
          items: [
            item('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', 'Root Three.png'),
          ],
          total: 3,
        };
      }
      return { items: [], total: 3 };
    });

    renderWithClient(
      <MediaLibraryExplorer
        subdomain="acme"
        initialFolders={[]}
        initialMediaItems={[
          item('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', 'Root One.png'),
          item('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', 'Root Two.png'),
        ]}
        initialTotalMediaCount={3}
        initialCurrentFolderId={null}
      />
    );

    const button = await screen.findByTestId('load-more-media-btn');
    expect(button).toHaveTextContent('Load more (Showing 2 of 3)');

    fireEvent.click(button);

    await waitFor(() => {
      expect(getSpy).toHaveBeenCalledWith(
        expect.stringContaining('/media'),
        expect.objectContaining({
          query: expect.objectContaining({
            folderId: 'unorganized',
            limit: 500,
            offset: 2,
          }),
        })
      );
    });
    expect(await screen.findByText('Root Three.png')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByTestId('load-more-media-btn')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('media-loaded-count')).toHaveTextContent(
      'Showing 3 of 3 files'
    );
  });

  it('picker: selection picked across folders all attach', async () => {
    const itemA = item('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', 'Alpha.png', FOLDER_ID);
    const itemB = item('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', 'Beta.png', FOLDER_B_ID);
    stubApi(
      [folder(FOLDER_ID, 'Alpha Folder', 1), folder(FOLDER_B_ID, 'Beta Folder', 1)],
      (query) => {
        if (query.folderId === FOLDER_ID) return { items: [itemA], total: 1 };
        if (query.folderId === FOLDER_B_ID) return { items: [itemB], total: 1 };
        return { items: [], total: 0 };
      }
    );
    const onMultiAttach = vi.fn();

    renderWithClient(
      <MediaLibraryPicker
        open
        onOpenChange={vi.fn()}
        subdomain="acme"
        pageName="Test"
        mode="multi"
        onSingleAttach={vi.fn()}
        onMultiAttach={onMultiAttach}
      />
    );

    fireEvent.click(await screen.findByTestId(`folder-card-${FOLDER_ID}`));
    fireEvent.click(
      await screen.findByRole('button', { name: 'Preview Alpha.png' })
    );

    fireEvent.click(screen.getByTestId('breadcrumb-root'));
    fireEvent.click(await screen.findByTestId(`folder-card-${FOLDER_B_ID}`));
    fireEvent.click(
      await screen.findByRole('button', { name: 'Preview Beta.png' })
    );

    const addButton = await screen.findByTestId('media-library-picker-add-btn');
    expect(addButton).toHaveTextContent('Add selected (2)');
    fireEvent.click(addButton);

    expect(onMultiAttach).toHaveBeenCalledTimes(1);
    const attached = onMultiAttach.mock.calls[0]?.[0] as Array<{ name: string }>;
    expect(attached.map((m) => m.name).sort()).toEqual(['Alpha.png', 'Beta.png']);
  });
});
