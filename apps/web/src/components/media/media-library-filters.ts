'use client';

import type { MediaItemResponse } from '@fbuploadpro/contracts';
import type {
  MediaTypeFilterKey,
  AspectRatioFilterKey,
  CaptionStatusFilterKey,
  SortOptionKey,
  MediaSmartViewKey,
} from './media-types';

export function matchesSearch(item: MediaItemResponse, query: string): boolean {
  if (!query) return true;
  const matchName = item.name.toLowerCase().includes(query);
  const matchCaption = (item.captionText || '').toLowerCase().includes(query);
  return matchName || matchCaption;
}

export function matchesSmartViewOrFolder(
  item: MediaItemResponse,
  currentFolderId: string | null,
  activeSmartView: MediaSmartViewKey | null | undefined
): boolean {
  if (activeSmartView === 'everything') return true;
  if (activeSmartView === 'needs_caption') {
    return !item.captionText || item.captionText.trim().length === 0;
  }
  return (item.folderId ?? null) === currentFolderId;
}

export function matchesMediaType(item: MediaItemResponse, filter: MediaTypeFilterKey): boolean {
  return filter === 'all' || item.mediaType === filter;
}

export function matchesAspectRatio(item: MediaItemResponse, filter: AspectRatioFilterKey): boolean {
  return filter === 'all' || item.aspectRatio === filter;
}

export function matchesCaptionStatus(item: MediaItemResponse, filter: CaptionStatusFilterKey): boolean {
  if (filter === 'all') return true;
  const hasCaption = Boolean(item.captionText && item.captionText.trim().length > 0);
  return filter === 'has_caption' ? hasCaption : !hasCaption;
}

export function matchesMediaFilters(
  item: MediaItemResponse,
  currentFolderId: string | null,
  activeSmartView: MediaSmartViewKey | null | undefined,
  mediaTypeFilter: MediaTypeFilterKey,
  aspectRatioFilter: AspectRatioFilterKey,
  captionStatusFilter: CaptionStatusFilterKey,
  trimmedSearch: string
): boolean {
  if (trimmedSearch.length > 0) {
    if (!matchesSearch(item, trimmedSearch)) return false;
  } else if (!matchesSmartViewOrFolder(item, currentFolderId, activeSmartView)) {
    return false;
  }

  return (
    matchesMediaType(item, mediaTypeFilter) &&
    matchesAspectRatio(item, aspectRatioFilter) &&
    matchesCaptionStatus(item, captionStatusFilter)
  );
}

export function sortMediaItems(a: MediaItemResponse, b: MediaItemResponse, sortOption: SortOptionKey): number {
  if (sortOption === 'created_at:desc') {
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  }
  if (sortOption === 'created_at:asc') {
    return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
  }
  if (sortOption === 'name:asc') {
    return a.name.localeCompare(b.name);
  }
  if (sortOption === 'file_size:desc') {
    return b.fileSize - a.fileSize;
  }
  return 0;
}

export function filterAndSortMediaItems(
  items: MediaItemResponse[],
  options: {
    currentFolderId: string | null;
    activeSmartView?: MediaSmartViewKey | null | undefined;
    mediaTypeFilter: MediaTypeFilterKey;
    aspectRatioFilter?: AspectRatioFilterKey | undefined;
    captionStatusFilter?: CaptionStatusFilterKey | undefined;
    searchQuery: string;
    sortOption: SortOptionKey;
  }
): MediaItemResponse[] {
  const {
    currentFolderId,
    activeSmartView,
    mediaTypeFilter,
    aspectRatioFilter = 'all',
    captionStatusFilter = 'all',
    searchQuery,
    sortOption,
  } = options;
  const trimmedSearch = searchQuery.trim().toLowerCase();

  return items
    .filter((item) =>
      matchesMediaFilters(
        item,
        currentFolderId,
        activeSmartView,
        mediaTypeFilter,
        aspectRatioFilter,
        captionStatusFilter,
        trimmedSearch
      )
    )
    .sort((a, b) => sortMediaItems(a, b, sortOption));
}

export function getScopeTagLabel(
  debouncedSearch: string,
  activeSmartView: MediaSmartViewKey | null,
  currentFolderId: string | null,
  currentFolderName: string | null
): string {
  if (debouncedSearch.length > 0) {
    return 'In: Library';
  }
  if (activeSmartView === 'everything') {
    return 'In: Everything';
  }
  if (activeSmartView === 'needs_caption') {
    return 'In: Needs caption';
  }
  if (!currentFolderId) {
    return 'In: Library';
  }
  return currentFolderName ? `In: ${currentFolderName}` : 'In: Library';
}

export function getEmptyStateInfo(
  activeSmartView: MediaSmartViewKey | null,
  debouncedSearch: string
): { title: string; subtext: string } {
  if (activeSmartView === 'needs_caption') {
    return {
      title: 'All files have captions',
      subtext: 'Upload new files or organize existing folders.',
    };
  }
  if (debouncedSearch) {
    return {
      title: 'No matching files found',
      subtext: 'Try a different search term or clear filters.',
    };
  }
  return {
    title: 'No media in this folder',
    subtext: 'Upload files or drag them anywhere into this folder to get started.',
  };
}

export const MEDIA_TYPE_LABELS: Record<MediaTypeFilterKey, string> = {
  all: 'All',
  video: 'Videos',
  image: 'Images',
  text: 'Text',
};

export const ASPECT_RATIO_SHORT_VALUES: Record<AspectRatioFilterKey, string> = {
  all: 'All',
  '9:16': '9:16',
  '16:9': '16:9',
  '1:1': '1:1',
  '4:5': '4:5',
};

export const CAPTION_STATUS_SHORT_VALUES: Record<CaptionStatusFilterKey, string> = {
  all: 'All',
  has_caption: 'Has caption',
  empty_caption: 'Missing caption',
};

export const SORT_OPTION_SHORT_VALUES: Record<SortOptionKey, string> = {
  'created_at:desc': 'Newest',
  'created_at:asc': 'Oldest',
  'name:asc': 'Name A–Z',
  'file_size:desc': 'Largest',
};

export type ActiveDropdownKey = 'type' | 'ratio' | 'caption' | 'sort' | null;

