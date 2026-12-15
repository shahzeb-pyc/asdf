'use client';

/**
 * One post block inside the Create Posts dialogue.
 *
 * A block is its own post: its own text field, its own attached
 * media, its own derived type label. The type is never picked — it
 * is derived from the block's content (see the contracts module).
 * The trailing "New post" block is the same component with
 * `isDraft`: it has no remove button, and typing or attaching in
 * it turns it into a real post (the dialogue appends a fresh empty
 * one below). There is deliberately no "+ Add another post" button:
 * adding posts never costs a click per post.
 *
 * Spec 323: a block with 2–10 photos is a carousel post and shows
 * the photo strip (order numbers, drag to reorder, per-photo
 * remove, "Photos · N / 10", Add photos). Shown order is publish
 * order. One photo or one video keeps the single-media rendering
 * exactly as before, plus an "Add photos" button on a single photo
 * so a second photo can turn it into a carousel. Removing photos
 * down to one flips the label back to image post; removing the
 * last one makes it a text post and the caption stays.
 *
 * Block layout, deliberately: a block is NOT a card. There is no
 * per-post card background, border, rounded box, or shadow around
 * the block — posts are separated by spacing, their header row,
 * and the hairline divider the dialogue list puts between them
 * (see create-posts-dialog.tsx), the way a Facebook composer reads
 * as one continuous flow rather than boxes inside a box. The post
 * text field itself, however, IS a standard input box (the shared
 * Textarea primitive's own styling, no overrides) — same look as
 * the first-comment fields — per the owner's 2026-11-02 decision:
 * a flat, borderless post field blended into the dialogue and was
 * indistinguishable from it.
 */

import * as React from 'react';
import Image from 'next/image';
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  GripVerticalIcon,
  ImageIcon,
  PlusIcon,
  UploadIcon,
  XIcon,
} from 'lucide-react';

import { Button } from '@/components/shared/ui/button';
import { Switch } from '@/components/shared/ui/switch';
import { Textarea } from '@/components/shared/ui/textarea';
import { CAROUSEL_MAX_PHOTOS, CAROUSEL_MIN_PHOTOS } from '@fbuploadpro/contracts';
import {
  blockTypeLabel,
  deriveScheduleBlockType,
  FIRST_COMMENT_MAX_LENGTH,
  scheduleBlockTextLimit,
  type ScheduleComposerBlock,
} from './create-posts-types';

const TYPE_NOUNS = {
  text: 'text post',
  image: 'image post',
  carousel: 'carousel post',
  reel: 'reel',
  video: 'video post',
} as const;

export interface PostBlockProps {
  block: ScheduleComposerBlock;
  /** "Post 1", "Post 2", … — or "New post" for the trailing draft. */
  label: string;
  isDraft: boolean;
  disabled?: boolean | undefined;
  onTextChange: (text: string) => void;
  /** Opens the media picker; `tab` picks its starting tab when the
   *  strip's "Upload from device" button is used. */
  onAttachRequest: (tab?: 'library' | 'device') => void;
  /** Removes the block's sole medium (single photo/video). */
  onRemoveMedia: () => void;
  /** Spec 323: removes one photo from a carousel strip. */
  onRemoveMediaItem: (index: number) => void;
  /** Spec 323: moves one carousel photo to a new position. */
  onReorderMedia: (fromIndex: number, toIndex: number) => void;
  onRemove: () => void;
  /** This block's own first comment (dialogue state, keyed by id —
   *  deliberately not part of ComposerDraftBlock). Empty means "fall
   *  back to the composer's composer-wide value at queue time". */
  firstComment: string;
  onFirstCommentChange: (value: string) => void;
  /** Spec 293: this block's AI content label (dialogue state, keyed
   *  by id — same pattern as the first comment). Shown only when the
   *  block has media attached; off by default. */
  aiGenerated: boolean;
  onAiGeneratedChange: (value: boolean) => void;
}

export function PostBlock({
  block,
  label,
  isDraft,
  disabled,
  onTextChange,
  onAttachRequest,
  onRemoveMedia,
  onRemoveMediaItem,
  onReorderMedia,
  onRemove,
  firstComment,
  onFirstCommentChange,
  aiGenerated,
  onAiGeneratedChange,
}: Readonly<PostBlockProps>) {
  // Collapsed until opened or filled: a full textarea on every block
  // would double the composer's height for a rarely-used field. The
  // value itself lives in the dialogue; this is only the disclosure.
  const [firstCommentOpen, setFirstCommentOpen] = React.useState(false);
  const showFirstComment = firstCommentOpen || firstComment.length > 0;
  const firstCommentCount = firstComment.length;
  const firstCommentOver = firstCommentCount - FIRST_COMMENT_MAX_LENGTH;
  const typeLabel = blockTypeLabel(block.text, block.mediaItems);
  // The limit follows the block's CURRENT derived type: attaching
  // or removing media flips the type (and the limit with it). Text
  // is never truncated here — over-limit input stays fully visible
  // and is flagged, so the user trims it deliberately.
  const derived = deriveScheduleBlockType(block);
  const limit = scheduleBlockTextLimit(block);
  const count = block.text.length;
  const over = count - limit;
  const mediaItems = block.mediaItems;
  const singleMedia = mediaItems.length === 1 ? mediaItems[0] : null;
  const isCarousel = derived === 'carousel';
  // Spec 323 drag reorder: the index being dragged, live-reordered
  // as it passes over other tiles (the confirmed mockup's feel).
  // Keyboard users get explicit move buttons on every tile instead.
  const [dragIndex, setDragIndex] = React.useState<number | null>(null);

  return (
    <div data-testid="create-posts-block" className="shrink-0 py-5 first:pt-1">
      <div className="mb-3 flex items-center justify-between gap-2">
        <span className="text-body font-semibold text-ink">{label}</span>
        <span className="flex items-center gap-2">
          <span
            data-testid="create-posts-block-type"
            className="text-metadata text-link"
          >
            {typeLabel}
          </span>
          {!isDraft && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="create-posts-block-remove-btn"
              aria-label={`Remove ${label}`}
              disabled={disabled}
              onClick={onRemove}
            >
              <XIcon aria-hidden />
            </Button>
          )}
        </span>
      </div>

      <Textarea
        data-testid="create-posts-block-text"
        placeholder="Write your post..."
        value={block.text}
        disabled={disabled}
        onChange={(event) => onTextChange(event.target.value)}
        className="min-h-20"
      />

      {/* Count and attach share one inline row on the flat surface:
          no boxed footer, no inner panel. Over-limit stays plain
          text in rose, never a boxed error. */}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <span
          data-testid="create-posts-block-char-count"
          className={
            over > 0 ? 'text-metadata text-signal-critical' : 'text-metadata text-ink-dim'
          }
        >
          {count.toLocaleString('en-US')} / {limit.toLocaleString('en-US')}
        </span>
        {over > 0 ? (
          <span
            data-testid="create-posts-block-over-limit"
            className="text-metadata text-signal-critical"
          >
            Over the {limit.toLocaleString('en-US')}-character{' '}
            {TYPE_NOUNS[derived]} limit by {over.toLocaleString('en-US')}{' '}
            characters.
          </span>
        ) : null}
        {mediaItems.length === 0 ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="create-posts-block-attach-btn"
            disabled={disabled}
            onClick={() => onAttachRequest()}
            className="rounded-full"
          >
            <ImageIcon aria-hidden />
            Attach media
          </Button>
        ) : null}
      </div>

      {mediaItems.length > 0 ? (
        <>
          {isCarousel ? (
            <>
              {/* Spec 323 photo strip (confirmed mockup): order
                  numbers are publish order, drag or the move
                  buttons reorder, each photo removes on its own. */}
              <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
                <span
                  data-testid="create-posts-block-photo-count"
                  className="text-body font-semibold text-ink"
                >
                  Photos{' '}
                  <span className="font-medium text-ink-sub tabular-nums">
                    · {mediaItems.length} / {CAROUSEL_MAX_PHOTOS}
                  </span>
                </span>
                {mediaItems.length < CAROUSEL_MAX_PHOTOS ? (
                  <span className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid="create-posts-block-add-photos-btn"
                      disabled={disabled}
                      onClick={() => onAttachRequest('library')}
                      className="rounded-full"
                    >
                      <ImageIcon aria-hidden />
                      Add from Media Library
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid="create-posts-block-upload-photos-btn"
                      disabled={disabled}
                      onClick={() => onAttachRequest('device')}
                      className="rounded-full"
                    >
                      <UploadIcon aria-hidden />
                      Upload from device
                    </Button>
                  </span>
                ) : null}
              </div>
              <div
                data-testid="create-posts-block-photo-strip"
                className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-6"
              >
                {mediaItems.map((item, index) => (
                  <div key={`${item.id}-${index}`} className="min-w-0">
                    <div
                      data-testid="create-posts-block-photo-tile"
                      draggable={!disabled}
                      onDragStart={(event) => {
                        setDragIndex(index);
                        event.dataTransfer.effectAllowed = 'move';
                        event.dataTransfer.setData('text/plain', String(index));
                      }}
                      onDragOver={(event) => {
                        event.preventDefault();
                        if (dragIndex !== null && dragIndex !== index) {
                          onReorderMedia(dragIndex, index);
                          setDragIndex(index);
                        }
                      }}
                      onDrop={(event) => event.preventDefault()}
                      onDragEnd={() => setDragIndex(null)}
                      className={
                        dragIndex === index
                          ? 'relative aspect-square cursor-grabbing overflow-hidden rounded-sm border border-line opacity-50 outline-2 outline-dashed outline-link -outline-offset-2'
                          : 'relative aspect-square cursor-grab overflow-hidden rounded-sm border border-line'
                      }
                    >
                      <Image
                        src={item.thumbnailUrl ?? item.url}
                        alt={item.name}
                        fill
                        unoptimized
                        className="object-cover"
                      />
                      <span
                        data-testid="create-posts-block-photo-order"
                        className="absolute top-1.5 left-1.5 flex h-6 min-w-6 items-center justify-center rounded-full bg-primary px-1.5 text-metadata font-bold text-on-primary tabular-nums"
                      >
                        {index + 1}
                      </span>
                      <button
                        type="button"
                        data-testid="create-posts-block-remove-photo-btn"
                        aria-label={`Remove photo ${index + 1}`}
                        disabled={disabled}
                        onClick={() => onRemoveMediaItem(index)}
                        className="absolute top-1.5 right-1.5 flex size-6 items-center justify-center rounded-full bg-black/70 text-white outline-none hover:bg-black/90 focus-visible:outline-2 focus-visible:outline-link disabled:opacity-50"
                      >
                        <XIcon aria-hidden className="size-3.5" />
                      </button>
                      <span
                        aria-hidden
                        title="Drag to reorder"
                        className="absolute bottom-1.5 left-1.5 flex size-6 items-center justify-center rounded-sm bg-black/55 text-white"
                      >
                        <GripVerticalIcon className="size-4" />
                      </span>
                      <span className="absolute right-1.5 bottom-1.5 flex gap-1">
                        <button
                          type="button"
                          data-testid="create-posts-block-move-photo-earlier-btn"
                          aria-label={`Move photo ${index + 1} earlier`}
                          disabled={disabled || index === 0}
                          onClick={() => onReorderMedia(index, index - 1)}
                          className="flex size-6 items-center justify-center rounded-sm bg-black/55 text-white outline-none hover:bg-black/80 focus-visible:outline-2 focus-visible:outline-link disabled:opacity-40"
                        >
                          <ChevronLeftIcon aria-hidden className="size-4" />
                        </button>
                        <button
                          type="button"
                          data-testid="create-posts-block-move-photo-later-btn"
                          aria-label={`Move photo ${index + 1} later`}
                          disabled={disabled || index === mediaItems.length - 1}
                          onClick={() => onReorderMedia(index, index + 1)}
                          className="flex size-6 items-center justify-center rounded-sm bg-black/55 text-white outline-none hover:bg-black/80 focus-visible:outline-2 focus-visible:outline-link disabled:opacity-40"
                        >
                          <ChevronRightIcon aria-hidden className="size-4" />
                        </button>
                      </span>
                    </div>
                    <p className="mt-1 truncate text-metadata text-ink-sub">
                      {item.name}
                    </p>
                  </div>
                ))}
                {mediaItems.length < CAROUSEL_MAX_PHOTOS ? (
                  <div className="min-w-0">
                    <button
                      type="button"
                      data-testid="create-posts-block-add-photos-tile"
                      aria-label="Add photos"
                      disabled={disabled}
                      onClick={() => onAttachRequest('library')}
                      className="flex aspect-square w-full flex-col items-center justify-center gap-1.5 rounded-sm border border-dashed border-line-strong bg-panel text-metadata font-semibold text-ink-sub outline-none hover:border-link hover:text-link focus-visible:outline-2 focus-visible:outline-link disabled:opacity-50"
                    >
                      <PlusIcon aria-hidden className="size-5" />
                      Add photos
                    </button>
                    <p aria-hidden className="mt-1 text-metadata">
                      &nbsp;
                    </p>
                  </div>
                ) : null}
              </div>
              <p className="mt-2 text-metadata text-ink-sub">
                Drag photos to change the order — they publish in the
                order shown. Add {CAROUSEL_MIN_PHOTOS} to {CAROUSEL_MAX_PHOTOS} photos.
              </p>
            </>
          ) : singleMedia ? (
            <>
              {/* Attached media sits inline on the same flat surface:
                  thumbnail + name + remove, no border, background, or
                  padding box around it. */}
              <div className="mt-3 flex items-center gap-3">
                {singleMedia.thumbnailUrl ? (
                  <Image
                    src={singleMedia.thumbnailUrl}
                    alt={singleMedia.name}
                    width={64}
                    height={64}
                    unoptimized
                    className="size-16 shrink-0 rounded-sm object-cover"
                  />
                ) : null}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body text-ink">
                    {singleMedia.name}
                  </span>
                </span>
                {singleMedia.mediaType === 'image' ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="create-posts-block-add-photos-btn"
                    disabled={disabled}
                    onClick={() => onAttachRequest('library')}
                    className="shrink-0 rounded-full"
                  >
                    <PlusIcon aria-hidden />
                    Add photos
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="create-posts-block-remove-media-btn"
                  aria-label="Remove media"
                  disabled={disabled}
                  onClick={onRemoveMedia}
                >
                  <XIcon aria-hidden />
                </Button>
              </div>
              <p className="mt-1 text-metadata text-ink-sub">
                Removing the media keeps this caption — the post becomes a
                text post.
              </p>
            </>
          ) : null}
          {/* Spec 293: per-post AI content label, media posts only.
              It lives here, below the attached media, and nowhere
              else: a block with no media renders no toggle at all.
              Off by default; the dialogue owns the value. */}
          <div className="mt-3 flex items-start justify-between gap-3">
            <span className="min-w-0">
              <span className="block text-body font-semibold text-ink">
                Label as AI-generated content
              </span>
              <span className="mt-1 block text-metadata text-ink-sub">
                Facebook shows an AI content label on this post. Turn
                it on for photorealistic images, video or realistic
                audio made with AI.
              </span>
            </span>
            <Switch
              data-testid="create-posts-block-ai-label-switch"
              aria-label="Label as AI-generated content"
              checked={aiGenerated}
              disabled={disabled}
              onCheckedChange={onAiGeneratedChange}
            />
          </div>
        </>
      ) : null}

      {/* Per-post first comment, optional. Collapsed to one quiet
          button until opened or filled, so blocks stay compact.
          At queue time this value wins over the composer's
          composer-wide value for this block only; empty means
          "use the composer-wide value". Over-limit input stays
          fully visible and is refused at queue time, like caption
          over-limit — never truncated here. */}
      {showFirstComment ? (
        <div className="mt-3">
          <Textarea
            data-testid="create-posts-block-first-comment"
            aria-label={`First comment for ${label}`}
            placeholder="First comment (optional)"
            value={firstComment}
            disabled={disabled}
            onChange={(event) => onFirstCommentChange(event.target.value)}
            className="min-h-16"
          />
          <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
            <span
              data-testid="create-posts-block-first-comment-count"
              className={
                firstCommentOver > 0
                  ? 'text-metadata text-signal-critical'
                  : 'text-metadata text-ink-dim'
              }
            >
              {firstCommentCount.toLocaleString('en-US')} /{' '}
              {FIRST_COMMENT_MAX_LENGTH.toLocaleString('en-US')}
            </span>
            {firstCommentOver > 0 ? (
              <span
                data-testid="create-posts-block-first-comment-over-limit"
                className="text-metadata text-signal-critical"
              >
                Over the {FIRST_COMMENT_MAX_LENGTH.toLocaleString('en-US')}
                -character first comment limit by{' '}
                {firstCommentOver.toLocaleString('en-US')} characters.
              </span>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="create-posts-block-remove-first-comment-btn"
              disabled={disabled}
              onClick={() => {
                onFirstCommentChange('');
                setFirstCommentOpen(false);
              }}
            >
              Remove first comment
            </Button>
          </div>
        </div>
      ) : (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="create-posts-block-add-first-comment-btn"
          disabled={disabled}
          onClick={() => setFirstCommentOpen(true)}
          className="mt-3"
        >
          Add first comment
        </Button>
      )}
    </div>
  );
}
