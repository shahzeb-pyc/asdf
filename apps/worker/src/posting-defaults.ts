import {
  FACEBOOK_REEL_CAPTION_LIMIT,
  POSTING_DEFAULTS_OFF,
  postingDefaultsFromRow,
  type DatabaseUnifiedQueueItemRow,
  type PostingDefaults,
} from '@fbuploadpro/contracts';
import { resolveFacebookFormat } from './publishers/facebook.js';

/**
 * Per-workspace posting defaults (spec 357) — the workspace's
 * caption start and first comment (text and/or one image picked at
 * random from the workspace pool), applied at PUBLISH time.
 *
 * The transform runs in-memory on the stored item at the two publish
 * call sites (Schedule consumer, ADU tick) and NEVER writes back to
 * the stored caption/comment — so a post queued BEFORE the toggles
 * were turned on still picks the setting up, and a setting turned
 * off later stops applying to posts still sitting in the queue.
 * Nothing here touches enqueue, the publisher, or Publish Now.
 */

/** Minimal Supabase read surface this loader needs (test-friendly). */
export interface PostingDefaultsDb {
  from(table: string): PostingDefaultsQueryBuilder;
}
export interface PostingDefaultsQueryBuilder {
  select(columns: string): PostingDefaultsQueryBuilder;
  eq(column: string, value: unknown): PostingDefaultsQueryBuilder;
  maybeSingle(): Promise<{ data: unknown; error: unknown }>;
}

function errorText(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; message?: unknown };
    const code = typeof e.code === 'string' ? ` code=${e.code}` : '';
    const message = typeof e.message === 'string' ? e.message : 'unknown error';
    return `${message}${code}`;
  }
  return String(err ?? 'unknown error');
}

/** Caption start with its toggle and whitespace rules applied:
 *  empty or whitespace-only text behaves as OFF; a missing trailing
 *  space is added so the start never runs into the caption. */
function effectiveCaptionStart(settings: PostingDefaults): string {
  if (!settings.captionStartEnabled) return '';
  const text = settings.captionStartText;
  if (text.trim().length === 0) return '';
  return /\s$/.test(text) ? text : `${text} `;
}

/**
 * Pure transform: the stored item plus the workspace's current
 * settings in, the item to publish out. The stored item is never
 * mutated — a new row object is returned only when something
 * changed; the input row is returned untouched otherwise.
 *
 * - Caption start: reels only. The start is prepended to the stored
 *   caption and the combined caption is trimmed to the 2,200-char
 *   reel cap (JS length). Feed videos, images, text and stories are
 *   never touched — the caption start is a reel feature.
 * - First comment: every post type except stories (the publisher
 *   already never posts a first comment on a story). When the
 *   toggle is on and there is text and/or a non-empty image pool,
 *   it takes priority over the per-post comment — the stored
 *   per-post comment survives on the row, it is only not published.
 *   One pool image is picked at random (`random` is injectable for
 *   tests) and attached as `first_comment_image_url`; text may be
 *   empty for an image-only comment. Toggle on with neither text
 *   nor images behaves as OFF (per-post comment stands).
 */
export function applyPostingDefaults(
  item: DatabaseUnifiedQueueItemRow,
  settings: PostingDefaults,
  random: () => number = Math.random,
): DatabaseUnifiedQueueItemRow {
  const format = resolveFacebookFormat(item);
  let caption = item.caption;
  if (format === 'reel') {
    const start = effectiveCaptionStart(settings);
    if (start.length > 0) {
      const combined = start + caption;
      caption =
        combined.length > FACEBOOK_REEL_CAPTION_LIMIT
          ? combined.slice(0, FACEBOOK_REEL_CAPTION_LIMIT)
          : combined;
    }
  }
  let firstComment = item.first_comment;
  let firstCommentImageUrl = item.first_comment_image_url ?? null;
  if (format !== 'story' && settings.firstCommentEnabled) {
    const text = settings.firstCommentText.trim();
    const pool = settings.firstCommentImages;
    if (text.length > 0 || pool.length > 0) {
      firstComment = text.length > 0 ? text : null;
      if (pool.length > 0) {
        const index = Math.min(
          pool.length - 1,
          Math.floor(random() * pool.length),
        );
        firstCommentImageUrl = pool[index]?.url ?? null;
      } else {
        firstCommentImageUrl = null;
      }
    }
  }
  if (
    caption === item.caption &&
    firstComment === item.first_comment &&
    firstCommentImageUrl === (item.first_comment_image_url ?? null)
  ) {
    return item;
  }
  return {
    ...item,
    caption,
    first_comment: firstComment,
    first_comment_image_url: firstCommentImageUrl,
  };
}

/**
 * Load the workspace's current posting defaults — one read by
 * workspace_id (spec 357; the old owner-resolution hop is gone).
 *
 * A settings-read failure NEVER blocks a post: it is logged loudly
 * and the caller publishes with the stored caption/comment. A
 * missing or unparseable settings row is all-off (blank start).
 */
export async function loadPostingDefaults(
  db: PostingDefaultsDb,
  workspaceId: string,
  itemId: string,
): Promise<PostingDefaults> {
  try {
    const { data: row, error } = await db
      .from('workspace_posting_settings')
      .select(
        'workspace_id, caption_start_enabled, caption_start_text, first_comment_enabled, first_comment_text, first_comment_images, created_at, updated_at',
      )
      .eq('workspace_id', workspaceId)
      .maybeSingle();
    if (error) {
      console.error(
        `[posting-defaults] item=${itemId} settings read failed for workspace ${workspaceId} (${errorText(error)}) — publishing with stored caption/comment.`,
      );
      return POSTING_DEFAULTS_OFF;
    }
    if (!row || typeof row !== 'object') return POSTING_DEFAULTS_OFF;
    return postingDefaultsFromRow(row);
  } catch (err) {
    console.error(
      `[posting-defaults] item=${itemId} settings read threw (${errorText(err)}) — publishing with stored caption/comment.`,
    );
    return POSTING_DEFAULTS_OFF;
  }
}

/**
 * The one call the publish sites make: load the workspace's current
 * settings, apply them in-memory to the item, return the item to
 * publish. A transform failure of any kind never blocks the post —
 * it is logged loudly and the stored item is published as-is.
 */
export async function withPostingDefaults(
  db: PostingDefaultsDb,
  item: DatabaseUnifiedQueueItemRow,
  workspaceId: string,
  random: () => number = Math.random,
): Promise<DatabaseUnifiedQueueItemRow> {
  try {
    const settings = await loadPostingDefaults(db, workspaceId, item.id);
    return applyPostingDefaults(item, settings, random);
  } catch (err) {
    console.error(
      `[posting-defaults] item=${item.id} posting-defaults transform threw (${errorText(err)}) — publishing with stored caption/comment.`,
    );
    return item;
  }
}

/**
 * Spec 355: apply posting defaults already loaded by the
 * `load_publish_context` RPC (one round trip for the whole publish
 * context). Same never-block rule as `withPostingDefaults`: an
 * owner-missing or settings-read failure carried in the context is
 * logged loudly and the stored item publishes as-is.
 */
export function withPostingDefaultsFromContext(
  item: DatabaseUnifiedQueueItemRow,
  context: {
    posting_defaults: Record<string, unknown> | null;
    posting_defaults_owner_missing: boolean;
    posting_defaults_error: string | null;
  },
  workspaceId: string,
): DatabaseUnifiedQueueItemRow {
  try {
    if (context.posting_defaults_error) {
      console.error(
        `[posting-defaults] item=${item.id} settings read failed for workspace ${workspaceId} (${context.posting_defaults_error}) — publishing with stored caption/comment.`,
      );
      return item;
    }
    if (context.posting_defaults_owner_missing) {
      console.error(
        `[posting-defaults] item=${item.id} cannot resolve the workspace owner for workspace ${workspaceId} (owner row missing) — publishing with stored caption/comment.`,
      );
      return item;
    }
    const settings = context.posting_defaults
      ? postingDefaultsFromRow(context.posting_defaults)
      : POSTING_DEFAULTS_OFF;
    return applyPostingDefaults(item, settings);
  } catch (err) {
    console.error(
      `[posting-defaults] item=${item.id} posting-defaults transform threw (${errorText(err)}) — publishing with stored caption/comment.`,
    );
    return item;
  }
}
