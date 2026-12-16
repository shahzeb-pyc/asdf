/**
 * Spec 323: the consumer loads a carousel item's ordered photo
 * list from queue_item_media and validates it exactly — 2–10
 * photos, positions 0..n-1, all belonging to the item — failing
 * loud instead of degrading to the primary photo.
 */
import { describe, expect, it } from 'vitest';
import type {
  DatabaseQueueItemMediaRow,
  DatabaseUnifiedQueueItemRow,
} from '@fbuploadpro/contracts';
import { attachCarouselMedia, type ConsumerDbClient } from './consumers.js';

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

function fakeDb(result: { data: unknown; error: unknown }): {
  db: ConsumerDbClient;
  queries: Array<{ table: string; eq: [string, unknown]; limit?: number }>;
} {
  const queries: Array<{
    table: string;
    eq: [string, unknown];
    limit?: number;
  }> = [];
  const db = {
    rpc: async () => ({ data: null, error: null }),
    from: (table: string) => {
      const record: { table: string; eq: [string, unknown]; limit?: number } =
        { table, eq: ['', null] };
      queries.push(record);
      const builder = {
        select: () => builder,
        eq: (column: string, value: unknown) => {
          record.eq = [column, value];
          return builder;
        },
        order: () => builder,
        limit: (count: number) => {
          record.limit = count;
          return builder;
        },
        maybeSingle: async () => result,
        update: () => builder,
        then: (
          onfulfilled?: (value: { data: unknown; error: unknown }) => unknown
        ) => Promise.resolve(result).then(onfulfilled),
      };
      return builder;
    },
  } as unknown as ConsumerDbClient;
  return { db, queries };
}

describe('attachCarouselMedia (spec 323)', () => {
  it('attaches the ordered list for a carousel item', async () => {
    const rows = [mediaRow(0), mediaRow(1), mediaRow(2)];
    const { db, queries } = fakeDb({ data: rows, error: null });
    const attached = await attachCarouselMedia(db, item(), {});
    expect(attached.carousel_media).toEqual(rows);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.table).toBe('queue_item_media');
    expect(queries[0]?.eq).toEqual(['queue_item_id', ITEM_ID]);
    // Bounded: MAX+1 proves overflow without an unbounded read.
    expect(queries[0]?.limit).toBe(11);
  });

  it('returns non-carousel items untouched with no query', async () => {
    const { db, queries } = fakeDb({ data: [], error: null });
    const image = item({ kind: 'image' });
    const attached = await attachCarouselMedia(db, image, {});
    expect(attached).toBe(image);
    expect(queries).toHaveLength(0);
  });

  it('throws loud on a missing list (0 rows)', async () => {
    const { db } = fakeDb({ data: [], error: null });
    await expect(attachCarouselMedia(db, item(), {})).rejects.toThrow(
      /0 photos stored/
    );
  });

  it('throws loud on a short list (1 row)', async () => {
    const { db } = fakeDb({ data: [mediaRow(0)], error: null });
    await expect(attachCarouselMedia(db, item(), {})).rejects.toThrow(
      /1 photos stored/
    );
  });

  it('throws loud on an over-long list (11 rows)', async () => {
    const rows = Array.from({ length: 11 }, (_, i) => mediaRow(i));
    const { db } = fakeDb({ data: rows, error: null });
    await expect(attachCarouselMedia(db, item(), {})).rejects.toThrow(
      /11 photos stored/
    );
  });

  it('throws loud on a position gap', async () => {
    const { db } = fakeDb({
      data: [mediaRow(0), mediaRow(2)],
      error: null,
    });
    await expect(attachCarouselMedia(db, item(), {})).rejects.toThrow(
      /no gaps/
    );
  });

  it('throws loud when a row belongs to another item', async () => {
    const { db } = fakeDb({
      data: [
        mediaRow(0),
        mediaRow(1, {
          queue_item_id: '99999999-9999-4999-a999-999999999999',
        }),
      ],
      error: null,
    });
    await expect(attachCarouselMedia(db, item(), {})).rejects.toThrow(
      /belongs to another item/
    );
  });

  it('throws loud on a malformed row (boundary validation)', async () => {
    const { db } = fakeDb({
      data: [mediaRow(0), { ...mediaRow(1), media_url: '' }],
      error: null,
    });
    await expect(attachCarouselMedia(db, item(), {})).rejects.toThrow(
      /Malformed queue_item_media row/
    );
  });

  it('propagates a database error instead of publishing without the list', async () => {
    const { db } = fakeDb({
      data: null,
      error: new Error('connection reset'),
    });
    await expect(attachCarouselMedia(db, item(), {})).rejects.toThrow(
      'connection reset'
    );
  });
});
