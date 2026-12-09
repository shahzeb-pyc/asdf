import { z } from 'zod';

/**
 * Global posting defaults (spec 301) — one setting per user account,
 * the same across ALL their workspaces, never per workspace and never
 * global for every app user. Facebook only.
 *
 * Two settings, each with its own toggle:
 * 1. Caption start — text prepended to the start of every REEL caption
 *    posted via In-App Schedule and Auto Download/Upload.
 * 2. Global first comment — one comment posted on every Facebook post
 *    from In-App Schedule and Auto Download/Upload; when on, it takes
 *    priority over the per-post first comment.
 *
 * Both are applied at PUBLISH time (in-memory, at the two worker call
 * sites), never at queue time and never written back to any stored
 * caption/comment — so posts already queued pick up a setting changed
 * after queueing.
 */

/** Caption-start input cap: a prefix is short by nature, and 500
 *  keeps "start text alone exceeds 2,200" impossible by construction. */
export const CAPTION_START_MAX_LENGTH = 500;
/** Global first-comment cap: the same cap as the per-post first
 *  comment (`FIRST_COMMENT_MAX_LENGTH`). */
export const GLOBAL_FIRST_COMMENT_MAX_LENGTH = 8000;

/**
 * The four setting values, transport-neutral (camelCase) — the shape
 * the worker helper and the web UI both work with.
 */
export const PostingDefaultsSchema = z.object({
  captionStartEnabled: z.boolean(),
  captionStartText: z.string().max(CAPTION_START_MAX_LENGTH),
  globalFirstCommentEnabled: z.boolean(),
  globalFirstCommentText: z.string().max(GLOBAL_FIRST_COMMENT_MAX_LENGTH),
});
export type PostingDefaults = z.infer<typeof PostingDefaultsSchema>;

/** All off — the value for a user with no row, and the fresh-user default. */
export const POSTING_DEFAULTS_OFF: PostingDefaults = {
  captionStartEnabled: false,
  captionStartText: '',
  globalFirstCommentEnabled: false,
  globalFirstCommentText: '',
};

/** The stored row (snake_case), as read from `user_posting_settings`. */
export const UserPostingSettingsSchema = z.object({
  user_id: z.string().uuid(),
  caption_start_enabled: z.boolean(),
  caption_start_text: z.string(),
  global_first_comment_enabled: z.boolean(),
  global_first_comment_text: z.string(),
  created_at: z.string().datetime({ offset: true }),
  updated_at: z.string().datetime({ offset: true }),
});
export type UserPostingSettings = z.infer<typeof UserPostingSettingsSchema>;

/**
 * Map a stored row to the transport-neutral value. A missing row or
 * an unparseable one maps to all-off — the caller logs the failure
 * loudly; this mapper itself never throws.
 */
export function postingDefaultsFromRow(row: unknown): PostingDefaults {
  const parsed = UserPostingSettingsSchema.safeParse(row);
  if (!parsed.success) return POSTING_DEFAULTS_OFF;
  const r = parsed.data;
  return {
    captionStartEnabled: r.caption_start_enabled,
    captionStartText: r.caption_start_text,
    globalFirstCommentEnabled: r.global_first_comment_enabled,
    globalFirstCommentText: r.global_first_comment_text,
  };
}

/**
 * Save request body (camelCase) — the server never trusts the client
 * input alone; the route re-parses with this schema.
 */
export const SavePostingSettingsRequestSchema = PostingDefaultsSchema;
export type SavePostingSettingsRequest = z.infer<
  typeof SavePostingSettingsRequestSchema
>;
