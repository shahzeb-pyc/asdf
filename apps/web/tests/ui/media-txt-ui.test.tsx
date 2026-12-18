/**
 * Spec 337 UI: text files in the Media Library — document-icon tile
 * with TXT badge (never an <img> fed the .txt URL), table-row icon,
 * preview modal reading text through the content endpoint
 * (ready/truncated/error states, rendered as text only), metadata
 * Type: Text, import classification, and the Text filter option.
 */

import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import type { MediaItemResponse } from '@fbuploadpro/contracts';

import { MediaAssetCard } from '@/components/media/media-asset-card';
import { MediaTableRow } from '@/components/media/media-table-row';
import { MediaPreviewModal } from '@/components/media/media-preview-modal';
import { TYPE_DROPDOWN_OPTIONS } from '@/components/media/media-library-toolbar';
import {
  generateThumbnailBlob,
  resolveMediaType,
  resolveMimeType,
} from '@/components/media/media-import-utils';

const TEXT_ITEM: MediaItemResponse = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
  userId: '00000000-0000-4000-8000-000000000001',
  folderId: null,
  name: 'captions.txt',
  mediaType: 'text',
  mimeType: 'text/plain',
  fileSize: 2048,
  storageKey: 'users/u1/media/captions.txt',
  url: 'https://media.vinsmokemedia.online/users/u1/media/captions.txt',
  thumbnailKey: null,
  thumbnailUrl: null,
  durationSeconds: null,
  aspectRatio: 'unknown',
  captionText: '',
  createdAt: '2026-12-17T12:00:00.000Z',
  updatedAt: '2026-12-17T12:00:00.000Z',
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Spec 337 text file UI', () => {
  it('tile shows document icon + TXT badge and no image', () => {
    const { container } = render(<MediaAssetCard item={TEXT_ITEM} />);
    expect(screen.getByTestId(`media-txt-badge-${TEXT_ITEM.id}`)).toHaveTextContent('TXT');
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('captions.txt')).toBeTruthy();
  });

  it('table row renders without an image thumbnail', () => {
    const { container } = render(
      <table>
        <tbody>
          <MediaTableRow item={TEXT_ITEM} />
        </tbody>
      </table>
    );
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('captions.txt')).toBeTruthy();
  });

  it('type filter offers Text', () => {
    expect(TYPE_DROPDOWN_OPTIONS.map((o) => o.key)).toContain('text');
  });

  it('import classification: .txt resolves to text, no thumbnail', async () => {
    const file = new File(['hello'], 'notes.txt', { type: '' });
    expect(resolveMimeType(file)).toBe('text/plain');
    expect(resolveMediaType('text/plain')).toBe('text');
    const thumb = await generateThumbnailBlob(file, 'text');
    expect(thumb.blob).toBeNull();
  });

  it('preview modal reads text content and reports truncation', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            mediaId: TEXT_ITEM.id,
            content: 'first caption line\nsecond line',
            truncated: true,
            fileSize: 999999,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )
    );
    render(
      <MediaPreviewModal
        item={TEXT_ITEM}
        subdomain="acme"
        open
        onOpenChange={() => {}}
      />
    );
    await waitFor(() =>
      expect(screen.getByTestId('modal-text-preview')).toHaveTextContent(
        'first caption line'
      )
    );
    expect(screen.getByTestId('modal-text-truncated')).toBeTruthy();
    expect(screen.getByText('Text')).toBeTruthy();
  });

  it('preview modal shows unavailable state when content fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 502 }))
    );
    render(
      <MediaPreviewModal
        item={TEXT_ITEM}
        subdomain="acme"
        open
        onOpenChange={() => {}}
      />
    );
    await waitFor(() =>
      expect(screen.getByTestId('modal-preview-placeholder')).toBeTruthy()
    );
    expect(screen.getByText('Preview unavailable')).toBeTruthy();
  });
});
