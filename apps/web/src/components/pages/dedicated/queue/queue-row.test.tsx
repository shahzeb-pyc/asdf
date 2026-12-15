/**
 * QueueRow carousel rendering (spec 323): the Carousel tag plus
 * the first-photo thumbnail with a ×N badge. Other formats render
 * no badge.
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { QueueItem } from '@/lib/api/schemas/queue';
import { QueueRow } from './queue-row';

vi.mock('next/image', () => ({
  default: () => null,
}));

function makeItem(overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    id: '11111111-1111-4111-a111-111111111111',
    userId: '22222222-2222-4222-a222-222222222222',
    pageId: '33333333-3333-4333-a333-333333333333',
    slotId: null,
    mediaId: null,
    postFormat: 'carousel',
    mediaCount: 5,
    scheduledTime: null,
    caption: 'Five simple ways to make a small kitchen feel bigger',
    firstComment: null,
    status: 'queued',
    retryCount: 0,
    maxRetries: 3,
    fbPostId: null,
    fbCommentId: null,
    publishedAt: null,
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    media: {
      name: 'kitchen-before.jpg',
      mediaType: 'image',
      thumbnailUrl: 'https://media.test/kitchen-before.jpg',
      url: 'https://media.test/kitchen-before.jpg',
      aspectRatio: '1:1',
      durationSeconds: null,
    },
    ...overrides,
  };
}

function renderRow(item: QueueItem) {
  return render(
    <ul>
      <QueueRow
        item={item}
        position={1}
        estimate={null}
        unmatched={false}
        pageTimezone="UTC"
        busy={false}
        canMoveUp={false}
        canMoveDown={false}
        onMoveUp={vi.fn()}
        onMoveDown={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onRetry={vi.fn()}
      />
    </ul>
  );
}

describe('QueueRow carousel (spec 323)', () => {
  it('shows the Carousel tag and ×N badge on the thumbnail', () => {
    renderRow(makeItem());
    expect(screen.getByText('Carousel')).not.toBeNull();
    const badge = screen.getByTestId('queue-row-media-count-badge');
    expect(badge.textContent).toBe('×5');
    expect(badge.getAttribute('aria-label')).toBe('5 photos');
  });

  it('shows no badge for a single image post', () => {
    renderRow(makeItem({ postFormat: 'image', mediaCount: 1 }));
    expect(screen.getByText('Image')).not.toBeNull();
    expect(screen.queryByTestId('queue-row-media-count-badge')).toBeNull();
  });

  it('shows no badge when mediaCount is absent (older payload)', () => {
    const item = makeItem();
    delete item.mediaCount;
    renderRow(item);
    expect(screen.getByText('Carousel')).not.toBeNull();
    expect(screen.queryByTestId('queue-row-media-count-badge')).toBeNull();
  });
});
