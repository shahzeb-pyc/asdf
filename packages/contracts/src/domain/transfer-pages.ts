import { z } from 'zod';
import { DestinationSectionSchema } from './database.js';

/**
 * Transfer pages to another connected account (spec 350).
 *
 * A page (external Facebook Page ID) moves between connected accounts
 * inside one workspace by updating its existing `destinations` rows
 * in place — every section copy (schedule/adu/mirror) together — so
 * queues, posting times, ADU automation, mirrors and follower history
 * survive. The move itself is one Postgres RPC transaction per page
 * (`transfer_destination_page`); Graph verification of the target
 * account happens in the web layer before the RPC is called.
 */

/** Bulk transfer cap per request: fail loud above it, never partial-silent. */
export const TRANSFER_PAGES_BULK_MAX_PAGES = 500;

/**
 * Per-page outcome. `transferred` and `already_on_target` are the
 * success-shaped results (the latter makes retries safe); every other
 * code means nothing moved for that page, with the reason named.
 */
export const TransferPageReasonSchema = z.enum([
  'transferred',
  'already_on_target',
  'not_on_target_account',
  'no_page_token',
  'insufficient_tasks',
  'conflict_existing_copy',
  'publishing_in_flight',
  'cap_reached',
  'verification_incomplete',
]);
export type TransferPageReason = z.infer<typeof TransferPageReasonSchema>;

/** Client-generated idempotency key: one per user-confirmed request. */
export const TransferIdempotencyKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{8,128}$/);

/** Body of `POST /api/tenant/[subdomain]/pages/[pageId]/transfer`. */
export const TransferPageRequestSchema = z.object({
  targetAccountId: z.string().uuid(),
  idempotencyKey: TransferIdempotencyKeySchema,
});
export type TransferPageRequest = z.infer<typeof TransferPageRequestSchema>;

/** Body of `POST /api/tenant/[subdomain]/accounts/[accountId]/transfer-pages`. */
export const TransferAccountPagesRequestSchema = z.object({
  targetAccountId: z.string().uuid(),
  idempotencyKey: TransferIdempotencyKeySchema,
});
export type TransferAccountPagesRequest = z.infer<
  typeof TransferAccountPagesRequestSchema
>;

/** One page's result, as the dialog renders it. */
export const TransferPageResultSchema = z.object({
  externalPageId: z.string().min(1).max(255),
  pageName: z.string().min(1).max(255),
  profilePictureUrl: z.string().nullable(),
  /** Sections whose copies now sit on the target account. */
  sections: z.array(DestinationSectionSchema),
  reason: TransferPageReasonSchema,
});
export type TransferPageResult = z.infer<typeof TransferPageResultSchema>;

/** Response of the single-page transfer route. */
export const TransferPageResponseSchema = z.object({
  success: z.boolean(),
  result: TransferPageResultSchema,
  targetAccountId: z.string().uuid(),
  targetAccountName: z.string().min(1).max(255),
});
export type TransferPageResponse = z.infer<typeof TransferPageResponseSchema>;

/** Response of the bulk account transfer route. */
export const TransferAccountPagesResponseSchema = z.object({
  success: z.boolean(),
  sourceAccountId: z.string().uuid(),
  targetAccountId: z.string().uuid(),
  targetAccountName: z.string().min(1).max(255),
  transferredCount: z.number().int().min(0).max(TRANSFER_PAGES_BULK_MAX_PAGES),
  totalCount: z.number().int().min(0).max(TRANSFER_PAGES_BULK_MAX_PAGES),
  results: z.array(TransferPageResultSchema).max(TRANSFER_PAGES_BULK_MAX_PAGES),
});
export type TransferAccountPagesResponse = z.infer<
  typeof TransferAccountPagesResponseSchema
>;

/**
 * Graph-verified page facts handed to the `transfer_destination_page`
 * RPC. The page access token arrives already encrypted by the web
 * layer (same `encryptToken` mechanism as page import); the RPC never
 * sees a plaintext token. `currentFollowers` is null when Graph did
 * not report a number — unknown stays unknown (spec 347), the stored
 * value is left alone.
 */
export const TransferDestinationPageInputSchema = z.object({
  encryptedPageToken: z.string().min(1),
  pageName: z.string().min(1).max(255),
  avatarUrl: z.string().nullable(),
  /**
   * True when Graph returned a picture object (url, or silhouette →
   * avatarUrl null): the stored avatar is replaced. False when Graph
   * omitted the picture entirely: the stored avatar is left alone.
   */
  refreshAvatar: z.boolean(),
  category: z.string().max(255).nullable(),
  tasks: z.array(z.string().min(1).max(64)).max(32),
  currentFollowers: z.number().int().nonnegative().nullable(),
});
export type TransferDestinationPageInput = z.infer<
  typeof TransferDestinationPageInputSchema
>;

/**
 * One row returned by `transfer_destination_page`. The RPC decides
 * `transferred` / `already_on_target` / `conflict_existing_copy` /
 * `publishing_in_flight` atomically under row locks; the remaining
 * reason codes are decided in the web layer before the RPC runs.
 */
export const TransferDestinationPageResultSchema = z.object({
  reason: z.enum([
    'transferred',
    'already_on_target',
    'conflict_existing_copy',
    'publishing_in_flight',
    // Internal race outcomes the web layer maps to HTTP/result codes;
    // never rendered to the user as-is.
    'not_found',
    'target_not_active',
  ]),
  /** Destination row IDs that moved (empty unless transferred). */
  destination_ids: z.array(z.string().uuid()),
  /** Sections present for the page after the call. */
  sections: z.array(DestinationSectionSchema),
});
export type TransferDestinationPageResult = z.infer<
  typeof TransferDestinationPageResultSchema
>;
