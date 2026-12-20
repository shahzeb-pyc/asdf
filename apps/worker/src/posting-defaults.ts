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
 * caption start and first comment (one text and/or one image picked
 * independently at random from the workspace pools), applied at
 * PUBLISH time.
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

/** Pick one pool entry. The injectable RNG keeps tests exact; the
 *  clamp also makes an RNG returning 1 harmless. */
function pickRandom<T>(pool: readonly T[], random: () => number): T | null {
  if (pool.length === 0) return null;
  const index = Math.min(
    pool.length - 1,
    Math.max(0, Math.floor(random() * pool.length)),
  );
  return pool[index] ?? null;
}

/** Caption start with its toggle and whitespace rules applied: an
 *  empty pool behaves as OFF; a missing trailing space is added so
 *  the start never runs into the caption. */
function effectiveCaptionStart(
  settings: PostingDefaults,
  random: () => number,
): string {
  if (!settings.captionStartEnabled) return '';
  const text = pickRandom(settings.captionStartTexts, random);
  if (!text || text.trim().length === 0) return '';
  return /\s$/.test(text) ? text : `${text} `;
}

/**
 * Pure transform: the stored item plus the workspace's current
 * settings in, the item to publish out. The stored item is never
 * mutated — a new row object is returned only when something
 * changed; the input row is returned untouched otherwise.
 *
 * - Caption start: reels only. One pool text is picked at random
 *   and prepended to the stored
 *   caption and the combined caption is trimmed to the 2,200-char
 *   reel cap (JS length). Feed videos, images, text and stories are
 *   never touched — the caption start is a reel feature.
 * - First comment: every post type except stories (the publisher
 *   already never posts a first comment on a story). When the
 *   toggle is on and there is text and/or a non-empty image pool,
 *   it takes priority over the per-post comment — the stored
 *   per-post comment survives on the row, it is only not published.
 *   One comment text and one pool image are picked independently
 *   at random (`random` is injectable for tests); the image is
 *   attached as `first_comment_image_url`. Either pool may be empty
 *   when the other is not. Toggle on with both pools empty behaves
 *   as OFF (per-post comment stands).
 */
export function applyPostingDefaults(
  item: DatabaseUnifiedQueueItemRow,
  settings: PostingDefaults,
  random: () => number = Math.random,
): DatabaseUnifiedQueueItemRow {
  const format = resolveFacebookFormat(item);
  let caption = item.caption;
  if (format === 'reel') {
    const start = effectiveCaptionStart(settings, random);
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
    const pickedText = pickRandom(settings.firstCommentTexts, random);
    const text = pickedText?.trim() ?? '';
    const image = pickRandom(settings.firstCommentImages, random);
    if (text.length > 0 || image) {
      firstComment = text.length > 0 ? text : null;
      firstCommentImageUrl = image?.url ?? null;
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
        'workspace_id, caption_start_enabled, caption_start_texts, first_comment_enabled, first_comment_texts, first_comment_images, created_at, updated_at',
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
 * Spec 355/357: apply workspace posting defaults already loaded by
 * the `load_publish_context` RPC (one round trip for the whole
 * publish context). Same never-block rule as `withPostingDefaults`:
 * a settings-read failure carried in the context is logged loudly
 * and the stored item publishes as-is.
 */
export function withPostingDefaultsFromContext(
  item: DatabaseUnifiedQueueItemRow,
  context: {
    posting_defaults: Record<string, unknown> | null;
    posting_defaults_error: string | null;
  },
  workspaceId: string,
  random: () => number = Math.random,
): DatabaseUnifiedQueueItemRow {
  try {
    if (context.posting_defaults_error) {
      console.error(
        `[posting-defaults] item=${item.id} settings read failed for workspace ${workspaceId} (${context.posting_defaults_error}) — publishing with stored caption/comment.`,
      );
      return item;
    }
    const settings = context.posting_defaults
      ? postingDefaultsFromRow(context.posting_defaults)
      : POSTING_DEFAULTS_OFF;
    return applyPostingDefaults(item, settings, random);
  } catch (err) {
    console.error(
      `[posting-defaults] item=${item.id} posting-defaults transform threw (${errorText(err)}) — publishing with stored caption/comment.`,
    );
    return item;
  }
}
