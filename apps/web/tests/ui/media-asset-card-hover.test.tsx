/**
 * @file media-asset-card-hover.test.tsx
 * @description Behavioural tests for MediaAssetCard hover behaviour
 * (spec 320): library tiles show thumbnails only — hovering a video
 * tile must never render or play a video.
 *
 * Rendered live in jsdom with Testing Library (spec 137-A3): the
 * legacy static-markup harness (tests/components/setup.ts) cannot
 * exercise hover — it serialises the mount markup only, where the
 * pre-fix card also showed no <video> (isHoverPlaying starts false),
 * so a static assertion passes on unfixed code. This suite hovers
 * for real and advances timers past the old 300ms delay, so it FAILS
 * on the pre-fix card (the muted <video> appears) and passes on the
 * fixed card (the thumbnail stays put).
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import type { MediaItemResponse } from '@fbuploadpro/contracts';

import { MediaAssetCard } from '@/components/media/media-asset-card';

const VIDEO_ITEM: MediaItemResponse = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
  userId: '00000000-0000-4000-8000-000000000001',
  folderId: null,
  name: 'Viral Launch Reel.mp4',
  mediaType: 'video',
  mimeType: 'video/mp4',
  fileSize: 15728640, // 15.0 MB
  storageKey: 'users/u1/media/m1.mp4',
  url: 'https://media.fbuploadpro.com/users/u1/media/m1.mp4',
  thumbnailKey: 'users/u1/thumbnails/m1.webp',
  thumbnailUrl: 'https://media.fbuploadpro.com/users/u1/thumbnails/m1.webp',
  durationSeconds: 45,
  aspectRatio: '9:16',
  captionText: 'Viral Launch Reel',
  createdAt: '2026-10-10T12:00:00.000Z',
  updatedAt: '2026-10-10T12:00:00.000Z',
};

describe('MediaAssetCard hover behaviour (spec 320)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('hovering a video tile never renders a <video> — the thumbnail stays put', async () => {
    const { container } = render(<MediaAssetCard item={VIDEO_ITEM} />);

    const tile = screen.getByTestId(`media-card-${VIDEO_ITEM.id}`);
    fireEvent.mouseEnter(tile);
    // Past the old 300ms hover-preview delay: on pre-fix code the
    // muted <video> renders here; on fixed code nothing changes.
    // The timer callback sets React state, so advancement runs
    // inside act() to flush the re-render before asserting.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(container.querySelector('video')).toBeNull();
    expect(
      screen.queryByTestId(`hover-video-preview-${VIDEO_ITEM.id}`)
    ).toBeNull();
    // The still thumbnail is still shown.
    const thumbnail = screen.getByAltText('Viral Launch Reel.mp4');
    expect(thumbnail.tagName).toBe('IMG');
    expect(thumbnail.getAttribute('src')).toContain('m1.webp');

    // Leaving the tile changes nothing either.
    fireEvent.mouseLeave(tile);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(container.querySelector('video')).toBeNull();
    expect(screen.getByAltText('Viral Launch Reel.mp4')).toBeTruthy();
  });
});
