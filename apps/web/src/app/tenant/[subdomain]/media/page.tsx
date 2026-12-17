import {
  FolderListResponseSchema,
  MediaListResponseSchema,
} from '@/lib/api/schemas/media';
import { queryKeys } from '@/lib/data/query-keys';
import {
  createServerQueryClient,
  fetchServerFirst,
  prefetchServerQueries,
} from '@/lib/data/server';
import { listMediaFolders, listMediaItems } from '@/lib/server/media';
import { verifySessionCookie } from '@/lib/server/tenant-session';
import { DataHydration } from '@/lib/data/provider';
import { MediaLibraryExplorer } from '@/components/media/media-library-explorer';
import {
  buildMediaListScope,
  MEDIA_LIST_LIMIT,
  mediaListQuery,
  toMediaFolder,
  toMediaItemResponse,
  type MediaListInfiniteData,
} from '@/components/media/media-data';

/**
 * Media Library route (spec 133 §6.1 / PR-133-1): a server component.
 *
 * Initial folders + the first media list load server-side IN PARALLEL
 * through the `lib/server` media functions (spec 286 slice 4 — no
 * loopback self-fetch) and dehydrate into the client cache under
 * `queryKeys.media`; the explorer island reads the cache — no
 * fetch-on-mount for initial data. Scoped paging (spec 335): the
 * prefetched list is the initial view's first page (the deep-linked
 * folder, or root), seeded in the scoped infinite query's shape.
 */
export default async function TenantMediaLibraryPage({
  params,
  searchParams,
}: {
  params: Promise<{ subdomain: string }>;
  searchParams?: Promise<{ folder?: string | string[] }>;
}) {
  const { subdomain } = await params;
  const tenant = queryKeys.tenant(subdomain);
  const queryClient = createServerQueryClient(subdomain);

  // The server functions below take the verified session explicitly;
  // a missing/invalid session throws there and leaves these keys
  // unhydrated, so the client refetches (and redirects) as before.
  const session = await verifySessionCookie();

  // The tray's "View in library" deep-links here (?folder=<id>). The id
  // is validated against the fetched folders server-side: an unknown
  // id falls back to root instead of rendering an empty folder view.
  const search = await searchParams;
  const requestedFolder =
    search?.folder &&
    typeof search.folder === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      search.folder
    )
      ? search.folder
      : null;

  // Initial scope: the deep-linked folder when given, else root.
  // The id is validated against the fetched folders below; an
  // unknown id falls back to root in the explorer, which then
  // fetches the root scope itself (this seed is simply unused).
  const initialScope = buildMediaListScope({
    currentFolderId: requestedFolder,
    searchQuery: '',
    mediaTypeFilter: 'all',
    sortOption: 'created_at:desc',
  });

  const dehydratedState = await prefetchServerQueries(queryClient, [
    {
      queryKey: tenant.media.folders,
      queryFn: async () => {
        const data = await fetchServerFirst({
          serverFn: () => listMediaFolders({ session, subdomain }),
          schema: FolderListResponseSchema,
        });
        return data.folders.map(toMediaFolder);
      },
    },
    {
      queryKey: mediaListQuery(subdomain, initialScope).queryKey,
      queryFn: async (): Promise<MediaListInfiniteData> => {
        const data = await fetchServerFirst({
          serverFn: () =>
            listMediaItems({
              session,
              subdomain,
              folderId: initialScope.folderId ?? undefined,
              sortBy: initialScope.sortBy,
              sortOrder: initialScope.sortOrder,
              limit: MEDIA_LIST_LIMIT,
              offset: 0,
            }),
          schema: MediaListResponseSchema,
        });
        return {
          pages: [
            { items: data.items.map(toMediaItemResponse), total: data.total },
          ],
          pageParams: [0],
        };
      },
    },
  ]);

  const folders = queryClient.getQueryData(tenant.media.folders) as
    | Array<{ id: string }>
    | undefined;
  const initialCurrentFolderId =
    requestedFolder && folders?.some((folder) => folder.id === requestedFolder)
      ? requestedFolder
      : null;

  return (
    <DataHydration state={dehydratedState}>
      <MediaLibraryExplorer
        subdomain={subdomain}
        initialCurrentFolderId={initialCurrentFolderId}
      />
    </DataHydration>
  );
}
