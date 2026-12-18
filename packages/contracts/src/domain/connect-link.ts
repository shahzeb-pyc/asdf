import { z } from 'zod';
import { PlatformSchema } from './database.js';

/**
 * Connect-link short codes + external reference (spec 326).
 *
 * Every Facebook magic connect link is a short code stored server-side
 * (table `connect_link_codes`, only the SHA-256 hash of the code is
 * stored). A link may carry an optional generic external reference —
 * an opaque caller-owned identifier (e.g. an ixBrowser Profile ID)
 * that is stamped onto the connected account so the caller can tell
 * which external profile connected it. Reference links do not expire;
 * they stay valid until replaced (generating a new link for the same
 * workspace + reference revokes the previous code) — the owner-approved
 * trade-off, since the link lives inside the external profile.
 */

/** Opaque external reference: URL-safe, 1–64 chars, no trimming games. */
export const ExternalReferenceSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/);
export type ExternalReference = z.infer<typeof ExternalReferenceSchema>;

/** Bulk generation cap per call (~1,492 links land in 3 calls). */
export const BULK_MAGIC_LINK_MAX_REFERENCES = 500;

/**
 * Body of `POST /api/tenant/[subdomain]/accounts/magic-link`.
 * The expected-account hints keep their audit-N5 bounds (non-empty,
 * ≤255 — malformed hints are a 400, never silently dropped). An absent
 * `externalReference` is today's normal 15-minute link, exactly.
 */
export const GenerateMagicLinkRequestSchema = z.object({
  expectedFbAccountId: z.string().trim().min(1).max(255).optional(),
  expectedDisplayName: z.string().trim().min(1).max(255).optional(),
  externalReference: ExternalReferenceSchema.optional(),
});
export type GenerateMagicLinkRequest = z.infer<
  typeof GenerateMagicLinkRequestSchema
>;

/**
 * Response of the single magic-link generation. Normal links keep the
 * exact pre-326 shape (string expiry, 900 seconds — the modal depends
 * on it). Reference links never expire, so both expiry fields are null
 * and the reference is echoed back.
 */
export const GenerateMagicLinkResponseSchema = z
  .object({
    success: z.boolean(),
    magicUrl: z.string().url(),
    expiresAt: z.string().datetime({ offset: true }).nullable(),
    expiresInSeconds: z.number().int().positive().nullable(),
    externalReference: ExternalReferenceSchema.nullable().optional(),
    /**
     * Spec 340: reference-link issuance reports whether it revoked the
     * previously active link for that reference. Normal links revoke
     * nothing and keep the pre-existing modal response shape.
     */
    revokedCount: z.number().int().min(0).max(1).optional(),
  })
  .refine(
    (response) =>
      response.externalReference
        ? response.revokedCount !== undefined
        : response.revokedCount === undefined,
    {
      message:
        'reference-link responses must report revokedCount; normal-link responses must not',
    }
  );
export type GenerateMagicLinkResponse = z.infer<
  typeof GenerateMagicLinkResponseSchema
>;

/**
 * Body of `POST /api/tenant/[subdomain]/accounts/magic-link/bulk`.
 * Duplicates inside one request are rejected: two codes for one
 * reference in a single batch would make "which link is live"
 * ambiguous, and issuance revokes the previous code per reference.
 */
export const BulkGenerateMagicLinksRequestSchema = z.object({
  references: z
    .array(ExternalReferenceSchema)
    .min(1)
    .max(BULK_MAGIC_LINK_MAX_REFERENCES)
    .refine((refs) => new Set(refs).size === refs.length, {
      message: 'references must not contain duplicates',
    }),
});
export type BulkGenerateMagicLinksRequest = z.infer<
  typeof BulkGenerateMagicLinksRequestSchema
>;

export const BulkGenerateMagicLinksResponseSchema = z.object({
  success: z.boolean(),
  /** Spec 340: previously active links revoked by this batch. */
  revokedCount: z.number().int().min(0).max(BULK_MAGIC_LINK_MAX_REFERENCES),
  links: z.array(
    z.object({
      externalReference: ExternalReferenceSchema,
      magicUrl: z.string().url(),
    })
  ),
});
export type BulkGenerateMagicLinksResponse = z.infer<
  typeof BulkGenerateMagicLinksResponseSchema
>;

/**
 * One `connect_link_codes` row as the forwarder's lookup consumes it
 * (snake-case, mirroring the table). The plaintext code is never
 * stored — `code_hash` is its SHA-256 hex. Invariant enforced by a
 * table CHECK and re-checked here: a reference code never expires
 * (`external_reference` set ⇔ `expires_at` null); a normal code always
 * expires and carries no reference.
 */
export const ConnectLinkCodeRowSchema = z
  .object({
    id: z.string().uuid(),
    code_hash: z.string().regex(/^[0-9a-f]{64}$/),
    workspace_id: z.string().uuid(),
    tenant_subdomain: z.string().min(1).max(50),
    user_id: z.string().uuid(),
    platform: PlatformSchema,
    external_reference: ExternalReferenceSchema.nullable(),
    expected_fb_account_id: z.string().min(1).max(255).nullable(),
    expected_display_name: z.string().min(1).max(255).nullable(),
    expires_at: z.string().datetime({ offset: true }).nullable(),
    revoked_at: z.string().datetime({ offset: true }).nullable(),
    created_at: z.string().datetime({ offset: true }),
    updated_at: z.string().datetime({ offset: true }),
  })
  .refine(
    (row) =>
      row.external_reference === null
        ? row.expires_at !== null
        : row.expires_at === null,
    {
      message:
        'reference codes must not expire and normal codes must carry an expiry',
    }
  );
export type ConnectLinkCodeRow = z.infer<typeof ConnectLinkCodeRowSchema>;

/**
 * One code to issue, as handed to the `issue_connect_link_codes` RPC
 * (jsonb array element). Same expiry invariant as the stored row.
 */
export const IssueConnectLinkCodeInputSchema = z
  .object({
    code_hash: z.string().regex(/^[0-9a-f]{64}$/),
    external_reference: ExternalReferenceSchema.nullable(),
    expected_fb_account_id: z.string().min(1).max(255).nullable(),
    expected_display_name: z.string().min(1).max(255).nullable(),
    expires_at: z.string().datetime({ offset: true }).nullable(),
  })
  .refine(
    (input) =>
      input.external_reference === null
        ? input.expires_at !== null
        : input.expires_at === null,
    {
      message:
        'reference codes must not expire and normal codes must carry an expiry',
    }
  );
export type IssueConnectLinkCodeInput = z.infer<
  typeof IssueConnectLinkCodeInputSchema
>;

/**
 * One row returned by `issue_connect_link_codes`. `revoked_count` is
 * captured from the replacement update inside the issuance transaction
 * (spec 340), so regeneration warnings report atomic truth rather than
 * a route-side pre-count that concurrent issuance could invalidate.
 * At most one previous active code can exist per reference.
 */
export const IssueConnectLinkCodeResultSchema = z.object({
  id: z.string().uuid(),
  external_reference: ExternalReferenceSchema.nullable(),
  revoked_count: z.number().int().min(0).max(1),
});
export type IssueConnectLinkCodeResult = z.infer<
  typeof IssueConnectLinkCodeResultSchema
>;
