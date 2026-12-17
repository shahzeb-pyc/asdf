'use client';

/**
 * The Media Library picker for the Create Posts dialogue.
 *
 * One picker serves every attach point: Bulk Post opens it in
 * multi-select mode (each chosen file becomes its own post block),
 * and a block's "Attach media" slot opens the same picker in
 * single-select mode (one tap attaches and closes). The picker IS
 * the Media Library, not a lookalike of it:
 *
 *   - The Library tab composes the library's own pieces — its
 *     toolbar pieces (search, Type / Ratio / Captions, sort,
 *     grid/table switch — Style A arrangement: one search field
 *     plus a Filters button, with the filter/sort menus behind
 *     that button), its scoped server-side filter/sort (spec 335),
 *     its breadcrumb trail, its subfolder rows, and its grid tiles /
 *     table rows — over the library's own React Query data (same
 *     scoped queries, same 500-per-page paging, same cache as the
 *     library page). It opens at
 *     the library root, and the user moves to ANY folder exactly
 *     as in the library; nothing confines browsing to one folder.
 *   - The Upload from device tab has two modes (see the
 *     `deviceUploads` prop). 'library' (default, every existing
 *     caller) opens the library's own import modal (staging,
 *     duplicate flags, 3-concurrency engine, pause/resume/
 *     cancel/retry, completion summary) with the destination
 *     LOCKED to the page's folder (named after the page,
 *     auto-created if missing), so device uploads always land
 *     there. 'staged' (Facebook Pages composer only) opens the
 *     composer's own staged uploader instead: device uploads land
 *     under the user's post-staging prefix, never create a library
 *     row, and never appear in the library listing — at queue time
 *     the route adopts the staged key as the post's own media.
 *     The old page-folder destination for device uploads is gone
 *     for the composer with the library link itself; other callers
 *     keep it exactly as before.
 *
 * What is deliberately NOT the library: folder management. The
 * picker is browse + select only — no rename / move / delete
 * folder or item actions, no batch bar, no caption editing from
 * the grid (table-view caption editing is disabled in the picker,
 * because it is browse + select only). Those
 * actions live on the library page. The two replicated pieces are
 * the breadcrumb row (clickable crumbs, no drag-drop reparenting)
 * and the subfolder rows (same row layout, no management
 * buttons), because the library's own versions bundle the
 * management actions the picker must not offer.
 *
 * Spec 323 carousel additions are OPT-IN props only
 * (`carouselAttach`, `bulkCarousel`): the Facebook Schedule
 * composer passes them, every other caller (Publish Now,
 * Instagram/Threads) passes neither and keeps today's behaviour
 * byte-identically. In those modes selection order is publish
 * order, so confirms hand back the click-ordered list; plain
 * multi keeps its historical library-order list.
 *
 * Captions: the media attached here carries its saved library
 * caption (`captionText`) through to the dialogue, which prefills
 * an empty block's text from it. Device uploads get their saved
 * caption from the uploader itself (filename without extension,
 * in both the library modal and the staged uploader), so their
 * blocks prefill the same way.
 */

import * as React from 'react';
import dynamic from 'next/dynamic';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { MediaFolder, MediaItemResponse } from '@fbuploadpro/contracts';
import {
  CAROUSEL_MAX_PHOTOS,
  CAROUSEL_MIN_PHOTOS,
  FolderListResponseSchema,
  FolderResponseSchema,
  type ComposerMedia,
} from '@fbuploadpro/contracts';
import { api, buildTenantApiPath } from '@/lib/api';
import { reportError } from '@/lib/report-error';
import { setPreference, preferences } from '@/lib/storage/preferences';
import { cn } from '@/lib/utils';
import {
  CircleAlertIcon,
  FolderIcon,
  ImageIcon,
  LayoutGridIcon,
  ListIcon,
  SearchIcon,
} from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/shared/ui/alert';
import { Button } from '@/components/shared/ui/button';
import { toast } from '@/components/shared/ui/toast';
import { Input } from '@/components/shared/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/shared/ui/dialog';
import { EmptyState } from '@/components/shared/ui/empty-state';
import { Skeleton } from '@/components/shared/ui/skeleton';
import {
  Table,
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/shared/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/shared/ui/tabs';
import {
  buildMediaListScope,
  flattenMediaPages,
  mediaFoldersQuery,
  mediaListQuery,
  mediaScopeTotal,
  invalidateMediaAll,
  invalidateMediaList,
  toMediaFolder,
  useMediaItems,
  useUpdateItemCaption,
  type MediaListInfiniteData,
} from '@/components/media/media-data';
import { MediaAssetCard } from '@/components/media/media-asset-card';
import { MediaTableRow } from '@/components/media/media-table-row';
import {
  buildFolderBreadcrumbs,
  formatFolderAncestryPath,
} from '@/components/media/media-library-breadcrumbs';
import {
  getEmptyStateInfo,
  getScopeTagLabel,
  ASPECT_RATIO_SHORT_VALUES,
  CAPTION_STATUS_SHORT_VALUES,
  MEDIA_TYPE_LABELS,
  SORT_OPTION_SHORT_VALUES,
} from '@/components/media/media-library-filters';
import {
  computeActiveFilterCount,
  computeNextSelection,
  getInitialViewMode,
} from '@/components/media/media-library-helpers';
import {
  ToolbarMenu,
  TYPE_DROPDOWN_OPTIONS,
  RATIO_DROPDOWN_OPTIONS,
  CAPTION_DROPDOWN_OPTIONS,
  SORT_DROPDOWN_OPTIONS,
} from '@/components/media/media-library-toolbar';
import type {
  AspectRatioFilterKey,
  CaptionStatusFilterKey,
  MediaTypeFilterKey,
  MediaViewMode,
  SortOptionKey,
} from '@/components/media/media-types';
import { toComposerMedia } from './create-posts-types';
import { ComposerStagedUpload } from './composer-staged-upload';

/**
 * The library's preview + import dialogs are closed-by-default UI
 * in the library itself (next/dynamic, ssr:false) — the picker
 * loads them the same way so a closed picker ships neither.
 */
const MediaPreviewModal = dynamic(
  () =>
    import('@/components/media/media-preview-modal').then((m) => ({
      default: m.MediaPreviewModal,
    })),
  { ssr: false }
);

const MediaImportModal = dynamic(
  () =>
    import('@/components/media/media-import-modal').then((m) => ({
      default: m.MediaImportModal,
    })),
  { ssr: false }
);

export interface MediaLibraryPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  subdomain: string;
  pageName: string;
  mode: 'single' | 'multi';
  /**
   * Media/posting separation: which device-upload path the
   * device tab uses. 'library' (default) is the historical path —
   * the library's import modal into the page-named folder — and is
   * what every existing caller (Publish Now, Instagram/Threads
   * schedule) keeps, untouched. 'staged' is the Facebook Pages
   * composer path: the composer's own staged uploader, whose files
   * never create a library row and are adopted as post-owned
   * media at queue time. Only the Facebook composer passes
   * 'staged'; no other caller is affected.
   */
  deviceUploads?: 'library' | 'staged';
  /**
   * Composer-only (single-file Add button): when set, a single staged
   * device upload does NOT auto-attach and close. It joins the pending
   * uploaded list and attaches only when the user taps the Add button,
   * exactly like the multi-file flow. Every other caller leaves this
   * unset and keeps single auto-attach-and-close exactly as before —
   * including the FB Publish Now page, which shares the staged-single
   * path. Library-tab selection and the import-modal ('library')
   * single path are unaffected either way.
   */
  confirmSingleStagedUpload?: boolean | undefined;
  onSingleAttach: (media: ComposerMedia) => void;
  onMultiAttach: (media: ComposerMedia[]) => void;
  /**
   * Spec 323 block-attach mode (Facebook Schedule composer only):
   * instead of single-tap attach, the user ticks 1 video OR 1–10
   * photos and confirms; the ordered list attaches to the target
   * block. When the block already has photos, only photos can be
   * ticked and they append after them, up to 10 in total. Unset
   * for every other caller — single mode is then exactly as before.
   */
  carouselAttach?:
    | {
        /** Block the selection attaches to; changing it clears any
         *  selection left over from another block. */
        targetId: string;
        /** Photos already on the block (0 for an empty block). */
        existingPhotoCount: number;
        onAttach: (media: ComposerMedia[]) => void;
      }
    | undefined;
  /**
   * Spec 323 bulk carousel choice (Facebook Schedule composer
   * only, multi mode): shows the "Each file becomes its own post"
   * vs "Selected photos become one carousel post" radio. Carousel
   * mode ticks 2–10 photos in publish order and confirms through
   * `onCarouselAttach`; each-file mode is today's multi behaviour.
   */
  bulkCarousel?:
    | { onCarouselAttach: (media: ComposerMedia[]) => void }
    | undefined;
  /**
   * Starting tab for this open (the carousel strip's "Upload from
   * device" button). Applied when the picker opens; unset keeps
   * the session-persisted tab exactly as before.
   */
  initialTab?: 'library' | 'device' | undefined;
  /**
   * P11: the composer dialogue's session key. Browsing state
   * (folder, search, filters, selection, uploads) persists across
   * picker opens within one session and resets only when this key
   * changes — i.e. when the dialogue itself opens fresh.
   */
  sessionKey?: number | undefined;
  /**
   * P2: live upload state for the composer's leave guard — the
   * active count plus the furthest-along file, as the import
   * modal reports them. Called only when the values change.
   */
  onUploadsActiveChange?:
    | ((
        count: number,
        furthestAlong: { name: string; progressPercent: number } | null
      ) => void)
    | undefined;
}

function errorText(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

export function MediaLibraryPicker({
  open,
  onOpenChange,
  subdomain,
  pageName,
  mode,
  deviceUploads = 'library',
  confirmSingleStagedUpload = false,
  onSingleAttach,
  onMultiAttach,
  carouselAttach,
  bulkCarousel,
  initialTab,
  sessionKey = 0,
  onUploadsActiveChange,
}: Readonly<MediaLibraryPickerProps>) {
  const queryClient = useQueryClient();
  const folderName = React.useMemo(
    () => (pageName.trim() || 'Page').slice(0, 100),
    [pageName]
  );
  const foldersPath = buildTenantApiPath(subdomain, '/media/folders');
  const foldersDefinition = React.useMemo(
    () => mediaFoldersQuery(subdomain),
    [subdomain]
  );

  // Picker chrome + device-upload state.
  const [tab, setTab] = React.useState<'library' | 'device'>('library');
  const [selectedIds, setSelectedIds] = React.useState<string[]>([]);
  const [pageFolderId, setPageFolderId] = React.useState<string | null>(null);
  const [stagedFiles, setStagedFiles] = React.useState<File[]>([]);
  const [importOpen, setImportOpen] = React.useState(false);
  const [importActiveCount, setImportActiveCount] = React.useState(0);
  // Staged files accepted but not yet uploading (sequential queue):
  // picker-local only — the dialog's leave guard keeps its
  // uploading-only contract via onUploadsActiveChange below.
  const [waitingUploadCount, setWaitingUploadCount] = React.useState(0);
  const [furthestAlongUpload, setFurthestAlongUpload] = React.useState<{
    name: string;
    progressPercent: number;
  } | null>(null);
  const [uploadedItems, setUploadedItems] = React.useState<ComposerMedia[]>([]);
  const [deviceError, setDeviceError] = React.useState<string | null>(null);
  const [resolvingFolder, setResolvingFolder] = React.useState(false);
  const deviceInputRef = React.useRef<HTMLInputElement | null>(null);
  // P8: drag-over highlight for the device-tab drop zone.
  const [isDraggingOverDevice, setIsDraggingOverDevice] = React.useState(false);
  // P1: a late success must never overwrite an attached file.
  const singleAttachedRef = React.useRef(false);
  // P12: a batch invalidates the library cache once, when it settles.
  const pendingInvalidationRef = React.useRef(false);
  const prevActiveCountRef = React.useRef(0);
  const prevReportedUploadsRef = React.useRef<{
    count: number;
    name: string | null;
    progressPercent: number | null;
    waiting: number;
  }>({ count: 0, name: null, progressPercent: null, waiting: 0 });

  // Library browsing state — the explorer's state shape, minus
  // smart views (the library page exposes no in-page switcher for
  // them) and minus management targets (see the header comment).
  const [currentFolderId, setCurrentFolderId] = React.useState<string | null>(null);
  const [viewMode, setViewMode] = React.useState<MediaViewMode>(() =>
    getInitialViewMode()
  );
  const [searchInput, setSearchInput] = React.useState('');
  const [debouncedSearch, setDebouncedSearch] = React.useState('');
  const [mediaTypeFilter, setMediaTypeFilter] =
    React.useState<MediaTypeFilterKey>('all');
  const [aspectRatioFilter, setAspectRatioFilter] =
    React.useState<AspectRatioFilterKey>('all');
  const [captionStatusFilter, setCaptionStatusFilter] =
    React.useState<CaptionStatusFilterKey>('all');
  const [sortOption, setSortOption] = React.useState<SortOptionKey>('created_at:desc');
  const [previewItem, setPreviewItem] = React.useState<MediaItemResponse | null>(null);
  // Selection survives folder navigation (spec 335): with scoped
  // paging the loaded items are only the current view, so every
  // ticked library item is remembered here for confirm resolution.
  const [selectedItemsById, setSelectedItemsById] = React.useState<
    Map<string, MediaItemResponse>
  >(new Map());
  // Style A top section: the filter/sort controls live behind the
  // Filters button instead of sitting out as always-visible
  // dropdowns. Closed by default, reset on every open.
  const [filtersOpen, setFiltersOpen] = React.useState(false);
  // Spec 323: bulk mode choice ('each' is today's behaviour and the
  // default on every bulk open) + the visible refusal/prune message
  // for the carousel modes — refusals are never silent drops.
  const [bulkMode, setBulkMode] = React.useState<'each' | 'carousel'>('each');
  const [selectionMessage, setSelectionMessage] = React.useState<string | null>(
    null
  );
  const prevOpenRef = React.useRef(false);
  const lastOpenKindRef = React.useRef<string | null>(null);

  // The library's own scoped query (spec 335), fetched only while
  // the picker is open — same scope keys + cache as the library
  // page itself, so a folder browsed there opens warm here.
  const scope = React.useMemo(
    () =>
      buildMediaListScope({
        currentFolderId,
        activeSmartView: null,
        searchQuery: debouncedSearch,
        mediaTypeFilter,
        aspectRatioFilter,
        captionStatusFilter,
        sortOption,
      }),
    [
      currentFolderId,
      debouncedSearch,
      mediaTypeFilter,
      aspectRatioFilter,
      captionStatusFilter,
      sortOption,
    ]
  );
  const itemsQuery = useMediaItems(subdomain, scope, { enabled: open });
  const foldersQuery = useQuery({ ...foldersDefinition, enabled: open });
  const folders = React.useMemo<MediaFolder[]>(
    () => foldersQuery.data ?? [],
    [foldersQuery.data]
  );
  const mediaItems = React.useMemo<MediaItemResponse[]>(
    () => flattenMediaPages(itemsQuery.data),
    [itemsQuery.data]
  );
  const scopeTotal = mediaScopeTotal(itemsQuery.data);
  const isLoading = itemsQuery.isPending || foldersQuery.isPending;
  // A failed next page keeps the loaded grid (Load more stays for
  // retry); the error state is for a failed first load.
  const isError =
    (itemsQuery.isError && mediaItems.length === 0) || foldersQuery.isError;

  const updateCaptionMutation = useUpdateItemCaption(subdomain);

  // ---- Spec 323 carousel modes (opt-in; see props) ----
  const isAttach = carouselAttach !== undefined;
  const existingPhotoCount = carouselAttach?.existingPhotoCount ?? 0;
  const isBulkCarouselMode =
    bulkCarousel !== undefined && mode === 'multi' && bulkMode === 'carousel';
  // Ordered modes: selection order is publish order and the
  // photo/video/cap rules below apply. Plain single/multi are not
  // ordered modes and keep every historical behaviour.
  const orderedMode = isAttach || isBulkCarouselMode;
  const effectiveMulti = mode === 'multi' || isAttach;
  const mediaTypeById = React.useMemo(() => {
    const map = new Map<string, 'image' | 'video'>();
    selectedItemsById.forEach((item) => map.set(item.id, item.mediaType));
    mediaItems.forEach((item) => map.set(item.id, item.mediaType));
    uploadedItems.forEach((item) => map.set(item.id, item.mediaType));
    return map;
  }, [selectedItemsById, mediaItems, uploadedItems]);
  const selectedPhotoCount = selectedIds.filter(
    (id) => mediaTypeById.get(id) === 'image'
  ).length;
  const hasSelectedVideo = selectedIds.some(
    (id) => mediaTypeById.get(id) === 'video'
  );
  const hasSelectedPhoto = selectedPhotoCount > 0;

  /**
   * Why ticking this file would be refused in an ordered mode, in
   * plain language — or null when it can be ticked. The same
   * answer dims unselectable tiles and is shown when a tick is
   * attempted, so a refusal is always visible, never a silent drop.
   */
  const selectionRefusal = React.useCallback(
    (mediaType: 'image' | 'video'): string | null => {
      if (isBulkCarouselMode) {
        if (mediaType === 'video') {
          return "Videos can't be in a carousel post — photos only.";
        }
        if (selectedPhotoCount >= CAROUSEL_MAX_PHOTOS) {
          return `A carousel post can hold up to ${CAROUSEL_MAX_PHOTOS} photos.`;
        }
        return null;
      }
      if (!carouselAttach) return null;
      const existing = carouselAttach.existingPhotoCount;
      if (mediaType === 'video') {
        if (existing > 0) {
          return "This post already has photos — a video can't be added to it.";
        }
        if (hasSelectedPhoto) {
          return 'A carousel post can only contain photos. Remove the photos to attach a video instead.';
        }
        return null;
      }
      if (hasSelectedVideo) {
        return "A video post can't also contain photos. Remove the video to attach photos instead.";
      }
      if (existing + selectedPhotoCount >= CAROUSEL_MAX_PHOTOS) {
        return existing > 0
          ? `This post can hold up to ${CAROUSEL_MAX_PHOTOS} photos in total.`
          : `A carousel post can hold up to ${CAROUSEL_MAX_PHOTOS} photos.`;
      }
      return null;
    },
    [
      isBulkCarouselMode,
      carouselAttach,
      selectedPhotoCount,
      hasSelectedPhoto,
      hasSelectedVideo,
    ]
  );

  // P11: fresh state only when the composer dialogue itself opens
  // fresh (sessionKey change) — not on every picker open. Within
  // one session the user keeps their folder, search, filters and
  // selection across picker opens; browsing still starts at the
  // library root, never inside the page's folder.
  React.useEffect(() => {
    setTab('library');
    setSelectedIds([]);
    setPageFolderId(null);
    setStagedFiles([]);
    setImportOpen(false);
    setImportActiveCount(0);
    setWaitingUploadCount(0);
    setFurthestAlongUpload(null);
    setUploadedItems([]);
    setDeviceError(null);
    setCurrentFolderId(null);
    setSearchInput('');
    setDebouncedSearch('');
    setMediaTypeFilter('all');
    setAspectRatioFilter('all');
    setCaptionStatusFilter('all');
    setSortOption('created_at:desc');
    setPreviewItem(null);
    setFiltersOpen(false);
    setSelectedItemsById(new Map());
    singleAttachedRef.current = false;
    pendingInvalidationRef.current = false;
    prevActiveCountRef.current = 0;
    setBulkMode('each');
    setSelectionMessage(null);
    lastOpenKindRef.current = null;
  }, [sessionKey]);

  // P1: the single-attach guard resets on every picker open, so a
  // new attach in the same session is never blocked by a previous
  // one — while a late success within one open is still ignored.
  React.useEffect(() => {
    if (open) singleAttachedRef.current = false;
  }, [open ]);

  // Spec 323 open transitions (only when a carousel prop is in
  // play — other callers keep P11 persistence untouched): a
  // selection made for one purpose (bulk, or attaching to block A)
  // must never leak into another (attaching to block B), bulk
  // always starts on "Each file becomes its own post", and an
  // explicit starting tab wins for this open.
  const openKind = carouselAttach
    ? `attach:${carouselAttach.targetId}`
    : bulkCarousel !== undefined && mode === 'multi'
      ? 'bulk'
      : mode;
  React.useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open || wasOpen) return;
    if (initialTab) setTab(initialTab);
    if (carouselAttach === undefined && bulkCarousel === undefined) return;
    if (lastOpenKindRef.current !== null && lastOpenKindRef.current !== openKind) {
      setSelectedIds([]);
      setUploadedItems([]);
      setSelectionMessage(null);
    }
    lastOpenKindRef.current = openKind;
    if (openKind === 'bulk') setBulkMode('each');
  }, [open, openKind, initialTab, carouselAttach, bulkCarousel]);

  // P12: when a batch settles (active count drops to zero after
  // having been live) and at least one file succeeded, invalidate
  // the library cache exactly once — not once per file.
  React.useEffect(() => {
    const prev = prevActiveCountRef.current;
    prevActiveCountRef.current = importActiveCount;
    if (prev > 0 && importActiveCount === 0 && pendingInvalidationRef.current) {
      pendingInvalidationRef.current = false;
      void invalidateMediaAll(queryClient, subdomain);
    }
  }, [importActiveCount, queryClient, subdomain]);

  // Search debounce, as in the explorer: 250ms, immediate on clear.
  React.useEffect(() => {
    if (!searchInput.trim()) {
      setDebouncedSearch('');
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedSearch(searchInput.trim().toLowerCase());
    }, 250);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const breadcrumbs = React.useMemo(
    () => buildFolderBreadcrumbs(currentFolderId, folders),
    [currentFolderId, folders]
  );
  const currentSubfolders = React.useMemo(
    () => folders.filter((f) => (f.parentId ?? null) === (currentFolderId ?? null)),
    [folders, currentFolderId]
  );
  // The loaded pages ARE the current view: scoping, filtering, and
  // sorting happened server-side (spec 335).
  const displayedMediaItems = mediaItems;
  const activeFilterCount = computeActiveFilterCount(
    mediaTypeFilter,
    aspectRatioFilter,
    captionStatusFilter
  );
  const activeFilterLabels = React.useMemo(() => {
    const labels: string[] = [];
    if (mediaTypeFilter !== 'all') labels.push(`Type: ${MEDIA_TYPE_LABELS[mediaTypeFilter]}`);
    if (aspectRatioFilter !== 'all') {
      labels.push(`Ratio: ${ASPECT_RATIO_SHORT_VALUES[aspectRatioFilter]}`);
    }
    if (captionStatusFilter !== 'all') {
      labels.push(`Captions: ${CAPTION_STATUS_SHORT_VALUES[captionStatusFilter]}`);
    }
    return labels;
  }, [mediaTypeFilter, aspectRatioFilter, captionStatusFilter]);

  const currentFolderName =
    currentFolderId != null
      ? (folders.find((f) => f.id === currentFolderId)?.name ?? null)
      : null;

  const navigateRoot = React.useCallback(() => setCurrentFolderId(null), []);
  const navigateFolder = React.useCallback(
    (folderId: string | null) => setCurrentFolderId(folderId),
    []
  );

  const handleChangeViewMode = React.useCallback((next: MediaViewMode) => {
    setViewMode(next);
    setPreference(preferences.mediaViewMode, next);
  }, []);

  const handleClearFilters = React.useCallback(() => {
    setMediaTypeFilter('all');
    setAspectRatioFilter('all');
    setCaptionStatusFilter('all');
  }, []);

  const handleClearSearch = React.useCallback(() => {
    setSearchInput('');
    setDebouncedSearch('');
  }, []);

  const handleRetryLoad = React.useCallback(() => {
    void itemsQuery.refetch();
    void foldersQuery.refetch();
  }, [itemsQuery, foldersQuery]);

  const handleLoadMore = React.useCallback(() => {
    itemsQuery.fetchNextPage({ throwOnError: true }).catch((error: unknown) => {
      reportError(error, { source: 'media-picker-load-more' });
    });
  }, [itemsQuery]);

  // Remember ticked library items for confirm resolution after
  // folder navigation (scoped paging loads only the current view).
  const rememberSelected = React.useCallback(
    (items: MediaItemResponse[]) => {
      if (items.length === 0) return;
      setSelectedItemsById((prev) => {
        const next = new Map(prev);
        items.forEach((item) => next.set(item.id, item));
        return next;
      });
    },
    []
  );

  // Selection: the library's own model (checkbox + shift-range).
  // Single mode previews first (P7): every select/preview gesture
  // opens the library preview with an "Attach this file" button
  // instead of attaching instantly.
  const handleToggleSelect = React.useCallback(
    (mediaId: string, options?: { shiftKey?: boolean | undefined }) => {
      if (mode === 'single' && !isAttach) {
        const item = mediaItems.find((m) => m.id === mediaId);
        if (item) setPreviewItem(item);
        return;
      }
      if (orderedMode) {
        // Click order is publish order here: one file per tick, no
        // shift-range (a range has no single click order), and a
        // refused tick says why instead of doing nothing.
        if (selectedIds.includes(mediaId)) {
          setSelectedIds((prev) => prev.filter((id) => id !== mediaId));
          setSelectionMessage(null);
          return;
        }
        const mediaType = mediaTypeById.get(mediaId);
        const refusal = mediaType ? selectionRefusal(mediaType) : null;
        if (refusal) {
          setSelectionMessage(refusal);
          return;
        }
        rememberSelected(mediaItems.filter((m) => m.id === mediaId));
        setSelectedIds((prev) => [...prev, mediaId]);
        setSelectionMessage(null);
        return;
      }
      const allIds = displayedMediaItems.map((m) => m.id);
      const next = computeNextSelection(
        selectedIds,
        mediaId,
        allIds,
        options?.shiftKey
      );
      rememberSelected(
        displayedMediaItems.filter((item) => next.includes(item.id))
      );
      setSelectedIds(next);
    },
    [
      mode,
      isAttach,
      orderedMode,
      mediaItems,
      displayedMediaItems,
      selectedIds,
      mediaTypeById,
      selectionRefusal,
      rememberSelected,
    ]
  );

  // Spec 323: switching bulk to carousel keeps the ticked photos
  // (click order, first 10) and says plainly what was deselected —
  // videos and overflow are never dropped silently.
  const handleBulkModeChange = React.useCallback(
    (next: 'each' | 'carousel') => {
      setBulkMode(next);
      if (next === 'each') {
        setSelectionMessage(null);
        return;
      }
      const photos = selectedIds.filter(
        (id) => mediaTypeById.get(id) === 'image'
      );
      const kept = photos.slice(0, CAROUSEL_MAX_PHOTOS);
      const dropped = selectedIds.length - kept.length;
      if (dropped > 0) {
        setSelectedIds(kept);
        setSelectionMessage(
          `Videos can't be in a carousel post, and a carousel holds up to ${CAROUSEL_MAX_PHOTOS} photos — ${dropped} file${dropped === 1 ? ' was' : 's were'} deselected.`
        );
      } else {
        setSelectionMessage(null);
      }
    },
    [selectedIds, mediaTypeById]
  );

  // Select-all compares MEMBERSHIP, not counts: selection persists
  // across folders, so a count coincidence (2 picked in Folder A,
  // 2 shown in Folder B) must never wipe the Folder A picks.
  const allDisplayedSelected =
    displayedMediaItems.length > 0 &&
    displayedMediaItems.every((item) => selectedIds.includes(item.id));
  const handleSelectAll = React.useCallback(() => {
    setSelectedIds((prev) => {
      const displayedIds = new Set(displayedMediaItems.map((item) => item.id));
      const allSelected = displayedMediaItems.every((item) =>
        prev.includes(item.id)
      );
      if (allSelected) {
        // Deselect only the displayed items; picks in other folders stay.
        return prev.filter((id) => !displayedIds.has(id));
      }
      const missing = displayedMediaItems
        .map((item) => item.id)
        .filter((id) => !prev.includes(id));
      return [...prev, ...missing];
    });
    rememberSelected(displayedMediaItems);
  }, [displayedMediaItems, rememberSelected]);

  const handlePreview = React.useCallback(
    (item: MediaItemResponse) => {
      setPreviewItem(item);
    },
    []
  );

  // While the import modal has live uploads, the picker must not
  // close under it — dismissal would unmount the modal and strand
  // the in-flight successes. The modal itself blocks dismissal
  // during progress the same way; finishing or cancelling there
  // re-enables the picker.
  const uploadsActive = importActiveCount > 0;
  const handlePickerOpenChange = React.useCallback(
    (next: boolean) => {
      if (!next && uploadsActive) return;
      onOpenChange(next);
    },
    [uploadsActive, onOpenChange]
  );

  const handleUpdateCaption = React.useCallback(
    (mediaId: string, captionText: string) => {
      updateCaptionMutation.mutate(
        { mediaId, captionText },
        {
          onError: (error) =>
            reportError(error, { source: 'media-picker-update-caption' }),
        }
      );
    },
    [updateCaptionMutation]
  );

  // Page-named folder, for device uploads ONLY — never a browsing
  // restriction. Lists first, creates only when missing, and on a
  // create race (409 "already exists") re-lists instead of failing.
  // P10: the match is (parent = root, name) — a nested folder with
  // the same name can never capture device uploads. A newly created
  // folder is seeded into the folders cache so the import modal
  // names its destination correctly on first render.
  const resolvePageFolder = React.useCallback(async (): Promise<string> => {
    const list = await api.get(foldersPath, { schema: FolderListResponseSchema });
    const found = list.folders.find(
      (folder) => folder.name === folderName && (folder.parentId ?? null) === null
    );
    if (found) return found.id;
    try {
      const created = await api.post(
        foldersPath,
        { name: folderName },
        { schema: FolderResponseSchema }
      );
      queryClient.setQueryData<MediaFolder[]>(
        foldersDefinition.queryKey,
        (prev) =>
          prev ? [...prev, toMediaFolder(created)] : [toMediaFolder(created)]
      );
      void invalidateMediaList(queryClient, subdomain);
      return created.id;
    } catch {
      const relist = await api.get(foldersPath, {
        schema: FolderListResponseSchema,
      });
      const raced = relist.folders.find(
        (folder) => folder.name === folderName && (folder.parentId ?? null) === null
      );
      if (raced) return raced.id;
      throw new Error(`Couldn't open the "${folderName}" folder. Please try again.`);
    }
  }, [foldersPath, folderName, foldersDefinition.queryKey, queryClient, subdomain]);

  // Device uploads go through the library's import modal. The modal
  // owns staging, duplicate flags, the 3-concurrency engine and
  // progress; the picker only supplies the files and collects the
  // successes. The destination is locked to the page folder.
  const handleDeviceFiles = React.useCallback(
    async (files: FileList | null) => {
      if (!files || files.length === 0) return;
      const chosen = Array.from(files);
      setDeviceError(null);
      setResolvingFolder(true);
      try {
        const id = pageFolderId ?? (await resolvePageFolder());
        setPageFolderId(id);
        setStagedFiles(chosen);
        setImportOpen(true);
      } catch (error) {
        setDeviceError(
          errorText(error, "Couldn't open this page's folder. Please try again.")
        );
      } finally {
        setResolvingFolder(false);
      }
    },
    [pageFolderId, resolvePageFolder]
  );

  // Spec 323: a device upload joins the ordered selection only
  // when the carousel rules allow it; otherwise it is listed as
  // uploaded, stays unticked, and the reason is shown — the file
  // is never silently swallowed or silently included.
  const joinOrderedSelection = React.useCallback(
    (media: ComposerMedia) => {
      setUploadedItems((prev) =>
        prev.some((u) => u.id === media.id) ? prev : [...prev, media]
      );
      const refusal = selectionRefusal(media.mediaType);
      if (refusal) {
        setSelectionMessage(
          `${media.name} was uploaded but not selected. ${refusal}`
        );
        return;
      }
      setSelectedIds((prev) =>
        prev.includes(media.id) ? prev : [...prev, media.id]
      );
    },
    [selectionRefusal]
  );

  const handleImportSuccess = React.useCallback(
    (item: MediaItemResponse) => {
      const media = toComposerMedia(item);
      // P12: show the new file in the Library tab at once with an
      // optimistic cache insert; the full refetch is deferred until
      // the batch settles (see the importActiveCount effect above),
      // instead of one refetch per file.
      if (item.folderId === currentFolderId && !debouncedSearch) {
        queryClient.setQueriesData<MediaListInfiniteData>(
          {
            queryKey: mediaListQuery(subdomain, scope).queryKey,
            exact: true,
          },
          (prev) => {
            if (!prev || prev.pages.length === 0) return prev;
            if (
              prev.pages.some((page) =>
                page.items.some((m) => m.id === item.id)
              )
            ) {
              return prev;
            }
            const [first, ...rest] = prev.pages;
            return {
              ...prev,
              pages: [
                { items: [...first!.items, item], total: first!.total + 1 },
                ...rest,
              ],
            };
          }
        );
      }
      rememberSelected([item]);
      pendingInvalidationRef.current = true;
      if (orderedMode) {
        joinOrderedSelection(media);
        return;
      }
      if (mode === 'single') {
        // Single mode is one file: attach at once and close through
        // the uploads guard (P1). A second success after the close
        // — e.g. a file staged before "+ Add more" was disabled —
        // is ignored, so it can never overwrite the attached file.
        if (singleAttachedRef.current) return;
        singleAttachedRef.current = true;
        onSingleAttach(media);
        handlePickerOpenChange(false);
        return;
      }
      // Multi mode: a freshly uploaded file is chosen by definition,
      // so it joins the selection and Add selected includes it.
      setUploadedItems((prev) =>
        prev.some((u) => u.id === media.id) ? prev : [...prev, media]
      );
      setSelectedIds((prev) =>
        prev.includes(media.id) ? prev : [...prev, media.id]
      );
    },
    [
      mode,
      orderedMode,
      joinOrderedSelection,
      onSingleAttach,
      handlePickerOpenChange,
      queryClient,
      subdomain,
      scope,
      currentFolderId,
      debouncedSearch,
      rememberSelected,
    ]
  );

  const handleImportClose = React.useCallback(() => {
    setImportOpen(false);
    setStagedFiles([]);
  }, []);

  // Staged device uploads (deviceUploads === 'staged'): the file lives
  // under the post-staging prefix and is NOT a library item — so,
  // unlike the import-modal path, nothing is inserted into the
  // library cache and no library invalidation is scheduled. Single
  // mode attaches at once and closes through the uploads guard (P1);
  // a second success after the close is ignored, so it can never
  // overwrite the attached file — UNLESS confirmSingleStagedUpload
  // is set (Pages composer only): then a single upload joins the
  // pending uploaded list like multi mode, and attaches only when
  // the user taps Add. A later success while one file already
  // awaits Add is ignored: a block takes exactly one medium, so
  // Add must attach deterministically the first file, never a
  // silently queued second one. Multi mode: a freshly uploaded file
  // is chosen by definition, so it joins the selection and Add
  // selected includes it.
  const handleStagedSuccess = React.useCallback(
    (media: ComposerMedia) => {
      if (orderedMode) {
        joinOrderedSelection(media);
        return;
      }
      if (mode === 'single' && !confirmSingleStagedUpload) {
        if (singleAttachedRef.current) return;
        singleAttachedRef.current = true;
        onSingleAttach(media);
        handlePickerOpenChange(false);
        return;
      }
      if (mode === 'single' && uploadedItems.length > 0) return;
      setUploadedItems((prev) =>
        prev.some((u) => u.id === media.id) ? prev : [...prev, media]
      );
      setSelectedIds((prev) =>
        prev.includes(media.id) ? prev : [...prev, media.id]
      );
    },
    [
      mode,
      orderedMode,
      joinOrderedSelection,
      confirmSingleStagedUpload,
      uploadedItems.length,
      onSingleAttach,
      handlePickerOpenChange,
    ]
  );

  // Live upload state for the leave guard, shared by the staged
  // uploader and the import modal: reported only when it changes
  // (P2), so the dialogue never re-renders in a loop.
  const handleActiveUploadsChange = React.useCallback(
    (
      count: number,
      furthest: { name: string; progressPercent: number } | null,
      waitingCount = 0
    ) => {
      setImportActiveCount(count);
      setWaitingUploadCount(waitingCount);
      setFurthestAlongUpload(furthest);
      const prev = prevReportedUploadsRef.current;
      if (
        count !== prev.count ||
        (furthest?.name ?? null) !== prev.name ||
        (furthest?.progressPercent ?? null) !== prev.progressPercent ||
        waitingCount !== prev.waiting
      ) {
        prevReportedUploadsRef.current = {
          count,
          name: furthest?.name ?? null,
          progressPercent: furthest?.progressPercent ?? null,
          waiting: waitingCount,
        };
        // Upstream contract unchanged: the dialog's leave guard
        // keeps its uploading-only count; waiting is picker-local.
        onUploadsActiveChange?.(count, furthest);
      }
    },
    [onUploadsActiveChange]
  );

  // Selection resolved against every remembered tick (not just the
  // displayed view), so files picked across folders all queue.
  const allSelected = React.useMemo(() => {
    const byId = new Map<string, ComposerMedia>();
    selectedItemsById.forEach((item) => {
      if (selectedIds.includes(item.id)) {
        byId.set(item.id, toComposerMedia(item));
      }
    });
    mediaItems
      .filter((item) => selectedIds.includes(item.id))
      .map(toComposerMedia)
      .forEach((item) => byId.set(item.id, item));
    uploadedItems
      .filter((item) => selectedIds.includes(item.id))
      .forEach((item) => byId.set(item.id, item));
    return [...byId.values()];
  }, [selectedItemsById, mediaItems, selectedIds, uploadedItems]);

  // Spec 323: the ordered modes hand back click order (publish
  // order), resolved against library + uploaded items alike.
  const orderedSelected = React.useMemo(() => {
    const byId = new Map<string, ComposerMedia>();
    selectedItemsById.forEach((item) =>
      byId.set(item.id, toComposerMedia(item))
    );
    mediaItems.map(toComposerMedia).forEach((item) => byId.set(item.id, item));
    uploadedItems.forEach((item) => byId.set(item.id, item));
    return selectedIds
      .map((id) => byId.get(id))
      .filter((item): item is ComposerMedia => item !== undefined);
  }, [selectedItemsById, mediaItems, uploadedItems, selectedIds]);

  const handleAttachConfirm = React.useCallback(() => {
    if (!carouselAttach || orderedSelected.length === 0) return;
    carouselAttach.onAttach(orderedSelected);
    setSelectedIds([]);
    setUploadedItems([]);
    setSelectionMessage(null);
    onOpenChange(false);
  }, [carouselAttach, orderedSelected, onOpenChange]);

  // Preview "Attach this file" (P7): plain single mode attaches the
  // previewed file and closes, exactly as before. Block-attach mode
  // (spec 323) attaches through the same ordered path as the footer
  // confirm: the previewed file appends after any ticked selection
  // (or keeps its ticked position when already selected), and a
  // file the carousel rules refuse — photo/video mix, 10-photo cap
  // — is refused loudly (toast + the picker's selection message),
  // never silently dropped or silently included.
  const handleAttachFromPreview = React.useCallback(() => {
    if (!previewItem) return;
    if (!carouselAttach) {
      onSingleAttach(toComposerMedia(previewItem));
      setPreviewItem(null);
      handlePickerOpenChange(false);
      return;
    }
    if (selectedIds.includes(previewItem.id)) {
      carouselAttach.onAttach(orderedSelected);
    } else {
      const refusal = selectionRefusal(previewItem.mediaType);
      if (refusal) {
        setSelectionMessage(refusal);
        toast.error(refusal);
        setPreviewItem(null);
        return;
      }
      carouselAttach.onAttach([
        ...orderedSelected,
        toComposerMedia(previewItem),
      ]);
    }
    setSelectedIds([]);
    setUploadedItems([]);
    setSelectionMessage(null);
    setPreviewItem(null);
    handlePickerOpenChange(false);
  }, [
    previewItem,
    carouselAttach,
    selectedIds,
    orderedSelected,
    selectionRefusal,
    onSingleAttach,
    handlePickerOpenChange,
  ]);

  const handleBulkCarouselConfirm = React.useCallback(() => {
    if (!bulkCarousel || orderedSelected.length < CAROUSEL_MIN_PHOTOS) return;
    bulkCarousel.onCarouselAttach(orderedSelected);
    setSelectedIds([]);
    setUploadedItems([]);
    setSelectionMessage(null);
    setBulkMode('each');
    onOpenChange(false);
  }, [bulkCarousel, orderedSelected, onOpenChange]);

  const handleMultiAdd = React.useCallback(() => {
    if (allSelected.length === 0) return;
    onMultiAttach(allSelected);
    // Consumed: added files must not linger selected, or reopening
    // the picker would re-add them as duplicate blocks.
    setSelectedIds([]);
    setUploadedItems([]);
    onOpenChange(false);
  }, [allSelected, onMultiAttach, onOpenChange]);

  // P5: the device tab's one clear next step — add exactly the
  // files this batch uploaded, without hunting through the footer.
  // Library files the user also selected stay selected (only the
  // uploaded ones are consumed), so nothing chosen is silently lost.
  const handleAddUploaded = React.useCallback(() => {
    if (uploadedItems.length === 0) return;
    onMultiAttach(uploadedItems);
    const uploadedIds = new Set(uploadedItems.map((u) => u.id));
    setSelectedIds((prev) => prev.filter((id) => !uploadedIds.has(id)));
    setUploadedItems([]);
    onOpenChange(false);
  }, [uploadedItems, onMultiAttach, onOpenChange]);

  // Single-confirm counterpart of handleAddUploaded: the pending
  // file fills the target block via onSingleAttach — NOT
  // onMultiAttach, which would create new blocks and leave the
  // target block empty. Consumed the same way: cleared, then close,
  // so reopening the picker can never re-add it.
  const handleAddSingleUploaded = React.useCallback(() => {
    const first = uploadedItems[0];
    if (!first) return;
    onSingleAttach(first);
    setSelectedIds([]);
    setUploadedItems([]);
    onOpenChange(false);
  }, [uploadedItems, onSingleAttach, onOpenChange]);

  const emptyState = getEmptyStateInfo(null, debouncedSearch);
  const totalMediaCount = scopeTotal ?? mediaItems.length;

  return (
    <Dialog open={open} onOpenChange={handlePickerOpenChange}>
      <DialogContent
        data-testid="media-library-picker"
        className="overflow-x-hidden sm:max-w-3xl lg:max-w-4xl"
      >
        <DialogHeader>
          <DialogTitle>Choose media</DialogTitle>
          <DialogDescription>
            {isAttach
              ? existingPhotoCount > 0
                ? 'Tick photos to add to this post — they publish after the photos already attached, in the order you pick them.'
                : `Tick 1 video, or 1 to ${CAROUSEL_MAX_PHOTOS} photos for one post — photos publish in the order you pick them.`
              : isBulkCarouselMode
                ? 'Tick the photos for one carousel post — they publish in the order you pick them.'
                : mode === 'single'
                  ? 'Pick one file from your Media Library, or upload one from your device.'
                  : 'Tick as many images, reels and videos as you want — each one becomes its own post.'}
          </DialogDescription>
        </DialogHeader>

        <Tabs
          value={tab}
          onValueChange={(value) => setTab(value as 'library' | 'device')}
          className="min-w-0"
        >
          {/* Style A tabs: plain text links, not pills or a
              segmented control — the active one is gold with a
              gold underline, the inactive one muted. */}
          <div
            data-testid="media-library-picker-tabs"
            className="flex items-center gap-5 border-b border-line"
          >
            <button
              type="button"
              onClick={() => setTab('library')}
              className={cn(
                '-mb-px border-b-2 pb-2 text-body',
                tab === 'library'
                  ? 'border-link font-semibold text-link'
                  : 'border-transparent text-ink-sub'
              )}
            >
              Media Library
            </button>
            <button
              type="button"
              onClick={() => setTab('device')}
              className={cn(
                '-mb-px border-b-2 pb-2 text-body',
                tab === 'device'
                  ? 'border-link font-semibold text-link'
                  : 'border-transparent text-ink-sub'
              )}
            >
              Upload from device
            </button>
          </div>

          {bulkCarousel !== undefined && mode === 'multi' && (
            <div
              data-testid="media-picker-bulk-mode"
              role="radiogroup"
              aria-label="How selected files become posts"
              className="mt-4 flex flex-wrap gap-x-7 gap-y-3 rounded-md border border-line bg-panel px-4 py-3"
            >
              <label className="flex cursor-pointer items-start gap-2.5">
                <input
                  type="radio"
                  name="bulk-mode"
                  value="each"
                  checked={bulkMode === 'each'}
                  onChange={() => handleBulkModeChange('each')}
                  className="mt-1 size-4 shrink-0 accent-primary"
                />
                <span>
                  <span className="block text-body font-semibold text-ink">
                    Each file becomes its own post
                  </span>
                  <span className="block text-metadata text-ink-sub">
                    Today’s Bulk Post behaviour.
                  </span>
                </span>
              </label>
              <label className="flex cursor-pointer items-start gap-2.5">
                <input
                  type="radio"
                  name="bulk-mode"
                  value="carousel"
                  checked={bulkMode === 'carousel'}
                  onChange={() => handleBulkModeChange('carousel')}
                  className="mt-1 size-4 shrink-0 accent-primary"
                />
                <span>
                  <span className="block text-body font-semibold text-ink">
                    Selected photos become one carousel post
                  </span>
                  <span className="block text-metadata text-ink-sub">
                    {CAROUSEL_MIN_PHOTOS} to {CAROUSEL_MAX_PHOTOS} photos, in
                    the order picked.
                  </span>
                </span>
              </label>
            </div>
          )}

          {selectionMessage && (
            <p
              data-testid="media-picker-selection-message"
              role="status"
              className="mt-3 text-body text-signal-critical"
            >
              {selectionMessage}
            </p>
          )}

          <TabsContent value="library" className="min-w-0">
            {/* Style A top section: one search field, a Filters
                button, and the grid/table switch on one row. The
                Type / Ratio / Captions / Sort controls live behind
                the Filters button (same menu pieces as the library
                toolbar, same testids) instead of sitting out as
                always-visible dropdowns. Search and filters combine
                here — unlike the library page, typing a query never
                resets the local filters. */}
            <div className="flex min-w-0 items-center gap-2">
              <SearchIcon className="size-4 shrink-0 text-ink-dim" aria-hidden />
              <Input
                type="search"
                data-testid="media-search-input"
                value={searchInput}
                // Search NEVER resets filters: silently wiping a
                // user's Type/Ratio/Captions choices on first keystroke
                // was a data-loss trap. Search and filters combine.
                onChange={(e) => {
                  setSearchInput(e.target.value);
                }}
                placeholder="Search files and captions…"
                aria-label="Search files and captions"
                className="h-11 min-w-0 flex-1 md:h-10"
              />
              <Button
                type="button"
                variant="outline"
                data-testid="media-picker-filters-btn"
                aria-expanded={filtersOpen}
                onClick={() => setFiltersOpen((prev) => !prev)}
                className="h-11 shrink-0 md:h-10"
              >
                Filters
                {activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}
              </Button>
              <Tabs
                value={viewMode}
                onValueChange={(value) =>
                  handleChangeViewMode(value as MediaViewMode)
                }
                className="shrink-0 gap-0"
              >
                <TabsList aria-label="View mode" className="h-11 md:h-10">
                  <TabsTrigger
                    value="grid"
                    data-testid="view-mode-grid-btn"
                    aria-label="Grid view"
                    className="h-9 min-w-11 md:h-8"
                  >
                    <LayoutGridIcon aria-hidden />
                  </TabsTrigger>
                  <TabsTrigger
                    value="table"
                    data-testid="view-mode-table-btn"
                    aria-label="Table view"
                    className="h-9 min-w-11 md:h-8"
                  >
                    <ListIcon aria-hidden />
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            </div>

            {debouncedSearch && activeFilterCount > 0 && (
              <p className="mt-2 text-metadata text-ink-sub">
                Search and filters are both applied — your filters were
                kept.
              </p>
            )}

            {filtersOpen && (
              <div
                data-testid="media-picker-filters-panel"
                className="mt-3 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-line p-2"
              >
                <ToolbarMenu
                  testId="media-type-select"
                  layer="overlayTop"
                  label="Type:"
                  displayValue={MEDIA_TYPE_LABELS[mediaTypeFilter]}
                  isActive={mediaTypeFilter !== 'all'}
                  options={TYPE_DROPDOWN_OPTIONS}
                  selectedKey={mediaTypeFilter}
                  optionTestIdPrefix="type"
                  onSelect={setMediaTypeFilter}
                />
                <ToolbarMenu
                  testId="media-aspect-ratio-select"
                  layer="overlayTop"
                  label="Ratio:"
                  displayValue={ASPECT_RATIO_SHORT_VALUES[aspectRatioFilter]}
                  isActive={aspectRatioFilter !== 'all'}
                  options={RATIO_DROPDOWN_OPTIONS}
                  selectedKey={aspectRatioFilter}
                  optionTestIdPrefix="aspect-ratio"
                  onSelect={setAspectRatioFilter}
                />
                <ToolbarMenu
                  testId="media-caption-status-select"
                  layer="overlayTop"
                  label="Captions:"
                  displayValue={CAPTION_STATUS_SHORT_VALUES[captionStatusFilter]}
                  isActive={captionStatusFilter !== 'all'}
                  options={CAPTION_DROPDOWN_OPTIONS}
                  selectedKey={captionStatusFilter}
                  optionTestIdPrefix="caption-status"
                  onSelect={setCaptionStatusFilter}
                />
                <ToolbarMenu
                  testId="media-sort-select"
                  layer="overlayTop"
                  label="Sort:"
                  displayValue={SORT_OPTION_SHORT_VALUES[sortOption]}
                  options={SORT_DROPDOWN_OPTIONS}
                  selectedKey={sortOption}
                  optionTestIdPrefix="sort"
                  onSelect={setSortOption}
                />
                {activeFilterCount > 0 && (
                  <Button
                    type="button"
                    variant="ghost"
                    data-testid="clear-filters-btn"
                    onClick={handleClearFilters}
                    className="h-11 px-2 text-metadata text-ink-dim hover:text-ink md:h-10"
                  >
                    <span>
                      {activeFilterCount}{' '}
                      {activeFilterCount === 1 ? 'filter' : 'filters'} · Clear
                    </span>
                  </Button>
                )}
              </div>
            )}

            {/* Slim navigation row, as in the library: breadcrumb
                trail, the scope tag (plain truncating text, not the
                toolbar's non-wrapping chip, so a long folder name
                can never push the card wide), and Select all on the
                right (multi mode only). Crumbs are clickable only
                — the library's drag-drop reparenting has no place
                in a picker. */}
            <div
              data-testid="context-row"
              className="flex flex-wrap items-center justify-between gap-4 py-4"
            >
              <nav
                aria-label="Folder path"
                data-testid="folder-breadcrumbs"
                className="flex flex-wrap items-center gap-1.5 text-body text-ink-sub"
              >
                <button
                  type="button"
                  data-testid="breadcrumb-root"
                  onClick={navigateRoot}
                  className={cn(
                    'cursor-pointer border-0 bg-transparent p-0 outline-none focus-visible:outline-2 focus-visible:outline-link',
                    currentFolderId === null
                      ? 'font-semibold text-ink'
                      : 'text-ink-sub'
                  )}
                >
                  Library
                </button>
                {breadcrumbs.map((crumb, idx) => {
                  const isLast = idx === breadcrumbs.length - 1;
                  return (
                    <React.Fragment key={crumb.id}>
                      <span className="text-ink-dim">/</span>
                      <button
                        type="button"
                        data-testid={`breadcrumb-folder-${crumb.id}`}
                        onClick={() => navigateFolder(crumb.id)}
                        className={cn(
                          'cursor-pointer border-0 bg-transparent p-0 outline-none focus-visible:outline-2 focus-visible:outline-link',
                          isLast ? 'font-semibold text-ink' : 'text-ink-sub'
                        )}
                      >
                        {crumb.name}
                      </button>
                    </React.Fragment>
                  );
                })}
              </nav>

              <span
                data-testid="media-scope-tag"
                className="min-w-0 truncate text-metadata text-ink-dim"
              >
                {getScopeTagLabel(
                  debouncedSearch,
                  null,
                  currentFolderId,
                  folders
                )}
              </span>

              {mode === 'multi' &&
                !isBulkCarouselMode &&
                displayedMediaItems.length > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  data-testid="select-all-btn"
                  onClick={handleSelectAll}
                  className="h-11 px-2 text-metadata text-ink-sub hover:text-ink md:h-10"
                >
                  {allDisplayedSelected ? 'Deselect all' : 'Select all'}
                </Button>
              )}
            </div>

            {/* Subfolder rows, as in the library — rows, never
                cards — but without the library's rename / move /
                delete buttons: the picker is browse + select only,
                and those actions live on the library page. Hidden
                while searching, exactly as in the library. */}
            {currentSubfolders.length > 0 && !debouncedSearch && (
              <section
                aria-label="Subfolders"
                data-testid="subfolders-grid"
                className="mb-6 flex flex-col gap-0.5"
              >
                <span className="mb-1.5 text-xs font-semibold tracking-wide text-ink-dim uppercase">
                  Folders ({currentSubfolders.length})
                </span>
                <div className="flex flex-col border-t border-line">
                  {currentSubfolders.map((folder) => {
                    const childSubfolders = folders.filter(
                      (f) => f.parentId === folder.id
                    );
                    const subCount = childSubfolders.length;
                    const fileCount = folder.itemCount;
                    return (
                      <div
                        key={folder.id}
                        data-testid={`folder-row-${folder.id}`}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            navigateFolder(folder.id);
                          }
                        }}
                        onClick={() => navigateFolder(folder.id)}
                        className="flex cursor-pointer items-center justify-between gap-2 border-b border-line px-1 py-2 transition-colors outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-link"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <FolderIcon
                            className="size-5 shrink-0 text-brand-bronze dark:text-primary"
                            aria-hidden
                          />
                          <span
                            data-testid={`folder-name-${folder.id}`}
                            className="truncate text-body font-medium text-ink"
                          >
                            {folder.name}
                          </span>
                          <span className="shrink-0 text-xs whitespace-nowrap text-ink-dim">
                            {subCount} subfolder{subCount === 1 ? '' : 's'} ·{' '}
                            {fileCount} file{fileCount === 1 ? '' : 's'}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* The browse canvas: the library's own tiles / rows,
                its loaded/total line, its loading skeleton, and its
                typed empty states — same rendering, same rules.
                Move / Delete actions are omitted (their menu items
                and row buttons render only when handlers are passed),
                so no dead actions appear in the picker. */}
            {isError ? (
              <Alert
                variant="destructive"
                data-testid="media-error-state"
                className="mt-2"
              >
                <CircleAlertIcon className="size-5 shrink-0" aria-hidden />
                <div className="flex flex-col items-start gap-2">
                  <AlertTitle>Couldn&apos;t load your library</AlertTitle>
                  <AlertDescription>
                    Your files are safe — this was a loading problem. Try again.
                  </AlertDescription>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="media-error-retry-btn"
                    onClick={handleRetryLoad}
                    className="h-11 lg:h-8"
                  >
                    Retry
                  </Button>
                </div>
              </Alert>
            ) : displayedMediaItems.length > 0 ? (
              <>
                {viewMode === 'grid' ? (
                  <div
                    data-testid="media-assets-grid"
                    className="mt-1 grid min-w-0 grid-cols-2 gap-4 md:grid-cols-3 md:gap-5 xl:grid-cols-4 2xl:grid-cols-5"
                  >
                    {displayedMediaItems.map((item) => {
                      const selectionIndex = selectedIds.indexOf(item.id);
                      const isSelected = selectionIndex !== -1;
                      // Spec 323: in the ordered modes the badge is
                      // the publish position (attach counts the
                      // photos already on the post), and a file the
                      // rules refuse is dimmed before it is ticked.
                      const orderNumber =
                        orderedMode && isSelected
                          ? (isAttach
                              ? existingPhotoCount
                              : 0) +
                            selectionIndex +
                            1
                          : null;
                      const dimmed =
                        orderedMode &&
                        !isSelected &&
                        selectionRefusal(item.mediaType) !== null;
                      return (
                        /* min-w-0 wrapper: a grid item's automatic minimum
                           is its content minimum, and a long nowrap
                           filename would otherwise force its track wider
                           than the card — the wrapper lets the tile shrink
                           so its truncate works instead of overflowing. */
                        <div
                          key={item.id}
                          className={cn('relative min-w-0', dimmed && 'opacity-40')}
                        >
                          <MediaAssetCard
                            item={item}
                            selected={isSelected}
                            folderPathLabel={
                              debouncedSearch
                                ? `in ${formatFolderAncestryPath(item.folderId, folders)}`
                                : null
                            }
                            onNavigateFolder={navigateFolder}
                            onToggleSelect={handleToggleSelect}
                            onPreview={handlePreview}
                            onTileClick={
                              effectiveMulti
                                ? (item) => handleToggleSelect(item.id)
                                : undefined
                            }
                            onUpdateCaption={handleUpdateCaption}
                          />
                          {orderNumber !== null && (
                            <span
                              data-testid="media-picker-order-badge"
                              aria-label={`Photo ${orderNumber} in this post`}
                              className="pointer-events-none absolute top-12 left-2 z-10 flex h-6 min-w-6 items-center justify-center rounded-full bg-primary px-1.5 text-metadata font-bold text-on-primary tabular-nums"
                            >
                              {orderNumber}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div data-testid="media-table-view" className="mt-1 w-full min-w-0">
                    {/* Picker-compact table: fixed layout + the compact
                        row variant, so columns are constrained and
                        truncate instead of pushing the table past the
                        card. The shared Table's overflow-x-auto
                        container stays, but with fixed widths nothing
                        exceeds it, so there is nothing to scroll.
                        Details/Date are omitted; Caption/Size hide
                        below sm. Widths are border-box (preflight),
                        so they include the px-3 cell padding. */}
                    <Table data-testid="media-table" className="table-fixed">
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-16">
                            <span className="sr-only">Select</span>
                          </TableHead>
                          <TableHead className="w-12 px-0">
                            <span className="sr-only">Thumbnail</span>
                          </TableHead>
                          <TableHead>File</TableHead>
                          <TableHead className="hidden sm:table-cell">
                            Caption
                          </TableHead>
                          <TableHead className="hidden w-21 text-right sm:table-cell">
                            Size
                          </TableHead>
                          <TableHead className="w-30 text-right">
                            Actions
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {displayedMediaItems.map((item) => (
                          <MediaTableRow
                            key={item.id}
                            item={item}
                            compact
                            disableCaptionEditing
                            selected={selectedIds.includes(item.id)}
                            folderPathLabel={
                              debouncedSearch
                                ? `in ${formatFolderAncestryPath(item.folderId, folders)}`
                                : null
                            }
                            onNavigateFolder={navigateFolder}
                            onToggleSelect={handleToggleSelect}
                            onPreview={handlePreview}
                            onTileClick={
                              effectiveMulti
                                ? (item) => handleToggleSelect(item.id)
                                : undefined
                            }
                            onNameClick={
                              effectiveMulti
                                ? (item) => handleToggleSelect(item.id)
                                : handlePreview
                            }
                            onUpdateCaption={handleUpdateCaption}
                          />
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
                <p
                  data-testid="media-loaded-count"
                  className="pt-4 text-xs text-ink-dim tabular-nums"
                >
                  Showing {displayedMediaItems.length} of {totalMediaCount}{' '}
                  {totalMediaCount === 1 ? 'file' : 'files'}
                </p>
                {/* Load more pages within the current scope
                    (spec 335): shown iff this view has more than
                    is loaded — an empty directory shows none. */}
                {scopeTotal !== undefined &&
                  displayedMediaItems.length < scopeTotal && (
                    <div className="flex flex-wrap items-center gap-2 pt-2">
                      <p className="text-xs text-ink-dim">
                        Showing {displayedMediaItems.length} of {scopeTotal}{' '}
                        files in this view.
                      </p>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-testid="media-picker-load-more-btn"
                        disabled={itemsQuery.isFetchingNextPage}
                        onClick={handleLoadMore}
                      >
                        {itemsQuery.isFetchingNextPage
                          ? 'Loading…'
                          : 'Load more'}
                      </Button>
                    </div>
                  )}
              </>
            ) : isLoading ? (
              <div
                data-testid="media-loading-state"
                aria-busy="true"
                aria-label="Loading media"
                className="mt-1 grid grid-cols-2 gap-4 md:grid-cols-3 md:gap-5 xl:grid-cols-4 2xl:grid-cols-5"
              >
                {Array.from({ length: 8 }, (_, i) => (
                  <div key={i} className="flex flex-col gap-1">
                    <Skeleton className="aspect-video w-full" />
                    <Skeleton className="h-4 w-3/4" />
                    <Skeleton className="h-3 w-1/2" />
                  </div>
                ))}
              </div>
            ) : debouncedSearch ? (
              <EmptyState
                type="no-results"
                data-testid="media-empty-state"
                icon={<ImageIcon className="size-10 text-ink-dim" aria-hidden />}
                title={emptyState.title}
                description={`No files match “${debouncedSearch}”. Search looks across your whole library, in every folder.`}
                action={
                  <Button
                    type="button"
                    data-testid="media-empty-clear-search-btn"
                    onClick={handleClearSearch}
                    className="h-11 md:h-10"
                  >
                    Clear search
                  </Button>
                }
              />
            ) : activeFilterCount > 0 ? (
              <EmptyState
                type="no-results"
                data-testid="media-empty-state"
                icon={<ImageIcon className="size-10 text-ink-dim" aria-hidden />}
                title="No files match these filters"
                description="Try widening the filters, or clear them to see everything in this view."
                activeFilters={activeFilterLabels}
                action={
                  <Button
                    type="button"
                    data-testid="media-empty-clear-filters-btn"
                    onClick={handleClearFilters}
                    className="h-11 md:h-10"
                  >
                    Clear filters
                  </Button>
                }
              />
            ) : totalMediaCount === 0 && folders.length === 0 ? (
              <EmptyState
                type="first-use"
                data-testid="media-empty-state"
                icon={<ImageIcon className="size-10 text-ink-dim" aria-hidden />}
                title="Your media library is empty"
                description="Upload photos and videos here once, then schedule them to every platform from one place."
                action={
                  <Button
                    type="button"
                    data-testid="media-empty-upload-btn"
                    aria-label="Upload your first files"
                    onClick={() => setTab('device')}
                    className="h-11 md:h-10"
                  >
                    Upload Files
                  </Button>
                }
              />
            ) : (
              <EmptyState
                type="first-use"
                data-testid="media-empty-state"
                icon={<ImageIcon className="size-10 text-ink-dim" aria-hidden />}
                title={currentFolderName ? `No media in ${currentFolderName}` : emptyState.title}
                description={emptyState.subtext}
                action={
                  <Button
                    type="button"
                    data-testid="media-empty-upload-btn"
                    aria-label="Upload files to this folder"
                    onClick={() => setTab('device')}
                    className="h-11 md:h-10"
                  >
                    Upload Files
                  </Button>
                }
              />
            )}
          </TabsContent>

          {/* Device tab: 'staged' renders the composer's own staged
              uploader (post-owned bytes, never the library); the
              'library' path keeps the historical drop zone + file
              input into the import modal. The outer drop handlers
              are library-only — in staged mode the uploader owns
              its own drag state, and an outer handler would
              double-handle the same files. */}
          <TabsContent
            value="device"
            className={cn(
              deviceUploads === 'library' &&
                isDraggingOverDevice &&
                'rounded-md ring-2 ring-link/60 ring-inset'
            )}
            onDragOver={
              deviceUploads === 'library'
                ? (e) => {
                    e.preventDefault();
                    setIsDraggingOverDevice(true);
                  }
                : undefined
            }
            onDragLeave={
              deviceUploads === 'library'
                ? () => setIsDraggingOverDevice(false)
                : undefined
            }
            onDrop={
              deviceUploads === 'library'
                ? (e) => {
                    e.preventDefault();
                    setIsDraggingOverDevice(false);
                    void handleDeviceFiles(e.dataTransfer.files);
                  }
                : undefined
            }
          >
            {deviceUploads === 'staged' ? (
              <ComposerStagedUpload
                subdomain={subdomain}
                mode={effectiveMulti ? 'multi' : 'single'}
                onSuccess={handleStagedSuccess}
                onActiveChange={handleActiveUploadsChange}
              />
            ) : (
              <>
                <p className="mb-3 text-body text-ink-sub">
                  Uploads go to the “{folderName}” folder. The folder is created
                  automatically if it doesn’t exist yet. You can also drop files
                  anywhere on this tab.
                </p>
                <input
                  ref={deviceInputRef}
                  type="file"
                  data-testid="media-library-device-input"
                  className="hidden"
                  accept="image/jpeg,image/png,image/webp,video/mp4,video/quicktime,video/webm"
                  multiple={effectiveMulti}
                  onChange={(event) => {
                    void handleDeviceFiles(event.target.files);
                    event.target.value = '';
                  }}
                />
                <Button
                  type="button"
                  variant="secondary"
                  data-testid="media-library-device-choose-btn"
                  disabled={resolvingFolder}
                  onClick={() => deviceInputRef.current?.click()}
                >
                  {resolvingFolder
                    ? 'Opening your page’s folder…'
                    : 'Choose files from your device'}
                </Button>
                {isDraggingOverDevice && (
                  <p className="mt-3 text-center text-body font-medium text-link">
                    Drop files to upload them
                  </p>
                )}
                {deviceError && (
                  <p className="mt-3 text-body text-signal-critical">{deviceError}</p>
                )}
              </>
            )}
            {/* P5: the batch's live state on the device tab itself —
                visible while the import modal is minimised to its
                chip, instead of uploads running invisibly. */}
            {(uploadsActive || waitingUploadCount > 0) && (
              <p
                data-testid="media-picker-upload-status"
                className="mt-3 text-body text-ink-sub"
              >
                {uploadsActive ? (
                  <>
                    Uploading {importActiveCount} file{importActiveCount === 1 ? '' : 's'}…
                    {furthestAlongUpload && (
                      <span className="tabular-nums">
                        {' '}
                        {furthestAlongUpload.name} · {furthestAlongUpload.progressPercent}%
                      </span>
                    )}
                    {waitingUploadCount > 0 && (
                      <span>
                        {' '}
                        · {waitingUploadCount} waiting
                      </span>
                    )}
                    {uploadedItems.length > 0 && (
                      <span>
                        {' '}
                        · {uploadedItems.length} uploaded
                      </span>
                    )}
                  </>
                ) : (
                  <>
                    Waiting to upload {waitingUploadCount} file{waitingUploadCount === 1 ? '' : 's'}…
                    {uploadedItems.length > 0 && (
                      <span>
                        {' '}
                        · {uploadedItems.length} uploaded
                      </span>
                    )}
                  </>
                )}
              </p>
            )}
            {uploadedItems.length > 0 && (
              <div className="mt-3 flex flex-col gap-2">
                {uploadedItems.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center gap-3 rounded-sm border border-line px-3 py-2"
                  >
                    {orderedMode && selectedIds.includes(item.id) && (
                      <span
                        data-testid="media-picker-order-badge"
                        className="flex h-6 min-w-6 shrink-0 items-center justify-center rounded-full bg-primary px-1.5 text-metadata font-bold text-on-primary tabular-nums"
                      >
                        {(isAttach
                          ? existingPhotoCount
                          : 0) +
                          selectedIds.indexOf(item.id) +
                          1}
                      </span>
                    )}
                    <span className="min-w-0 flex-1 truncate text-body text-ink">
                      {item.name}
                    </span>
                    <span className="shrink-0 text-metadata text-brand-emerald">
                      Uploaded
                    </span>
                  </div>
                ))}
                {(mode === 'multi' || isAttach) && (
                  <p className="text-metadata text-ink-sub">
                    {isAttach
                      ? 'These joined your selection — Attach includes them.'
                      : isBulkCarouselMode
                        ? 'These joined your selection — Add carousel post includes them.'
                        : 'These joined your selection — Add selected includes them.'}
                  </p>
                )}
              </div>
            )}
            {/* P5: one prominent next step after a batch finishes —
                no auto-append on Done, and Close no longer discards
                the finished batch's setup unnoticed. */}
            {/* In the || right side, mode is already narrowed to
                'single', so the prop alone gates the single case. */}
            {((mode === 'multi' && !isBulkCarouselMode) ||
              (confirmSingleStagedUpload && !isAttach)) &&
              uploadedItems.length > 0 &&
              !uploadsActive && (
                <Button
                  type="button"
                  data-testid="media-library-picker-add-uploaded-btn"
                  onClick={
                    mode === 'multi' ? handleAddUploaded : handleAddSingleUploaded
                  }
                  className="mt-3 h-11"
                >
                  {mode === 'multi'
                    ? `Add ${uploadedItems.length} uploaded file${uploadedItems.length === 1 ? '' : 's'} as posts`
                    : 'Add uploaded file'}
                </Button>
              )}
          </TabsContent>
        </Tabs>

        {isAttach ? (
          <div className="sticky bottom-0 flex min-w-0 flex-wrap items-center justify-between gap-2 bg-panel pt-3">
            <span
              data-testid="media-picker-selection-count"
              className="text-body font-medium text-ink-sub"
            >
              {orderedSelected.length === 0
                ? 'Nothing selected yet'
                : hasSelectedVideo
                  ? '1 video selected'
                  : `${orderedSelected.length} photo${orderedSelected.length === 1 ? '' : 's'} selected`}
            </span>
            <span className="flex gap-2">
              <Button
                type="button"
                variant="secondary"
                disabled={uploadsActive}
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                data-testid="media-library-picker-attach-btn"
                disabled={orderedSelected.length === 0 || uploadsActive}
                onClick={handleAttachConfirm}
              >
                {hasSelectedVideo
                  ? 'Attach video'
                  : orderedSelected.length > 1 ||
                      existingPhotoCount > 0
                    ? 'Attach photos'
                    : 'Attach photo'}
              </Button>
            </span>
          </div>
        ) : mode === 'multi' && isBulkCarouselMode ? (
          <div className="sticky bottom-0 flex min-w-0 flex-wrap items-center justify-between gap-2 bg-panel pt-3">
            <span
              data-testid="media-picker-selection-count"
              className="text-body font-medium text-ink-sub"
            >
              <span className="font-semibold text-ink">
                {orderedSelected.length} photo
                {orderedSelected.length === 1 ? '' : 's'}
              </span>{' '}
              selected for one carousel
            </span>
            <span className="flex gap-2">
              <Button
                type="button"
                variant="secondary"
                disabled={uploadsActive}
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                data-testid="media-library-picker-add-carousel-btn"
                disabled={
                  orderedSelected.length < CAROUSEL_MIN_PHOTOS || uploadsActive
                }
                onClick={handleBulkCarouselConfirm}
              >
                Add carousel post
              </Button>
            </span>
          </div>
        ) : mode === 'multi' ? (
          <div className="sticky bottom-0 flex min-w-0 justify-end gap-2 bg-panel pt-3">
            <Button
              type="button"
              variant="secondary"
              disabled={uploadsActive}
              onClick={() => onOpenChange(false)}
            >
              Close
            </Button>
            <Button
              type="button"
              data-testid="media-library-picker-add-btn"
              disabled={allSelected.length === 0 || uploadsActive}
              onClick={handleMultiAdd}
            >
              {allSelected.length === 0
                ? 'Add selected'
                : `Add selected (${allSelected.length})`}
            </Button>
          </div>
        ) : null}

        {/* The library's own import modal, nested inside the picker
            (library device-upload mode only — never mounted in
            staged mode): staging, duplicate flags, the
            3-concurrency engine and progress — with the
            destination locked to the page folder, so device
            uploads can never land elsewhere. Single mode also
            disables "+ Add more" (P1). */}
        {deviceUploads === 'library' && (
          <MediaImportModal
            subdomain={subdomain}
            isOpen={importOpen}
            initialFiles={stagedFiles}
            currentFolderId={pageFolderId}
            folders={folders}
            onClose={handleImportClose}
            onUploadSuccess={handleImportSuccess}
            onActiveUploadsChange={handleActiveUploadsChange}
            lockDestination
            singleMode={mode === 'single' && !isAttach}
          />
        )}

        {/* The library's own preview: in multi mode it is view-only
            (tile clicks preview instead of selecting, exactly as in
            the library); in single mode — including block-attach
            mode, which is single mode with the carousel opt-in —
            it carries the "Attach this file" action (P7). */}
        {previewItem && (
          <MediaPreviewModal
            item={previewItem}
            open={previewItem !== null}
            readOnlyMetadata
            onOpenChange={(next) => {
              if (!next) setPreviewItem(null);
            }}
            primaryAction={
              mode === 'single'
                ? {
                    label: 'Attach this file',
                    onClick: handleAttachFromPreview,
                    testid: 'media-preview-attach-btn',
                  }
                : undefined
            }
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
