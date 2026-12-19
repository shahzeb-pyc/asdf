/**
 * Media Library data module (spec 133 §6.1 / PR-133-1).
 *
 * Deliberately no 'use client' directive: the pure parts (response
 * mapping, query definitions, the duplicate-check call) are shared
 * with the route's server component for server-first prefetch,
 * while the hooks below are consumed by the client explorer island
 * (which pulls this module into the client graph).

 *
 * The surface's single data path: every list/folder read and every
 * mutation goes through the typed API client (`lib/api`) + React
 * Query (`lib/data`), replacing the deleted
 * `use-media-library-actions.ts` hook and its twelve raw fetch call
 * sites. No component in the surface talks to the media API
 * directly any more (the import engine's app-API calls are PR-133-4).
 *
 * Invalidations are named per mutation (spec 137 §3.2 / spec 133 §6.1):
 *   - folder create / rename / reparent           -> folders + list
 *   - folder delete                               -> folders + list + storage
 *   - item move (reparent)                        -> folders + list
 *   - batch move                                  -> folders + list
 *   - batch delete / item delete                  -> list + storage
 *   - batch caption / item caption update         -> list
 * Folder counts (itemCount / subfolderCount) live on the children
 * queries under the folders prefix, so any mutation that can
 * change a count invalidates that prefix (spec 351).
 */

import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query';
import type { MediaFolder, MediaItemResponse } from '@fbuploadpro/contracts';
import { api, buildTenantApiPath } from '@/lib/api';
import {
  BatchMediaResponseSchema,
  CheckDuplicatesResponseSchema,
  DeleteFolderResponseSchema,
  DeleteMediaItemResponseSchema,
  FolderChildrenResponseSchema,
  FolderImpactResponseSchema,
  FolderPathsResponseSchema,
  MediaFolderSchema,
  MediaItemSchema,
  MediaListResponseSchema,
  type BatchMediaResponse,
  type CheckDuplicatesResponse,
  type DeleteFolderResponse,
  type DeleteMediaItemResponse,
  type FolderPathEntry,
  type MediaFolder as ApiMediaFolder,
  type MediaItem as ApiMediaItem,
} from '@/lib/api/schemas/media';
import { queryKeys } from '@/lib/data/query-keys';
import type {
  AspectRatioFilterKey,
  BatchCaptionMode,
  CaptionStatusFilterKey,
  MediaSmartViewKey,
  MediaTypeFilterKey,
  SortOptionKey,
} from './media-types';

/** Page size for scoped list paging (spec 335, owner pick): 500 on
 *  first visit and 500 per Load more, within the current view. */
export const MEDIA_LIST_LIMIT = 500;

/* ------------------------------------------------------------------ */
/* Response mapping: lib/api schema types -> contracts surface types.  */
/* The two shapes are field-identical; the mapping is written out so   */
/* the surface never depends on that staying true by accident.         */
/* ------------------------------------------------------------------ */

export function toMediaItemResponse(item: ApiMediaItem): MediaItemResponse {
  return {
    id: item.id,
    userId: item.userId,
    folderId: item.folderId,
    name: item.name,
    fileSize: item.fileSize,
    mimeType: item.mimeType,
    mediaType: item.mediaType,
    storageKey: item.storageKey,
    url: item.url,
    thumbnailKey: item.thumbnailKey,
    thumbnailUrl: item.thumbnailUrl,
    durationSeconds: item.durationSeconds,
    aspectRatio: item.aspectRatio,
    captionText: item.captionText,
    ...(item.width !== undefined ? { width: item.width } : {}),
    ...(item.height !== undefined ? { height: item.height } : {}),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

export function toMediaFolder(folder: ApiMediaFolder): MediaFolder {
  return {
    id: folder.id,
    userId: folder.userId,
    parentId: folder.parentId,
    name: folder.name,
    itemCount: folder.itemCount,
    subfolderCount: folder.subfolderCount,
    createdAt: folder.createdAt,
    updatedAt: folder.updatedAt,
  };
}

/* ------------------------------------------------------------------ */
/* Query definitions (shared by the hooks and the server prefetch).    */
/* ------------------------------------------------------------------ */

/**
 * Scoped paging (spec 335): the list query is scoped to the current
 * view — folder, search, smart view, filters, and sort all go to
 * the endpoint, which already supports every one of them — instead
 * of paging the whole library and filtering client-side. One query
 * key per scope; Load more offsets within the scope; the response
 * total is the scope total, so "Showing X of Y" and the button's
 * visibility describe the directory on screen.
 */
export interface MediaListScope {
  /** Exact folder, `'unorganized'` for root, or null for the whole
   *  library (search / everything / needs-caption views). */
  folderId: string | 'unorganized' | null;
  search?: string | undefined;
  mediaType?: Exclude<MediaTypeFilterKey, 'all'> | undefined;
  /** Exclude one type server-side (spec 337): the composer picker
   *  lists the library minus text files. */
  excludeMediaType?: Exclude<MediaTypeFilterKey, 'all'> | undefined;
  aspectRatio?: Exclude<AspectRatioFilterKey, 'all'> | undefined;
  captionStatus?: Exclude<CaptionStatusFilterKey, 'all'> | undefined;
  sortBy: 'created_at' | 'name' | 'file_size';
  sortOrder: 'asc' | 'desc';
  /** The view contradicts itself (needs-caption smart view plus a
   *  has-caption filter): the scope is empty by construction and no
   *  request is made. */
  impossible?: boolean | undefined;
}

/** The browsing state a scope is derived from (explorer + picker). */
export interface MediaListViewState {
  currentFolderId: string | null;
  activeSmartView?: MediaSmartViewKey | null | undefined;
  searchQuery: string;
  mediaTypeFilter: MediaTypeFilterKey;
  aspectRatioFilter?: AspectRatioFilterKey | undefined;
  captionStatusFilter?: CaptionStatusFilterKey | undefined;
  sortOption: SortOptionKey;
  /** Picker only (spec 337): text files never appear for posting. */
  excludeText?: boolean | undefined;
}

export function buildMediaListScope(view: MediaListViewState): MediaListScope {
  const [sortBy, sortOrder] = view.sortOption.split(':') as [
    MediaListScope['sortBy'],
    MediaListScope['sortOrder'],
  ];
  const search = view.searchQuery.trim().toLowerCase();
  const captionFilter =
    view.captionStatusFilter && view.captionStatusFilter !== 'all'
      ? view.captionStatusFilter
      : undefined;
  const scope: MediaListScope = {
    folderId: null,
    sortBy,
    sortOrder,
    ...(view.mediaTypeFilter !== 'all'
      ? { mediaType: view.mediaTypeFilter }
      : {}),
    ...(view.aspectRatioFilter && view.aspectRatioFilter !== 'all'
      ? { aspectRatio: view.aspectRatioFilter }
      : {}),
    ...(captionFilter ? { captionStatus: captionFilter } : {}),
    ...(view.excludeText ? { excludeMediaType: 'text' as const } : {}),
  };
  // Search looks across the whole library and ignores folder and
  // smart view (the historical semantics, now server-side).
  if (search.length > 0) {
    return { ...scope, search };
  }
  if (view.activeSmartView === 'everything') {
    return scope;
  }
  if (view.activeSmartView === 'needs_caption') {
    if (captionFilter === 'has_caption') {
      return { ...scope, captionStatus: 'empty_caption', impossible: true };
    }
    return { ...scope, captionStatus: 'empty_caption' };
  }
  return { ...scope, folderId: view.currentFolderId ?? 'unorganized' };
}

/** One page of a scoped list: the items plus the scope total. */
export interface MediaListPage {
  items: MediaItemResponse[];
  total: number;
}

export type MediaListInfiniteData = InfiniteData<MediaListPage, number>;

/** Flatten loaded pages into the displayed item list (deduped: an
 *  item confirmed mid-paging can shift offsets between pages). */
export function flattenMediaPages(
  data: MediaListInfiniteData | undefined
): MediaItemResponse[] {
  if (!data) return [];
  const seen = new Set<string>();
  const items: MediaItemResponse[] = [];
  for (const page of data.pages) {
    for (const item of page.items) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        items.push(item);
      }
    }
  }
  return items;
}

/** The scope total from the freshest loaded page. */
export function mediaScopeTotal(
  data: MediaListInfiniteData | undefined
): number | undefined {
  return data?.pages.at(-1)?.total;
}

async function fetchMediaListPage(
  subdomain: string,
  scope: MediaListScope,
  offset: number,
  signal: AbortSignal
): Promise<MediaListPage> {
  if (scope.impossible) {
    return { items: [], total: 0 };
  }
  const data = await api.get(buildTenantApiPath(subdomain, '/media'), {
    schema: MediaListResponseSchema,
    query: {
      limit: MEDIA_LIST_LIMIT,
      offset,
      folderId: scope.folderId ?? undefined,
      search: scope.search,
      mediaType: scope.mediaType,
      excludeMediaType: scope.excludeMediaType,
      aspectRatio: scope.aspectRatio,
      captionStatus: scope.captionStatus,
      sortBy: scope.sortBy,
      sortOrder: scope.sortOrder,
    },
    signal,
  });
  return { items: data.items.map(toMediaItemResponse), total: data.total };
}

/**
 * The scoped infinite-list query definition, shared by the explorer,
 * the picker, and the route's server prefetch (which seeds the first
 * page of the initial scope in the same shape). The key extends the
 * list prefix with the scope, so the named list invalidations below
 * still reach every scope.
 */
export function mediaListQuery(subdomain: string, scope: MediaListScope) {
  const tenant = queryKeys.tenant(subdomain);
  return {
    queryKey: [...tenant.media.list, scope],
    queryFn: ({
      pageParam,
      signal,
    }: {
      pageParam: number;
      signal: AbortSignal;
    }): Promise<MediaListPage> =>
      fetchMediaListPage(subdomain, scope, pageParam, signal),
    initialPageParam: 0,
    getNextPageParam: (
      lastPage: MediaListPage,
      allPages: MediaListPage[]
    ): number | undefined => {
      const loaded = allPages.reduce((sum, page) => sum + page.items.length, 0);
      return loaded < lastPage.total ? loaded : undefined;
    },
  };
}

/**
 * Folder reads (spec 351): children-only, one level per query —
 * the whole-tree folders query is deleted. Folder structure
 * changes only through this surface's own mutations (which
 * invalidate the folders prefix), so these queries stay fresh for
 * five minutes and never refetch on window focus: the old 60s
 * freshness + focus refetch re-ran the most expensive read in the
 * library on every tab focus, and SSR-prefetched data arrived
 * already stale, doubling the first load.
 */
export const MEDIA_FOLDER_STALE_TIME = 5 * 60_000;

const folderQueryFreshness = {
  staleTime: MEDIA_FOLDER_STALE_TIME,
  refetchOnWindowFocus: false,
} as const;

export function mediaFolderChildrenQuery(
  subdomain: string,
  parentId: string | null
) {
  const tenant = queryKeys.tenant(subdomain);
  return {
    queryKey: [...tenant.media.folders, 'children', parentId] as const,
    queryFn: async ({
      signal,
    }: {
      signal: AbortSignal;
    }): Promise<MediaFolder[]> => {
      const data = await api.get(buildTenantApiPath(subdomain, '/media/folders'), {
        schema: FolderChildrenResponseSchema,
        query: { parentId: parentId ?? undefined },
        signal,
      });
      return data.folders.map(toMediaFolder);
    },
    ...folderQueryFreshness,
  };
}

export function mediaFolderPathQuery(
  subdomain: string,
  folderId: string | null
) {
  const tenant = queryKeys.tenant(subdomain);
  return {
    queryKey: [...tenant.media.folders, 'path', folderId] as const,
    queryFn: async ({
      signal,
    }: {
      signal: AbortSignal;
    }): Promise<FolderPathEntry[]> => {
      if (!folderId) return [];
      const data = await api.post(
        buildTenantApiPath(subdomain, '/media/folders/paths'),
        { folderIds: [folderId] },
        { schema: FolderPathsResponseSchema, signal }
      );
      return data.paths[0]?.path ?? [];
    },
    ...folderQueryFreshness,
  };
}

/** Ancestry label for one folder: "Campaign A / Reels", root is "Library". */
export function formatFolderPathLabel(path: FolderPathEntry[]): string {
  return path.length === 0 ? 'Library' : path.map((f) => f.name).join(' / ');
}

/* ------------------------------------------------------------------ */
/* Invalidation helpers — the named invalidations, in one place.       */
/* ------------------------------------------------------------------ */

/** Invalidate the media list only (batch + item mutations). */
export function invalidateMediaList(client: QueryClient, subdomain: string): Promise<void> {
  return client.invalidateQueries({
    queryKey: queryKeys.tenant(subdomain).media.list,
  });
}

/** Invalidate folders + list (folder mutations; counts may change). */
export async function invalidateMediaFoldersAndList(
  client: QueryClient,
  subdomain: string
): Promise<void> {
  const tenant = queryKeys.tenant(subdomain);
  await Promise.all([
    client.invalidateQueries({ queryKey: tenant.media.folders }),
    client.invalidateQueries({ queryKey: tenant.media.list }),
  ]);
}

/** Invalidate the whole media subtree (manual refresh / upload success). */
export function invalidateMediaAll(client: QueryClient, subdomain: string): Promise<void> {
  return client.invalidateQueries({
    queryKey: queryKeys.tenant(subdomain).media.all,
  });
}

/** The storage meter's query key (owned here so delete mutations
 *  can invalidate it alongside the list). */
export function mediaStorageQueryKey(subdomain: string) {
  return [...queryKeys.tenant(subdomain).media.all, 'storage'] as const;
}

/** Invalidate list + storage (item deletes free storage). */
export async function invalidateMediaListAndStorage(
  client: QueryClient,
  subdomain: string
): Promise<void> {
  await Promise.all([
    client.invalidateQueries({
      queryKey: queryKeys.tenant(subdomain).media.list,
    }),
    client.invalidateQueries({ queryKey: mediaStorageQueryKey(subdomain) }),
  ]);
}

/** Invalidate folders + list + storage (folder delete frees storage). */
export async function invalidateMediaFoldersListAndStorage(
  client: QueryClient,
  subdomain: string
): Promise<void> {
  const tenant = queryKeys.tenant(subdomain);
  await Promise.all([
    client.invalidateQueries({ queryKey: tenant.media.folders }),
    client.invalidateQueries({ queryKey: tenant.media.list }),
    client.invalidateQueries({ queryKey: mediaStorageQueryKey(subdomain) }),
  ]);
}

/* ------------------------------------------------------------------ */
/* Queries.                                                            */
/* ------------------------------------------------------------------ */

export interface MediaDataOptions {
  /** Seed for the first render (tests / server props); the server
   *  route hydrates the cache instead and passes nothing. The seed
   *  is the initial scope's first page, already scoped by the
   *  caller; `initialTotal` is that scope's total. */
  initialItems?: MediaItemResponse[] | undefined;
  initialTotal?: number | undefined;
  /** Seed folder set (tests): seeds children/path caches via
   *  `seedMediaFolderCaches`; the route hydrates instead. */
  initialFolders?: MediaFolder[] | undefined;
  /** Fetch only while true (the picker fetches only while open). */
  enabled?: boolean | undefined;
}

export function useMediaItems(
  subdomain: string,
  scope: MediaListScope,
  options: MediaDataOptions = {}
) {
  const definition = mediaListQuery(subdomain, scope);
  return useInfiniteQuery<
    MediaListPage,
    Error,
    MediaListInfiniteData,
    unknown[],
    number
  >({
    queryKey: definition.queryKey,
    queryFn: definition.queryFn,
    initialPageParam: definition.initialPageParam,
    getNextPageParam: definition.getNextPageParam,
    ...(options.enabled !== undefined ? { enabled: options.enabled } : {}),
    ...(options.initialItems !== undefined
      ? {
          initialData: {
            pages: [
              {
                items: options.initialItems,
                total: options.initialTotal ?? options.initialItems.length,
              },
            ],
            pageParams: [0],
          },
        }
      : {}),
  });
}

export function useMediaFolderChildren(
  subdomain: string,
  parentId: string | null,
  options: MediaDataOptions = {}
) {
  const definition = mediaFolderChildrenQuery(subdomain, parentId);
  return useQuery({
    queryKey: definition.queryKey,
    queryFn: definition.queryFn,
    staleTime: definition.staleTime,
    refetchOnWindowFocus: definition.refetchOnWindowFocus,
    ...(options.enabled !== undefined ? { enabled: options.enabled } : {}),
  });
}

/** Breadcrumb chain for the folder being viewed (root-first). */
export function useMediaFolderPath(
  subdomain: string,
  folderId: string | null,
  options: { enabled?: boolean | undefined } = {}
) {
  const definition = mediaFolderPathQuery(subdomain, folderId);
  return useQuery({
    queryKey: definition.queryKey,
    queryFn: definition.queryFn,
    staleTime: definition.staleTime,
    refetchOnWindowFocus: definition.refetchOnWindowFocus,
    enabled: options.enabled ?? folderId !== null,
  });
}

/**
 * Ancestry labels for many folders at once (search results): one
 * batched paths request for the folders whose chain is not already
 * cached, merged with the cached chains. Returns folderId -> label.
 */
export function useMediaFolderPathLabels(
  subdomain: string,
  folderIds: Array<string | null>,
  options: { enabled?: boolean | undefined } = {}
) {
  const client = useQueryClient();
  const tenant = queryKeys.tenant(subdomain);
  const uniqueIds = [...new Set(folderIds.filter((id) => id !== null))].sort();
  // Chains already cached (seeded, prefetched, or fetched for
  // breadcrumbs) label synchronously — no "in Library" flash while
  // the batched request for the rest is in flight.
  const cachedLabels = new Map<string, string>();
  for (const folderId of uniqueIds) {
    const cached = client.getQueryData<FolderPathEntry[]>(
      mediaFolderPathQuery(subdomain, folderId).queryKey
    );
    if (cached) cachedLabels.set(folderId, formatFolderPathLabel(cached));
  }
  return useQuery({
    queryKey: [...tenant.media.folders, 'paths', uniqueIds.join(',')] as const,
    ...(cachedLabels.size > 0 ? { placeholderData: cachedLabels } : {}),
    queryFn: async ({ signal }): Promise<Map<string, string>> => {
      const labels = new Map<string, string>();
      const missing: string[] = [];
      for (const folderId of uniqueIds) {
        const cached = client.getQueryData<FolderPathEntry[]>(
          mediaFolderPathQuery(subdomain, folderId).queryKey
        );
        if (cached) {
          labels.set(folderId, formatFolderPathLabel(cached));
        } else {
          missing.push(folderId);
        }
      }
      if (missing.length > 0) {
        const data = await api.post(
          buildTenantApiPath(subdomain, '/media/folders/paths'),
          { folderIds: missing },
          { schema: FolderPathsResponseSchema, signal }
        );
        for (const entry of data.paths) {
          client.setQueryData(
            mediaFolderPathQuery(subdomain, entry.folderId).queryKey,
            entry.path
          );
          labels.set(entry.folderId, formatFolderPathLabel(entry.path));
        }
      }
      return labels;
    },
    ...folderQueryFreshness,
    enabled: (options.enabled ?? true) && uniqueIds.length > 0,
  });
}

/** Exact subtree counts for the delete-folder confirmation. */
export function useMediaFolderImpact(
  subdomain: string,
  folderId: string | null,
  options: { enabled?: boolean | undefined } = {}
) {
  const tenant = queryKeys.tenant(subdomain);
  return useQuery({
    queryKey: [...tenant.media.folders, 'impact', folderId] as const,
    queryFn: async ({ signal }) =>
      api.get(
        buildTenantApiPath(subdomain, `/media/folders/${folderId}/impact`),
        { schema: FolderImpactResponseSchema, signal }
      ),
    ...folderQueryFreshness,
    enabled: (options.enabled ?? true) && folderId !== null,
  });
}

/**
 * Seed the children/path caches from a known folder set (the
 * explorer's `initialFolders` test/seed prop): every level present
 * in the set and every folder's chain become cache entries, so
 * seeded renders fetch nothing. Production seeding is the route's
 * server prefetch, not this helper.
 */
export function seedMediaFolderCaches(
  client: QueryClient,
  subdomain: string,
  folders: MediaFolder[]
): void {
  const byParent = new Map<string | null, MediaFolder[]>();
  const byId = new Map<string, MediaFolder>();
  for (const folder of folders) {
    byId.set(folder.id, folder);
    const siblings = byParent.get(folder.parentId ?? null) ?? [];
    siblings.push(folder);
    byParent.set(folder.parentId ?? null, siblings);
  }
  for (const [parentId, children] of byParent) {
    client.setQueryData(
      mediaFolderChildrenQuery(subdomain, parentId).queryKey,
      children
    );
  }
  for (const folder of folders) {
    const path: FolderPathEntry[] = [];
    const visited = new Set<string>();
    let cursor: MediaFolder | undefined = folder;
    while (cursor && !visited.has(cursor.id)) {
      visited.add(cursor.id);
      path.unshift({
        id: cursor.id,
        parentId: cursor.parentId ?? null,
        name: cursor.name,
      });
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
    client.setQueryData(
      mediaFolderPathQuery(subdomain, folder.id).queryKey,
      path
    );
  }
}

/* ------------------------------------------------------------------ */
/* Duplicate check — the library-side single call path (spec §6.1).    */
/* Both library callers go through here; the import modal's staging    */
/* caller adopts it in PR-133-4. Failures throw `ApiError` — callers    */
/* decide how to present them; nothing is swallowed here.              */
/* ------------------------------------------------------------------ */

export interface DuplicateCheckEntry {
  clientKey: string;
  name: string;
  fileSize: number;
  folderId: string | null;
}

export function checkMediaDuplicates(
  subdomain: string,
  folderId: string | null,
  entries: DuplicateCheckEntry[],
  signal?: AbortSignal
): Promise<CheckDuplicatesResponse> {
  return api.post(buildTenantApiPath(subdomain, '/media/check-duplicates'), {
    folderId,
    entries,
  }, {
    schema: CheckDuplicatesResponseSchema,
    ...(signal ? { signal } : {}),
  });
}

/* ------------------------------------------------------------------ */
/* Mutations. Each hook names its invalidation in its `onSuccess`.     */
/* ------------------------------------------------------------------ */

/** Folder create — invalidates: folders + list. Returns the folder. */
export function useCreateFolder(subdomain: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      name: string;
      parentId: string | null;
    }): Promise<MediaFolder> => {
      const folder = await api.post(buildTenantApiPath(subdomain, '/media/folders'), {
        name: input.name,
        parentId: input.parentId,
      }, { schema: MediaFolderSchema });
      return toMediaFolder(folder);
    },
    onSuccess: () => invalidateMediaFoldersAndList(client, subdomain),
  });
}

/** Folder rename — invalidates: folders + list. */
export function useRenameFolder(subdomain: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: { folderId: string; name: string }): Promise<MediaFolder> => {
      const folder = await api.patch(
        buildTenantApiPath(subdomain, `/media/folders/${input.folderId}`),
        { name: input.name },
        { schema: MediaFolderSchema }
      );
      return toMediaFolder(folder);
    },
    onSuccess: () => invalidateMediaFoldersAndList(client, subdomain),
  });
}

/** Folder delete — invalidates: folders + list + storage. */
export function useDeleteFolder(subdomain: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (folderId: string): Promise<DeleteFolderResponse> =>
      api.delete(buildTenantApiPath(subdomain, `/media/folders/${folderId}`), {
        schema: DeleteFolderResponseSchema,
      }),
    onSuccess: () => invalidateMediaFoldersListAndStorage(client, subdomain),
  });
}

/** Move/reparent a single item or a folder — invalidates: folders + list. */
export function useReparentMedia(subdomain: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      targetFolderId: string | null;
      mediaId?: string | undefined;
      folderId?: string | undefined;
    }): Promise<void> => {
      if (input.mediaId) {
        await api.patch(
          buildTenantApiPath(subdomain, `/media/${input.mediaId}`),
          { folderId: input.targetFolderId },
          { schema: MediaItemSchema }
        );
        return;
      }
      if (input.folderId) {
        await api.patch(
          buildTenantApiPath(subdomain, `/media/folders/${input.folderId}`),
          { parentId: input.targetFolderId },
          { schema: MediaFolderSchema }
        );
      }
    },
    onSuccess: () => invalidateMediaFoldersAndList(client, subdomain),
  });
}

/** Item caption update — invalidates: list. Optimistic: the legacy
 *  surface updated the caption in place without a refetch; the cache
 *  update + rollback below preserves exactly that behaviour. */
export function useUpdateItemCaption(subdomain: string) {
  const client = useQueryClient();
  const listKey = queryKeys.tenant(subdomain).media.list;
  return useMutation({
    mutationFn: async (input: {
      mediaId: string;
      captionText: string;
    }): Promise<MediaItemResponse> => {
      const item = await api.patch(
        buildTenantApiPath(subdomain, `/media/${input.mediaId}`),
        { captionText: input.captionText },
        { schema: MediaItemSchema }
      );
      return toMediaItemResponse(item);
    },
    onMutate: async (input) => {
      await client.cancelQueries({ queryKey: listKey });
      // Scoped paging (spec 335): the item can sit in any loaded
      // scope's pages, so the optimistic caption patches every
      // cached list query and rollback restores each one.
      const previous = client.getQueriesData<MediaListInfiniteData>({
        queryKey: listKey,
      });
      client.setQueriesData<MediaListInfiniteData>(
        { queryKey: listKey },
        (prev) =>
          prev
            ? {
                ...prev,
                pages: prev.pages.map((page) => ({
                  ...page,
                  items: page.items.map((m) =>
                    m.id === input.mediaId
                      ? { ...m, captionText: input.captionText }
                      : m
                  ),
                })),
              }
            : prev
      );
      return { previous };
    },
    onError: (_error, _input, context) => {
      for (const [key, data] of context?.previous ?? []) {
        if (data) {
          client.setQueryData(key, data);
        }
      }
    },
    onSuccess: () => invalidateMediaList(client, subdomain),
  });
}

/** Item delete — invalidates: list + storage. */
export function useDeleteMediaItem(subdomain: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (mediaId: string): Promise<DeleteMediaItemResponse> =>
      api.delete(buildTenantApiPath(subdomain, `/media/${mediaId}`), {
        schema: DeleteMediaItemResponseSchema,
      }),
    onSuccess: () => invalidateMediaListAndStorage(client, subdomain),
  });
}

/** Batch delete — invalidates: list + storage. */
export function useBatchDeleteMedia(subdomain: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (mediaIds: string[]): Promise<BatchMediaResponse> =>
      api.post(buildTenantApiPath(subdomain, '/media/batch'), {
        action: 'delete',
        mediaIds,
      }, { schema: BatchMediaResponseSchema }),
    onSuccess: () => invalidateMediaListAndStorage(client, subdomain),
  });
}

/** Batch move — invalidates: folders + list (destination counts change). */
export function useBatchMoveMedia(subdomain: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      mediaIds: string[];
      folderId: string | null;
    }): Promise<BatchMediaResponse> =>
      api.post(buildTenantApiPath(subdomain, '/media/batch'), {
        action: 'move',
        mediaIds: input.mediaIds,
        folderId: input.folderId,
      }, { schema: BatchMediaResponseSchema }),
    onSuccess: () => invalidateMediaFoldersAndList(client, subdomain),
  });
}

/** Batch caption — the legacy surface PATCHed each item individually
 *  (append needs the existing caption per item); semantics preserved.
 *  Invalidates: list. Throws when any item fails, after all settle. */
export function useBatchCaptionMedia(subdomain: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      mediaIds: string[];
      items: MediaItemResponse[];
      text: string;
      mode: BatchCaptionMode;
    }): Promise<void> => {
      const results = await Promise.allSettled(
        input.mediaIds.map(async (id) => {
          const existing = input.items.find((m) => m.id === id);
          const newCaption =
            input.mode === 'append' && existing?.captionText
              ? `${existing.captionText}\n${input.text}`
              : input.text;
          await api.patch(
            buildTenantApiPath(subdomain, `/media/${id}`),
            { captionText: newCaption },
            { schema: MediaItemSchema }
          );
        })
      );
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) {
        throw failed.reason;
      }
    },
    onSuccess: () => invalidateMediaList(client, subdomain),
  });
}
