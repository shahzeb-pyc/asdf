/**
 * @file media-images-unoptimized.test.tsx
 * @description Regression tests for spec 330: Media Library images
 * bypass the Cloudflare image optimizer. The account's free
 * transformation quota is exhausted (error 9422), so any tile/modal
 * image routed through `/_next/image` fails and renders the
 * placeholder. Media components pass `unoptimized` to next/image so
 * the browser loads the media host directly.
 *
 * Rendered live in jsdom with Testing Library (spec 137-A3) and the
 * real next/image: on pre-fix code the rendered src is the optimizer
 * path (`/_next/image?url=…`), so the exact-direct-URL assertions
 * FAIL; on fixed code src is the direct media URL and they pass.
 */

import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { MediaItemResponse } from '@fbuploadpro/contracts';

import { MediaAssetCard } from '@/components/media/media-asset-card';
import { MediaTableRow } from '@/components/media/media-table-row';
import { MediaPreviewModal } from '@/components/media/media-preview-modal';

const IMAGE_ITEM: MediaItemResponse = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
  userId: '00000000-0000-4000-8000-000000000001',
  folderId: null,
  name: 'Leonor portrait.jpg',
  mediaType: 'image',
  mimeType: 'image/jpeg',
  fileSize: 64662,
  storageKey: 'users/u1/media/leonor.jpg',
  url: 'https://media.vinsmokemedia.online/users/u1/media/leonor.jpg',
  thumbnailKey: 'users/u1/thumbnails/leonor.webp',
  thumbnailUrl:
    'https://media.vinsmokemedia.online/users/u1/thumbnails/leonor.webp',
  durationSeconds: null,
  aspectRatio: '1:1',
  captionText: '',
  createdAt: '2026-12-15T12:00:00.000Z',
  updatedAt: '2026-12-15T12:00:00.000Z',
};

const VIDEO_ITEM: MediaItemResponse = {
  ...IMAGE_ITEM,
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
  name: 'Viral Launch Reel.mp4',
  mediaType: 'video',
  mimeType: 'video/mp4',
  fileSize: 15728640,
  storageKey: 'users/u1/media/m1.mp4',
  url: 'https://media.vinsmokemedia.online/users/u1/media/m1.mp4',
  thumbnailKey: 'users/u1/thumbnails/m1.webp',
  thumbnailUrl: 'https://media.vinsmokemedia.online/users/u1/thumbnails/m1.webp',
  durationSeconds: 45,
  aspectRatio: '9:16',
};

function expectDirectSrc(img: HTMLElement, directUrl: string) {
  const src = img.getAttribute('src');
  expect(src).toBe(directUrl);
  expect(src).not.toContain('/_next/image');
}

describe('Media Library images bypass the image optimizer (spec 330)', () => {
  it('tile renders the thumbnail from the direct media URL', () => {
    render(<MediaAssetCard item={IMAGE_ITEM} />);

    expectDirectSrc(
      screen.getByAltText(IMAGE_ITEM.name),
      IMAGE_ITEM.thumbnailUrl!
    );
  });

  it('table row renders the thumbnail from the direct media URL', () => {
    render(
      <table>
        <tbody>
          <MediaTableRow item={IMAGE_ITEM} />
        </tbody>
      </table>
    );

    expectDirectSrc(
      screen.getByAltText(IMAGE_ITEM.name),
      IMAGE_ITEM.thumbnailUrl!
    );
  });

  it('preview modal renders the image from the direct media URL', () => {
    render(
      <MediaPreviewModal item={IMAGE_ITEM} open={true} onOpenChange={vi.fn()} />
    );

    expectDirectSrc(screen.getByTestId('modal-image-preview'), IMAGE_ITEM.url);
  });

  it('preview modal video fallback still renders from the direct media URL', () => {
    render(
      <MediaPreviewModal item={VIDEO_ITEM} open={true} onOpenChange={vi.fn()} />
    );

    fireEvent.error(screen.getByTestId('modal-video-player'));
    expectDirectSrc(
      screen.getByTestId('modal-video-fallback-still'),
      VIDEO_ITEM.thumbnailUrl!
    );
  });
});
