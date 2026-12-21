import { describe, expect, it } from 'vitest';
import {
  POSTING_DEFAULTS_OFF,
  type DatabaseUnifiedQueueItemRow,
  type PostingDefaults,
} from '@fbuploadpro/contracts';
import {
  applyPostingDefaults,
  loadPostingDefaults,
  type PostingDefaultsDb,
} from './posting-defaults.js';

/**
 * Spec 357 — the pure publish-time transform. These tests pin the
 * behaviour the two publish call sites rely on:
 *
 * 1. All off + per-post comment → stored item published unchanged.
 * 2. Reel + caption start ON + workspace comment ON → start prepended
 *    (with a space) and the workspace comment wins over the per-post
 *    one; feed video keeps its caption but still gets the comment.
 * 3. Start text already ending in a space → no double space.
 * 4. Over-long combined reel caption → trimmed to 2,200 chars.
 * 5. Toggle OFF with text present → stored values byte-identical.
 * 6. Stories never get a first comment, workspace or otherwise.
 * 7. Toggle ON with empty/whitespace-only text behaves as OFF.
 * 8. Pools: caption/comment/image picks are independent; image-only
 *    and text-only allowed; toggle OFF attaches nothing; story none.
 */

const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';
const DESTINATION_ID = '33333333-3333-4333-8333-333333333333';

function makeItem(
  overrides: Partial<DatabaseUnifiedQueueItemRow> = {},
): DatabaseUnifiedQueueItemRow {
  return {
    id: ITEM_ID,
    workspace_id: WORKSPACE_ID,
    destination_id: DESTINATION_ID,
    platform: 'facebook',
    kind: 'video',
    platform_format: 'reel',
    caption: 'Original caption',
    title: null,
    first_comment: 'per-post comment',
    media_item_id: null,
    media_url: null,
    media_storage_key: null,
    link_url: null,
    platform_options: {},
    scheduled_time: '2026-12-08T00:00:00.000Z',
    slot_id: null,
    status: 'queued',
    claimed_at: null,
    retry_count: 0,
    max_retries: 3,
    error_code: null,
    error_subcode: null,
    error_message: null,
    external_post_id: null,
    external_comment_id: null,
    created_at: '2026-12-08T00:00:00.000Z',
    updated_at: '2026-12-08T00:00:00.000Z',
    ...overrides,
  };
}

function makeSettings(
  overrides: Partial<PostingDefaults> = {},
): PostingDefaults {
  return {
    captionStartEnabled: false,
    captionStartTexts: [],
    firstCommentEnabled: false,
    firstCommentTexts: [],
    firstCommentImages: [],
    ...overrides,
  };
}

describe('applyPostingDefaults', () => {
  it('1. all off + per-post comment → the stored item, unchanged', () => {
    const item = makeItem();
    const out = applyPostingDefaults(item, POSTING_DEFAULTS_OFF);
    expect(out).toBe(item);
    expect(out.caption).toBe('Original caption');
    expect(out.first_comment).toBe('per-post comment');
  });

  it('2. reel + start ON + workspace comment ON → start prepended, workspace comment wins', () => {
    const item = makeItem();
    const out = applyPostingDefaults(
      item,
      makeSettings({
        captionStartEnabled: true,
        captionStartTexts: ['Follow for more'],
        firstCommentEnabled: true,
        firstCommentTexts: ['Nice one!'],
      }),
    );
    expect(out).not.toBe(item);
    expect(out.caption).toBe('Follow for more Original caption');
    expect(out.first_comment).toBe('Nice one!');
    // The stored row is never mutated by the transform.
    expect(item.caption).toBe('Original caption');
    expect(item.first_comment).toBe('per-post comment');
  });

  it('2b. feed video + start ON → caption untouched, workspace comment still applies', () => {
    const item = makeItem({ platform_format: 'video' });
    const out = applyPostingDefaults(
      item,
      makeSettings({
        captionStartEnabled: true,
        captionStartTexts: ['Follow for more'],
        firstCommentEnabled: true,
        firstCommentTexts: ['Nice one!'],
      }),
    );
    expect(out.caption).toBe('Original caption');
    expect(out.first_comment).toBe('Nice one!');
  });

  it('3. start text already ending in a space → no double space', () => {
    const item = makeItem();
    const out = applyPostingDefaults(
      item,
      makeSettings({
        captionStartEnabled: true,
        captionStartTexts: ['Follow for more '],
      }),
    );
    expect(out.caption).toBe('Follow for more Original caption');
  });

  it('4. over-long combined reel caption → trimmed to 2,200 chars', () => {
    const item = makeItem({ caption: 'c'.repeat(2000) });
    const out = applyPostingDefaults(
      item,
      makeSettings({
        captionStartEnabled: true,
        captionStartTexts: ['x'.repeat(490)],
      }),
    );
    expect(out.caption.length).toBe(2200);
    expect(out.caption.startsWith('x'.repeat(490) + ' ')).toBe(true);
  });

  it('5. toggle OFF with text present → stored values byte-identical', () => {
    const item = makeItem();
    const out = applyPostingDefaults(
      item,
      makeSettings({
        captionStartEnabled: false,
        captionStartTexts: ['Follow for more'],
        firstCommentEnabled: false,
        firstCommentTexts: ['Nice one!'],
      }),
    );
    expect(out).toBe(item);
    expect(out.caption).toBe('Original caption');
    expect(out.first_comment).toBe('per-post comment');
  });

  it('6. stories never get a first comment, workspace or otherwise', () => {
    // A real story row carries platform_format 'story' (the resolver
    // reads platform_format first; kind alone does not make a story).
    const item = makeItem({
      kind: 'story',
      platform_format: 'story',
      first_comment: null,
    });
    const out = applyPostingDefaults(
      item,
      makeSettings({
        firstCommentEnabled: true,
        firstCommentTexts: ['Nice one!'],
      }),
    );
    expect(out.first_comment).toBeNull();
  });

  it('7. toggle ON with empty or whitespace-only text behaves as OFF', () => {
    const item = makeItem();
    const blank = applyPostingDefaults(
      item,
      makeSettings({
        captionStartEnabled: true,
        captionStartTexts: ['   '],
        firstCommentEnabled: true,
        firstCommentTexts: ['  \n '],
      }),
    );
    expect(blank).toBe(item);
  });

  const POOL = [
    {
      mediaItemId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      url: 'https://media.example.com/a.jpg',
      thumbnailUrl: null,
    },
    {
      mediaItemId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      url: 'https://media.example.com/b.jpg',
      thumbnailUrl: 'https://media.example.com/b-thumb.jpg',
    },
    {
      mediaItemId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      url: 'https://media.example.com/c.jpg',
      thumbnailUrl: null,
    },
  ];

  it('8a. pool + text → random pick attached alongside the text', () => {
    const item = makeItem();
    const settings = makeSettings({
      firstCommentEnabled: true,
      firstCommentTexts: ['Link in comment'],
      firstCommentImages: POOL,
    });
    // Stubbed RNG: 0 -> first, ~1 -> last, middle -> middle.
    expect(
      applyPostingDefaults(item, settings, () => 0).first_comment_image_url
    ).toBe(POOL[0]?.url);
    expect(
      applyPostingDefaults(item, settings, () => 0.5).first_comment_image_url
    ).toBe(POOL[1]?.url);
    expect(
      applyPostingDefaults(item, settings, () => 0.999)
        .first_comment_image_url
    ).toBe(POOL[2]?.url);
    const out = applyPostingDefaults(item, settings, () => 0);
    expect(out.first_comment).toBe('Link in comment');
    expect(item.first_comment_image_url ?? null).toBeNull();
  });

  it('8b. image-only: empty text pool + image pool → comment is the image alone', () => {
    const item = makeItem();
    const out = applyPostingDefaults(
      item,
      makeSettings({
        firstCommentEnabled: true,
        firstCommentTexts: [],
        firstCommentImages: POOL,
      }),
      () => 0
    );
    expect(out.first_comment).toBeNull();
    expect(out.first_comment_image_url).toBe(POOL[0]?.url);
  });

  it('8c. toggle OFF with a pool → stored item unchanged, no image', () => {
    const item = makeItem();
    const out = applyPostingDefaults(
      item,
      makeSettings({
        firstCommentEnabled: false,
        firstCommentTexts: ['Link in comment'],
        firstCommentImages: POOL,
      }),
      () => 0
    );
    expect(out).toBe(item);
  });

  it('8d. story + pool → no comment, no image', () => {
    const item = makeItem({
      kind: 'story',
      platform_format: 'story',
      first_comment: null,
    });
    const out = applyPostingDefaults(
      item,
      makeSettings({
        firstCommentEnabled: true,
        firstCommentTexts: ['Link in comment'],
        firstCommentImages: POOL,
      }),
      () => 0
    );
    expect(out.first_comment).toBeNull();
    expect(out.first_comment_image_url ?? null).toBeNull();
  });

  it('9. caption, comment-text, and image pools pick independently', () => {
    const draws = [0.999, 0, 0.5];
    let draw = 0;
    const out = applyPostingDefaults(
      makeItem(),
      makeSettings({
        captionStartEnabled: true,
        captionStartTexts: ['Caption A', 'Caption B', 'Caption C'],
        firstCommentEnabled: true,
        firstCommentTexts: ['Comment A', 'Comment B', 'Comment C'],
        firstCommentImages: POOL,
      }),
      () => draws[draw++] ?? 0,
    );
    expect(out.caption).toBe('Caption C Original caption');
    expect(out.first_comment).toBe('Comment A');
    expect(out.first_comment_image_url).toBe(POOL[1]?.url);
    expect(draw).toBe(3);
  });

  it('10. empty pools with toggles ON behave as OFF', () => {
    const item = makeItem();
    let draws = 0;
    const out = applyPostingDefaults(
      item,
      makeSettings({
        captionStartEnabled: true,
        captionStartTexts: [],
        firstCommentEnabled: true,
        firstCommentTexts: [],
        firstCommentImages: [],
      }),
      () => {
        draws += 1;
        return 0;
      },
    );
    expect(out).toBe(item);
    expect(draws).toBe(0);
  });
});

describe('loadPostingDefaults picked-defaults RPC (spec 359)', () => {
  const pickedRow = {
    workspace_id: WORKSPACE_ID,
    caption_start_enabled: true,
    caption_start_texts: ['Picked caption'],
    first_comment_enabled: true,
    first_comment_texts: ['Picked comment'],
    first_comment_images: [
      {
        media_item_id: '44444444-4444-4444-a444-444444444444',
        url: 'https://media.example.com/picked.jpg',
        thumbnail_url: null,
      },
    ],
    created_at: '2026-12-21T00:00:00.000Z',
    updated_at: '2026-12-21T00:00:00.000Z',
  };

  it('loads singleton pools via load_workspace_posting_defaults', async () => {
    const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
    const db: PostingDefaultsDb = {
      rpc: async (fn, args) => {
        calls.push({ fn, args });
        return { data: pickedRow, error: null };
      },
    };
    const settings = await loadPostingDefaults(db, WORKSPACE_ID, ITEM_ID);
    expect(calls).toEqual([
      {
        fn: 'load_workspace_posting_defaults',
        args: { p_workspace_id: WORKSPACE_ID },
      },
    ]);
    expect(settings.captionStartTexts).toEqual(['Picked caption']);
    expect(settings.firstCommentTexts).toEqual(['Picked comment']);
    expect(settings.firstCommentImages).toHaveLength(1);
  });

  it('no row (blank start) is all-off', async () => {
    const db: PostingDefaultsDb = {
      rpc: async () => ({ data: null, error: null }),
    };
    expect(await loadPostingDefaults(db, WORKSPACE_ID, ITEM_ID)).toEqual(
      POSTING_DEFAULTS_OFF,
    );
  });

  it('RPC error never blocks: all-off, logged loud', async () => {
    const db: PostingDefaultsDb = {
      rpc: async () => ({
        data: null,
        error: { code: '42883', message: 'function missing' },
      }),
    };
    expect(await loadPostingDefaults(db, WORKSPACE_ID, ITEM_ID)).toEqual(
      POSTING_DEFAULTS_OFF,
    );
  });
});
