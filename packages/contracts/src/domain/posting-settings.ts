import { z } from 'zod';

/**
 * Per-workspace posting defaults (spec 357, replacing the
 * account-level spec 301 model) — one setting row per WORKSPACE.
 * Editing inside one workspace never affects another; every
 * workspace starts blank (no copy from the old account-level row).
 * Facebook only.
 *
 * Two settings, each with its own toggle:
 * 1. Caption start — one text picked at random from the workspace
 *    pool and prepended to every REEL caption posted via In-App
 *    Schedule and Auto Download/Upload.
 * 2. First comment — one comment posted on every Facebook post from
 *    In-App Schedule and Auto Download/Upload; when on, it takes
 *    priority over the per-post first comment. The comment carries
 *    text, one image, or both: the user selects POOLS of texts and
 *    images and each post picks one of each at random (Graph allows
 *    one attachment per comment).
 *
 * Both are applied at PUBLISH time (in-memory, at the two worker call
 * sites), never at queue time and never written back to any stored
 * caption/comment — so posts already queued pick up a setting changed
 * after queueing.
 */

/** Caption-start input cap: a prefix is short by nature, and 500
 *  keeps "start text alone exceeds 2,200" impossible by construction. */
export const CAPTION_START_MAX_LENGTH = 500;
/** First-comment cap: the same cap as the per-post first comment
 *  (`FIRST_COMMENT_MAX_LENGTH`). */
export const FIRST_COMMENT_MAX_LENGTH = 8000;
/** Pool cap, PER POOL (spec 359, owner order 2026-12-21): caption
 *  texts, comment texts, and comment images each hold at most 3,000
 *  entries per workspace. The single source of truth — the DB CHECKs
 *  mirror this number (migration 20261221190000) and the UI imports
 *  it; nothing else hard-codes the cap. The publish path never loads
 *  a full pool (SQL picks one entry), so a full pool costs the same
 *  per post as a small one. */
export const POSTING_POOL_MAX = 3000;

/**
 * A pool of alternative texts. Entries are non-blank, unique, and
 * individually capped; an empty pool means that element is off even
 * when its toggle is on.
 */
function postingTextPoolSchema(maxLength: number, label: string) {
  return z
    .array(
      z
        .string()
        .max(maxLength)
        .refine((text) => text.trim().length > 0, {
          message: `${label} cannot be blank.`,
        }),
    )
    .max(POSTING_POOL_MAX, {
      message: `The ${label.toLowerCase()} pool holds at most ${POSTING_POOL_MAX.toLocaleString('en-US')} texts. Remove some before saving.`,
    })
    .superRefine((pool, ctx) => {
      if (new Set(pool).size !== pool.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Each ${label.toLowerCase()} can be added only once.`,
        });
      }
    });
}

export const CaptionStartTextPoolSchema = postingTextPoolSchema(
  CAPTION_START_MAX_LENGTH,
  'Caption text',
);
export const FirstCommentTextPoolSchema = postingTextPoolSchema(
  FIRST_COMMENT_MAX_LENGTH,
  'Comment text',
);

/**
 * One image in the first-comment pool. `url`/`thumbnailUrl` are
 * SNAPSHOTS taken from the Media Library row at save time — a later
 * library delete must not silently break comments; the snapshot URL
 * is what Graph fetches as `attachment_url`.
 */
export const FirstCommentImageSchema = z.object({
  mediaItemId: z.string().uuid(),
  url: z.string().url(),
  thumbnailUrl: z.string().url().nullable(),
});
export type FirstCommentImage = z.infer<typeof FirstCommentImageSchema>;

export const FirstCommentImagePoolSchema = z
  .array(FirstCommentImageSchema)
  .max(POSTING_POOL_MAX, {
    message: `The comment images pool holds at most ${POSTING_POOL_MAX.toLocaleString('en-US')} images. Remove some before saving.`,
  })
  .superRefine((pool, ctx) => {
    const seen = new Set<string>();
    for (const image of pool) {
      if (seen.has(image.mediaItemId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Each image can be selected only once.',
        });
        return;
      }
      seen.add(image.mediaItemId);
    }
  });

/**
 * The setting values, transport-neutral (camelCase) — the shape the
 * worker helper and the web UI both work with.
 */
export const PostingDefaultsSchema = z.object({
  captionStartEnabled: z.boolean(),
  captionStartTexts: CaptionStartTextPoolSchema,
  firstCommentEnabled: z.boolean(),
  firstCommentTexts: FirstCommentTextPoolSchema,
  firstCommentImages: FirstCommentImagePoolSchema,
});
export type PostingDefaults = z.infer<typeof PostingDefaultsSchema>;

/** All off — the value for a workspace with no row (blank start). */
export const POSTING_DEFAULTS_OFF: PostingDefaults = {
  captionStartEnabled: false,
  captionStartTexts: [],
  firstCommentEnabled: false,
  firstCommentTexts: [],
  firstCommentImages: [],
};

/** The stored pool entry (snake_case), as kept in the jsonb column. */
export const StoredFirstCommentImageSchema = z.object({
  media_item_id: z.string().uuid(),
  url: z.string().url(),
  thumbnail_url: z.string().url().nullable(),
});

/** The stored row (snake_case), as read from
 *  `workspace_posting_settings`. */
export const WorkspacePostingSettingsSchema = z.object({
  workspace_id: z.string().uuid(),
  caption_start_enabled: z.boolean(),
  caption_start_texts: CaptionStartTextPoolSchema,
  first_comment_enabled: z.boolean(),
  first_comment_texts: FirstCommentTextPoolSchema,
  first_comment_images: z
    .array(StoredFirstCommentImageSchema)
    .max(POSTING_POOL_MAX),
  created_at: z.string().datetime({ offset: true }),
  updated_at: z.string().datetime({ offset: true }),
});
export type WorkspacePostingSettings = z.infer<
  typeof WorkspacePostingSettingsSchema
>;

/**
 * Map a stored row to the transport-neutral value. A missing row or
 * an unparseable one maps to all-off — the caller logs the failure
 * loudly; this mapper itself never throws.
 */
export function postingDefaultsFromRow(row: unknown): PostingDefaults {
  const parsed = WorkspacePostingSettingsSchema.safeParse(row);
  if (!parsed.success) return POSTING_DEFAULTS_OFF;
  const r = parsed.data;
  return {
    captionStartEnabled: r.caption_start_enabled,
    captionStartTexts: r.caption_start_texts,
    firstCommentEnabled: r.first_comment_enabled,
    firstCommentTexts: r.first_comment_texts,
    firstCommentImages: r.first_comment_images.map((image) => ({
      mediaItemId: image.media_item_id,
      url: image.url,
      thumbnailUrl: image.thumbnail_url,
    })),
  };
}

/**
 * Save request body (camelCase) — the server never trusts the client
 * input alone; the route re-parses with this schema, and the server
 * re-reads every pool image from the workspace's Media Library
 * (client-sent URLs are never stored as-is).
 */
export const SavePostingSettingsRequestSchema = PostingDefaultsSchema;
export type SavePostingSettingsRequest = z.infer<
  typeof SavePostingSettingsRequestSchema
>;
