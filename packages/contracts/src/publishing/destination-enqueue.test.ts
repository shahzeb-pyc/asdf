import { describe, expect, it } from 'vitest';
import { DestinationEnqueueRequestSchema } from './destination-enqueue.js';

const base = {
  destinationId: '11111111-1111-4111-8111-111111111111',
  kind: 'text' as const,
  caption: 'hello',
  intent: 'now' as const,
  platform: 'facebook' as const,
};

describe('DestinationEnqueueRequestSchema firstComment cap', () => {
  it('accepts a firstComment of exactly 8,000 characters', () => {
    const parsed = DestinationEnqueueRequestSchema.safeParse({
      ...base,
      firstComment: 'c'.repeat(8000),
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.firstComment).toHaveLength(8000);
    }
  });

  it('rejects a firstComment over 8,000 characters', () => {
    const parsed = DestinationEnqueueRequestSchema.safeParse({
      ...base,
      firstComment: 'c'.repeat(8001),
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(
        parsed.error.issues.some((issue) => issue.path.includes('firstComment'))
      ).toBe(true);
    }
  });

  it('accepts the 2,001–8,000 range the old 2,000 cap rejected', () => {
    const parsed = DestinationEnqueueRequestSchema.safeParse({
      ...base,
      firstComment: 'c'.repeat(5000),
    });
    expect(parsed.success).toBe(true);
  });
});

describe('DestinationEnqueueRequestSchema AI content label (spec 293)', () => {
  const mediaId = '22222222-2222-4222-8222-222222222222';
  it('accepts isAiGenerated on a Facebook image post', () => {
    const parsed = DestinationEnqueueRequestSchema.safeParse({
      ...base,
      kind: 'image',
      mediaItemIds: [mediaId],
      platformOptions: { isAiGenerated: true },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.platformOptions).toEqual({ isAiGenerated: true });
    }
  });

  it('accepts isAiGenerated on a Facebook video post', () => {
    const parsed = DestinationEnqueueRequestSchema.safeParse({
      ...base,
      kind: 'video',
      mediaItemIds: [mediaId],
      platformOptions: { isAiGenerated: true },
    });
    expect(parsed.success).toBe(true);
  });

  it('rejects isAiGenerated on a Facebook text post', () => {
    const parsed = DestinationEnqueueRequestSchema.safeParse({
      ...base,
      kind: 'text',
      platformOptions: { isAiGenerated: true },
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(
        parsed.error.issues.some((issue) =>
          issue.path.includes('isAiGenerated')
        )
      ).toBe(true);
    }
  });

  it('rejects an unmodelled Facebook platformOptions key (strict schema kept)', () => {
    const parsed = DestinationEnqueueRequestSchema.safeParse({
      ...base,
      kind: 'image',
      mediaItemIds: [mediaId],
      platformOptions: { isAiGenerated: true, surprise: true },
    });
    expect(parsed.success).toBe(false);
  });
});

describe('DestinationEnqueueRequestSchema Facebook carousel (spec 323)', () => {
  const photoA = '22222222-2222-4222-8222-222222222222';
  const photoB = '33333333-3333-4333-8333-333333333333';
  const carouselBase = {
    destinationId: base.destinationId,
    kind: 'carousel' as const,
    caption: 'Two photos',
    intent: 'queue' as const,
    platform: 'facebook' as const,
  };
  const mixed = [
    { source: 'library' as const, mediaItemId: photoA },
    {
      source: 'staged' as const,
      storageKey: 'users/u/post-staging/x/photo.jpg',
      fileSize: 1234,
    },
    { source: 'library' as const, mediaItemId: photoB },
  ];

  it('accepts a mixed-source carousel, keeping order, first comment and AI label', () => {
    const parsed = DestinationEnqueueRequestSchema.safeParse({
      ...carouselBase,
      carouselMedia: mixed,
      firstComment: 'First!',
      platformOptions: { isAiGenerated: true },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.carouselMedia).toEqual(mixed);
      expect(parsed.data.firstComment).toBe('First!');
    }
  });

  it('accepts exactly 2 and exactly 10 photos', () => {
    for (const count of [2, 10]) {
      const parsed = DestinationEnqueueRequestSchema.safeParse({
        ...carouselBase,
        carouselMedia: Array.from({ length: count }, () => ({
          source: 'library' as const,
          mediaItemId: photoA,
        })),
      });
      expect(parsed.success).toBe(true);
    }
  });

  it('refuses 1 photo and 11 photos', () => {
    for (const count of [1, 11]) {
      const parsed = DestinationEnqueueRequestSchema.safeParse({
        ...carouselBase,
        carouselMedia: Array.from({ length: count }, () => ({
          source: 'library' as const,
          mediaItemId: photoA,
        })),
      });
      expect(parsed.success).toBe(false);
    }
  });

  it('refuses a Facebook carousel without carouselMedia', () => {
    const parsed = DestinationEnqueueRequestSchema.safeParse({
      ...carouselBase,
      mediaItemIds: [photoA, photoB],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(
        parsed.error.issues.some((issue) =>
          issue.path.includes('carouselMedia')
        )
      ).toBe(true);
    }
  });

  it('refuses carouselMedia combined with mediaItemIds or stagedMedia', () => {
    for (const extra of [
      { mediaItemIds: [photoA] },
      {
        stagedMedia: {
          storageKey: 'users/u/post-staging/x/photo.jpg',
          mediaType: 'image' as const,
        },
      },
    ]) {
      const parsed = DestinationEnqueueRequestSchema.safeParse({
        ...carouselBase,
        carouselMedia: mixed,
        ...extra,
      });
      expect(parsed.success).toBe(false);
    }
  });

  it('refuses carouselMedia on a non-carousel kind', () => {
    const parsed = DestinationEnqueueRequestSchema.safeParse({
      ...carouselBase,
      kind: 'image',
      carouselMedia: mixed,
    });
    expect(parsed.success).toBe(false);
  });

  it('refuses carouselMedia on a non-Facebook platform', () => {
    const parsed = DestinationEnqueueRequestSchema.safeParse({
      ...carouselBase,
      platform: 'instagram',
      carouselMedia: mixed,
      platformOptions: {
        carouselItems: [
          { mediaUrl: 'https://cdn.example.com/a.jpg', mediaType: 'image' },
          { mediaUrl: 'https://cdn.example.com/b.jpg', mediaType: 'image' },
        ],
      },
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(
        parsed.error.issues.some((issue) =>
          issue.message.includes('only supported for Facebook')
        )
      ).toBe(true);
    }
  });

  it('still refuses the AI label on a Facebook text post', () => {
    const parsed = DestinationEnqueueRequestSchema.safeParse({
      ...base,
      platformOptions: { isAiGenerated: true },
    });
    expect(parsed.success).toBe(false);
  });
});
