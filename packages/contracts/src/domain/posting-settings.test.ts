import { describe, expect, it } from 'vitest';
import {
  POSTING_POOL_MAX,
  SavePostingSettingsRequestSchema,
  WorkspacePostingSettingsSchema,
} from './posting-settings.js';

/**
 * Spec 359 — pool caps are 3,000 PER POOL (caption texts, comment
 * texts, comment images), one constant, over-cap rejected loud with
 * the cap named. Negative control: POSTING_POOL_MAX back to 50 makes
 * every 3,000-entry acceptance below fail.
 */

const texts = (n: number, prefix: string) =>
  Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`);

const images = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    mediaItemId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    url: `https://media.example.com/${i}.jpg`,
    thumbnailUrl: null,
  }));

const base = {
  captionStartEnabled: true,
  captionStartTexts: [] as string[],
  firstCommentEnabled: true,
  firstCommentTexts: [] as string[],
  firstCommentImages: [] as ReturnType<typeof images>,
};

describe('posting pool caps (spec 359)', () => {
  it('cap is 3,000', () => {
    expect(POSTING_POOL_MAX).toBe(3000);
  });

  it.each([
    ['captionStartTexts', () => texts(3000, 'Caption')],
    ['firstCommentTexts', () => texts(3000, 'Comment')],
    ['firstCommentImages', () => images(3000)],
  ] as const)('accepts exactly 3,000 in %s', (field, make) => {
    const parsed = SavePostingSettingsRequestSchema.safeParse({
      ...base,
      [field]: make(),
    });
    expect(parsed.success).toBe(true);
  });

  it.each([
    ['captionStartTexts', () => texts(3001, 'Caption')],
    ['firstCommentTexts', () => texts(3001, 'Comment')],
    ['firstCommentImages', () => images(3001)],
  ] as const)('rejects 3,001 in %s naming the cap', (field, make) => {
    const parsed = SavePostingSettingsRequestSchema.safeParse({
      ...base,
      [field]: make(),
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((i) => i.message).join(' ')).toContain(
        '3,000',
      );
    }
  });

  it('stored row accepts 3,000-entry pools (picked singletons and full)', () => {
    const row = {
      workspace_id: '22222222-2222-4222-8222-222222222222',
      caption_start_enabled: true,
      caption_start_texts: texts(3000, 'Caption'),
      first_comment_enabled: true,
      first_comment_texts: texts(3000, 'Comment'),
      first_comment_images: images(3000).map((image) => ({
        media_item_id: image.mediaItemId,
        url: image.url,
        thumbnail_url: image.thumbnailUrl,
      })),
      created_at: '2026-12-21T00:00:00.000Z',
      updated_at: '2026-12-21T00:00:00.000Z',
    };
    expect(WorkspacePostingSettingsSchema.safeParse(row).success).toBe(true);
    expect(
      WorkspacePostingSettingsSchema.safeParse({
        ...row,
        first_comment_texts: texts(3001, 'Comment'),
      }).success,
    ).toBe(false);
  });
});
