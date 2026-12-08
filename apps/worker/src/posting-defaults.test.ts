import { describe, expect, it } from 'vitest';
import {
  POSTING_DEFAULTS_OFF,
  type DatabaseUnifiedQueueItemRow,
  type PostingDefaults,
} from '@fbuploadpro/contracts';
import { applyPostingDefaults } from './posting-defaults.js';

/**
 * Spec 301 — the pure publish-time transform. These tests pin the
 * behaviour the two publish call sites rely on:
 *
 * 1. All off + per-post comment → stored item published unchanged.
 * 2. Reel + caption start ON + global comment ON → start prepended
 *    (with a space) and the global comment wins over the per-post
 *    one; feed video keeps its caption but still gets the comment.
 * 3. Start text already ending in a space → no double space.
 * 4. Over-long combined reel caption → trimmed to 2,200 chars.
 * 5. Toggle OFF with text present → stored values byte-identical.
 * 6. Stories never get a first comment, global or otherwise.
 * 7. Toggle ON with empty/whitespace-only text behaves as OFF.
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
    captionStartText: '',
    globalFirstCommentEnabled: false,
    globalFirstCommentText: '',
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

  it('2. reel + start ON + global comment ON → start prepended, global comment wins', () => {
    const item = makeItem();
    const out = applyPostingDefaults(
      item,
      makeSettings({
        captionStartEnabled: true,
        captionStartText: 'Follow for more',
        globalFirstCommentEnabled: true,
        globalFirstCommentText: 'Nice one!',
      }),
    );
    expect(out).not.toBe(item);
    expect(out.caption).toBe('Follow for more Original caption');
    expect(out.first_comment).toBe('Nice one!');
    // The stored row is never mutated by the transform.
    expect(item.caption).toBe('Original caption');
    expect(item.first_comment).toBe('per-post comment');
  });

  it('2b. feed video + start ON → caption untouched, global comment still applies', () => {
    const item = makeItem({ platform_format: 'video' });
    const out = applyPostingDefaults(
      item,
      makeSettings({
        captionStartEnabled: true,
        captionStartText: 'Follow for more',
        globalFirstCommentEnabled: true,
        globalFirstCommentText: 'Nice one!',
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
        captionStartText: 'Follow for more ',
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
        captionStartText: 'x'.repeat(490),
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
        captionStartText: 'Follow for more',
        globalFirstCommentEnabled: false,
        globalFirstCommentText: 'Nice one!',
      }),
    );
    expect(out).toBe(item);
    expect(out.caption).toBe('Original caption');
    expect(out.first_comment).toBe('per-post comment');
  });

  it('6. stories never get a first comment, global or otherwise', () => {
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
        globalFirstCommentEnabled: true,
        globalFirstCommentText: 'Nice one!',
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
        captionStartText: '   ',
        globalFirstCommentEnabled: true,
        globalFirstCommentText: '  \n ',
      }),
    );
    expect(blank).toBe(item);
  });
});
