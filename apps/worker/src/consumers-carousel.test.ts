/**
 * Spec 323/355: the consumer validates a carousel item's ordered
 * photo list (loaded by load_publish_context, bounded at MAX+1
 * rows) exactly — 2–10 photos, positions 0..n-1, all belonging to
 * the item — failing loud instead of degrading to the primary
 * photo.
 */
import { describe, expect, it } from 'vitest';
import type {
  DatabaseQueueItemMediaRow,
  DatabaseUnifiedQueueItemRow,
} from '@fbuploadpro/contracts';
import { attachCarouselMediaRows } from './consumers.js';

const ITEM_ID = '11111111-1111-4111-a111-111111111111';

function mediaRow(
  position: number,
  overrides: Partial<DatabaseQueueItemMediaRow> = {}
): DatabaseQueueItemMediaRow {
  return {
    id: `22222222-2222-4222-a222-${String(position).padStart(12, '0')}`,
    queue_item_id: ITEM_ID,
    position,
    media_url: `https://media.test/photo-${position}.jpg`,
    media_storage_key: `users/u/post-media/${position}/photo.jpg`,
    thumbnail_url: null,
    created_at: '2026-12-15T00:00:00.000Z',
    ...overrides,
  };
}

function item(
  overrides: Partial<DatabaseUnifiedQueueItemRow> = {}
): DatabaseUnifiedQueueItemRow {
  return {
    id: ITEM_ID,
    kind: 'carousel',
    media_url: 'https://media.test/photo-0.jpg',
    ...overrides,
  } as unknown as DatabaseUnifiedQueueItemRow;
}

describe('attachCarouselMediaRows (spec 323/355)', () => {
  it('attaches the ordered list for a carousel item', () => {
    const rows = [mediaRow(0), mediaRow(1), mediaRow(2)];
    const attached = attachCarouselMediaRows(item(), rows, {});
    expect(attached.carousel_media).toEqual(rows);
  });

  it('returns non-carousel items untouched', () => {
    const image = item({ kind: 'image' });
    const attached = attachCarouselMediaRows(image, [], {});
    expect(attached).toBe(image);
  });

  it('throws loud on a missing list (0 rows)', () => {
    expect(() => attachCarouselMediaRows(item(), [], {})).toThrow(
      /0 photos stored/
    );
  });

  it('throws loud on a short list (1 row)', () => {
    expect(() => attachCarouselMediaRows(item(), [mediaRow(0)], {})).toThrow(
      /1 photos stored/
    );
  });

  it('throws loud on an over-long list (11 rows)', () => {
    const rows = Array.from({ length: 11 }, (_, i) => mediaRow(i));
    expect(() => attachCarouselMediaRows(item(), rows, {})).toThrow(
      /11 photos stored/
    );
  });

  it('throws loud on a position gap', () => {
    expect(() =>
      attachCarouselMediaRows(item(), [mediaRow(0), mediaRow(2)], {})
    ).toThrow(/no gaps/);
  });

  it('throws loud when a row belongs to another item', () => {
    expect(() =>
      attachCarouselMediaRows(
        item(),
        [
          mediaRow(0),
          mediaRow(1, {
            queue_item_id: '99999999-9999-4999-a999-999999999999',
          }),
        ],
        {}
      )
    ).toThrow(/belongs to another item/);
  });

  it('throws loud on a malformed row (boundary validation)', () => {
    expect(() =>
      attachCarouselMediaRows(
        item(),
        [mediaRow(0), { ...mediaRow(1), media_url: '' }],
        {}
      )
    ).toThrow(/Malformed queue_item_media row/);
  });
});
