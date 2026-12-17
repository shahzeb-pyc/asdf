/**
 * Schedule composer draft model (spec 323): derived type, caption
 * limit, shape guard, and enqueue mapping for the web-local block
 * with an ordered media list. Single-media cases must delegate to
 * the contracts behaviour unchanged; 2–10 photos derive a carousel
 * whose enqueue payload keeps the shown order across mixed
 * library/staged sources.
 */
import { describe, expect, it } from 'vitest';
import type { ComposerMedia } from '@fbuploadpro/contracts';
import {
  blockTypeLabel,
  deriveScheduleBlockType,
  scheduleBlockTextLimit,
  toScheduleEnqueueItem,
  validateScheduleBlock,
  type ScheduleComposerBlock,
} from './create-posts-types';

let seq = 0;
function photo(overrides: Partial<ComposerMedia> = {}): ComposerMedia {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    name: `photo-${seq}.jpg`,
    mediaType: 'image',
    aspectRatio: '4:5',
    thumbnailUrl: null,
    url: `https://media.test/photo-${seq}.jpg`,
    width: 1080,
    height: 1350,
    captionText: null,
    durationSeconds: null,
    ...overrides,
  };
}

function video(overrides: Partial<ComposerMedia> = {}): ComposerMedia {
  return photo({
    name: 'clip.mp4',
    mediaType: 'video',
    aspectRatio: '9:16',
    width: 1080,
    height: 1920,
    durationSeconds: 30,
    ...overrides,
  });
}

function block(
  mediaItems: ComposerMedia[],
  text = 'A caption'
): ScheduleComposerBlock {
  return { id: 'block-1', text, mediaItems };
}

describe('deriveScheduleBlockType', () => {
  it('derives text with no media, image with one photo', () => {
    expect(deriveScheduleBlockType(block([]))).toBe('text');
    expect(deriveScheduleBlockType(block([photo()]))).toBe('image');
  });

  it('derives carousel at 2 and at 10 photos', () => {
    expect(deriveScheduleBlockType(block([photo(), photo()]))).toBe('carousel');
    expect(
      deriveScheduleBlockType(block(Array.from({ length: 10 }, () => photo())))
    ).toBe('carousel');
  });

  it('delegates a sole video to the contracts reel/video derivation', () => {
    expect(deriveScheduleBlockType(block([video()]))).toBe('reel');
    expect(
      deriveScheduleBlockType(
        block([video({ aspectRatio: '16:9', width: 1920, height: 1080 })])
      )
    ).toBe('video');
  });

  it('labels a carousel block "Carousel post"', () => {
    expect(blockTypeLabel('hi', [photo(), photo()])).toBe('Carousel post');
    expect(blockTypeLabel('hi', [photo()])).toBe('Image post with caption');
    expect(blockTypeLabel('', [])).toBe('Text post');
  });

  it('gives a carousel the feed caption limit', () => {
    expect(scheduleBlockTextLimit(block([photo(), photo()]))).toBe(63206);
    expect(scheduleBlockTextLimit(block([video()]))).toBe(2200);
  });
});

describe('validateScheduleBlock', () => {
  it('accepts 0, 1, 2 and 10 photos and a sole video', () => {
    expect(validateScheduleBlock(block([]))).toBeNull();
    expect(validateScheduleBlock(block([photo()]))).toBeNull();
    expect(validateScheduleBlock(block([photo(), photo()]))).toBeNull();
    expect(
      validateScheduleBlock(block(Array.from({ length: 10 }, () => photo())))
    ).toBeNull();
    expect(validateScheduleBlock(block([video()]))).toBeNull();
  });

  it('refuses 11 photos and a video mixed with photos, loudly', () => {
    expect(
      validateScheduleBlock(block(Array.from({ length: 11 }, () => photo())))
    ).toMatch(/up to 10 photos/);
    expect(validateScheduleBlock(block([video(), photo()]))).toMatch(
      /cannot also contain photos/
    );
  });
});

describe('toScheduleEnqueueItem', () => {
  it('returns null for an empty block', () => {
    expect(toScheduleEnqueueItem(block([], '  '))).toBeNull();
  });

  it('delegates text, single photo and video to the contracts mapping', () => {
    expect(toScheduleEnqueueItem(block([], ' hello '))).toEqual({
      kind: 'text',
      platformFormat: null,
      caption: 'hello',
      mediaItemIds: [],
    });
    const single = photo();
    expect(toScheduleEnqueueItem(block([single]))).toMatchObject({
      kind: 'image',
      mediaItemIds: [single.id],
    });
    expect(toScheduleEnqueueItem(block([video()]))).toMatchObject({
      kind: 'video',
      platformFormat: 'reel',
    });
  });

  it('maps a carousel to kind + ordered carouselMedia, mixed sources', () => {
    const libraryA = photo();
    const staged = photo({
      source: 'staged',
      storageKey: 'post-staging/user/photo-b.jpg',
      fileSize: 12345,
    });
    const libraryC = photo();
    const item = toScheduleEnqueueItem(
      block([libraryA, staged, libraryC], ' swipe ')
    );
    expect(item).toEqual({
      kind: 'carousel',
      platformFormat: null,
      caption: 'swipe',
      carouselMedia: [
        { source: 'library', mediaItemId: libraryA.id },
        {
          source: 'staged',
          storageKey: 'post-staging/user/photo-b.jpg',
          fileSize: 12345,
          aspectRatio: '4:5',
        },
        { source: 'library', mediaItemId: libraryC.id },
      ],
    });
    // Never alongside the single-media fields (contract refuses it).
    expect(item).not.toHaveProperty('mediaItemIds');
    expect(item).not.toHaveProperty('stagedMedia');
  });

  it('keeps order at the 10-photo cap', () => {
    const photos = Array.from({ length: 10 }, () => photo());
    const item = toScheduleEnqueueItem(block(photos));
    expect(item?.kind).toBe('carousel');
    if (item?.kind === 'carousel') {
      expect(item.carouselMedia.map((entry) =>
        entry.source === 'library' ? entry.mediaItemId : entry.storageKey
      )).toEqual(photos.map((p) => p.id));
    }
  });
});
