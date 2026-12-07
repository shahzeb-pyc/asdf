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
