import {
  CAROUSEL_MAX_PHOTOS,
  CAROUSEL_MIN_PHOTOS,
  composerTextLimitForType,
  deriveComposerPostType,
  toComposerEnqueueItem,
  type CarouselMediaEntry,
  type ComposerDerivedType,
  type ComposerEnqueueItem,
  type ComposerMedia,
} from '@fbuploadpro/contracts';

/**
 * The fields the composer needs from a library item. Both the API
 * list item (`MediaItem`) and the contracts list item
 * (`MediaItemResponse`, what the library queries return) satisfy it —
 * the picker's browser works off the library queries, the import
 * modal's success payload is a `MediaItemResponse`, and the old
 * picker confirm path produced a `MediaItem`.
 */
export interface ComposerMediaInput {
  id: string;
  name: string;
  mediaType: 'image' | 'video';
  aspectRatio: string | null;
  thumbnailUrl: string | null;
  url: string;
  // `| undefined` is required here: the repo compiles with
  // `exactOptionalPropertyTypes`, under which an optional prop
  // typed `number | null` rejects an explicit `undefined` — and the
  // library's `MediaItemResponse` carries width/height/captionText
  // as `… | undefined` when absent.
  width?: number | null | undefined;
  height?: number | null | undefined;
  captionText?: string | null | undefined;
  /** Stored/probed video duration. Carried so the composer can
   * derive an overlong vertical video as a feed video, not a reel. */
  durationSeconds?: number | null | undefined;
}

/**
 * Postable library item (spec 337): image/video only. Text files
 * are Media Library only and must never reach the composer; the
 * picker excludes them server-side and this guard is the
 * type-level backstop at every conversion site.
 */
export type PostableMediaItem<T extends { mediaType: string }> = T & {
  mediaType: 'image' | 'video';
};

export function isPostableMediaItem<T extends { mediaType: string }>(
  item: T
): item is PostableMediaItem<T> {
  return item.mediaType === 'image' || item.mediaType === 'video';
}

/** Maps a library list item onto the composer's attached-media shape. */
export function toComposerMedia(item: ComposerMediaInput): ComposerMedia {
  return {
    id: item.id,
    name: item.name,
    mediaType: item.mediaType,
    aspectRatio: item.aspectRatio ?? 'unknown',
    thumbnailUrl: item.thumbnailUrl,
    url: item.url,
    width: item.width ?? null,
    height: item.height ?? null,
    captionText: item.captionText ?? null,
    durationSeconds: item.durationSeconds ?? null,
  };
}

/**
 * One post block in the In-App Schedule composer (spec 323).
 *
 * This draft model is WEB-LAYER only: the shared contracts composer
 * block (`ComposerDraftBlock`, one medium per block) is untouched,
 * because Publish Now builds on it in parallel. A Schedule block
 * holds an ORDERED media list instead:
 *
 *   - no media            → text post
 *   - one photo           → image post
 *   - 2–10 photos         → carousel post (shown order = publish order)
 *   - one video           → reel / video post, exactly as before
 *
 * A video is always the sole item and photos never mix with a
 * video — the picker enforces it at selection time and
 * `validateScheduleBlock` refuses it again before queueing, so an
 * invalid mix can never reach the enqueue API silently.
 */
export interface ScheduleComposerBlock {
  id: string;
  text: string;
  mediaItems: ComposerMedia[];
}

/** The five post types a Schedule block can derive to. */
export type ScheduleDerivedType = ComposerDerivedType | 'carousel';

/**
 * Derives a block's type from its content. Two or more photos are a
 * carousel; every single-media (and no-media) case delegates to the
 * contracts derivation unchanged, so reel/video/image/text behave
 * byte-identically to before carousels existed.
 */
export function deriveScheduleBlockType(
  block: Pick<ScheduleComposerBlock, 'text' | 'mediaItems'>
): ScheduleDerivedType {
  const photos = block.mediaItems.filter((item) => item.mediaType === 'image');
  if (photos.length >= CAROUSEL_MIN_PHOTOS) return 'carousel';
  const media = block.mediaItems[0];
  if (!media) return 'text';
  return deriveComposerPostType({
    text: block.text,
    mediaType: media.mediaType,
    aspectRatio: media.aspectRatio,
    width: media.width ?? null,
    height: media.height ?? null,
    durationSeconds: media.durationSeconds ?? null,
  });
}

/**
 * The caption limit for a block's CURRENT derived type. A carousel
 * is a feed post, so it takes the feed limit (the contracts 'image'
 * limit); other types delegate unchanged.
 */
export function scheduleBlockTextLimit(
  block: Pick<ScheduleComposerBlock, 'text' | 'mediaItems'>
): number {
  const derived = deriveScheduleBlockType(block);
  return composerTextLimitForType(derived === 'carousel' ? 'image' : derived);
}

/**
 * Shape guard run before queueing (and the composer's own invariant
 * stated in one place): returns a plain-language refusal, or null
 * when the block is queueable. The picker already prevents these
 * states; this is the loud backstop, never a silent fix-up.
 */
export function validateScheduleBlock(
  block: Pick<ScheduleComposerBlock, 'text' | 'mediaItems'>
): string | null {
  const videos = block.mediaItems.filter((item) => item.mediaType === 'video');
  const photos = block.mediaItems.filter((item) => item.mediaType === 'image');
  if (videos.length > 0 && block.mediaItems.length > 1) {
    return 'A video post cannot also contain photos. Remove the extra media and try again.';
  }
  if (photos.length > CAROUSEL_MAX_PHOTOS) {
    return `A carousel post can hold up to ${CAROUSEL_MAX_PHOTOS} photos — this post has ${photos.length}. Remove some photos and try again.`;
  }
  const limit = scheduleBlockTextLimit(block);
  if (block.text.length > limit) {
    return `Text exceeds the ${limit.toLocaleString('en-US')}-character limit`;
  }
  return null;
}

/** The destination-enqueue fields one ready Schedule block maps to. */
export type ScheduleEnqueueItem =
  | ComposerEnqueueItem
  | {
      kind: 'carousel';
      platformFormat: null;
      caption: string;
      carouselMedia: CarouselMediaEntry[];
    };

/**
 * Maps one draft block to its enqueue payload, or `null` when the
 * block is empty (no text, no media) and must not be queued.
 *
 * A carousel maps to `kind: 'carousel'` with the ordered
 * `carouselMedia` list — library and staged photos mixed freely,
 * order kept — and never carries `mediaItemIds`/`stagedMedia`
 * alongside (the enqueue contract refuses that combination). Every
 * other type delegates to the contracts mapping through a synthetic
 * single-media block, so existing payloads are unchanged.
 */
export function toScheduleEnqueueItem(
  block: ScheduleComposerBlock
): ScheduleEnqueueItem | null {
  if (deriveScheduleBlockType(block) !== 'carousel') {
    return toComposerEnqueueItem({
      id: block.id,
      text: block.text,
      media: block.mediaItems[0] ?? null,
    });
  }
  return {
    kind: 'carousel',
    platformFormat: null,
    caption: block.text.trim(),
    carouselMedia: block.mediaItems.map((item) =>
      item.source === 'staged' && item.storageKey
        ? {
            source: 'staged' as const,
            storageKey: item.storageKey,
            fileSize: item.fileSize ?? null,
            aspectRatio: item.aspectRatio,
          }
        : { source: 'library' as const, mediaItemId: item.id }
    ),
  };
}

/** The small muted type label shown on each post block. */
export function composerPostTypeLabel(
  derived: ScheduleDerivedType,
  hasCaption: boolean
): string {
  if (derived === 'text') return 'Text post';
  if (derived === 'carousel') return 'Carousel post';
  if (derived === 'image') {
    return hasCaption ? 'Image post with caption' : 'Image post, no caption';
  }
  if (derived === 'reel') return 'Reel';
  return 'Video post';
}

/**
 * First-comment limit, shared by the per-block and composer-wide
 * fields. Same as the direct Publish Now page's field (8,000), which
 * is Facebook's comment length. NOTE: the destination-queue enqueue
 * contract still caps firstComment at 2,000 — see the spec's known
 * limitation — so values above 2,000 are refused by the server at
 * enqueue time until that contract is widened.
 */
export const FIRST_COMMENT_MAX_LENGTH = 8000;

/** Derives a block's type label from its text + attached media. */
export function blockTypeLabel(
  text: string,
  mediaItems: ComposerMedia[]
): string {
  const derived = deriveScheduleBlockType({ text, mediaItems });
  return composerPostTypeLabel(derived, text.trim().length > 0);
}
