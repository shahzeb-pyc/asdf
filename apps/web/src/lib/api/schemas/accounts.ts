import { z } from 'zod';
import { PlatformSchema } from './common';

/**
 * Accounts resources.
 *
 * Sources: `GET /api/tenant/[subdomain]/accounts` (response parsed
 * server-side through the contracts `ListFacebookAccountsResponseSchema`),
 * `DELETE …/accounts/[accountId]`, `GET …/accounts/social`,
 * `POST …/accounts/magic-link`, plus the API test fixtures in
 * `tests/api/facebook-pages.test.ts` / `multi-account-oauth.test.ts`.
 *
 * Passthrough choices: none. Every nested object here
 * (`totalConnectedPages`, `destinations`) is rendered by the UI, so all of
 * them are strict.
 */

export const FacebookAccountStatusSchema = z.enum(['active', 'disconnected', 'expired']);
export type FacebookAccountStatus = z.infer<typeof FacebookAccountStatusSchema>;

export const FacebookAccountLinkedPageSchema = z.object({
  id: z.string().uuid(),
  pageName: z.string().min(1),
  profilePictureUrl: z.string().nullable().optional(),
});
export type FacebookAccountLinkedPage = z.infer<typeof FacebookAccountLinkedPageSchema>;

export const FacebookAccountViewSchema = z.object({
  id: z.string().uuid(),
  fbAccountId: z.string().min(1),
  displayName: z.string().min(1),
  profilePictureUrl: z.string().nullable().optional(),
  gender: z.string().nullable().optional(),
  accountLink: z.string().nullable().optional(),
  status: FacebookAccountStatusSchema,
  tokenExpiresAt: z.string().nullable().optional(),
  // Spec 326: external reference stamped by a reference connect link
  // (null = never connected through one). API-only; not shown on the
  // card. Optional so pre-326 payloads still parse.
  externalReference: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .nullable()
    .optional(),
  // Spec 344: DISTINCT pages across every section (same page in
  // several sections counts once) — disconnect warning only;
  // section surfaces use their per-section count.
  totalConnectedPagesCount: z.number().int().nonnegative(),
  // Spec 342: Schedule-section-only linked count (optional for old payloads).
  scheduleConnectedPagesCount: z.number().int().nonnegative().optional(),
  // Spec 344: Auto Repost (mirror)-section-only linked count.
  mirrorConnectedPagesCount: z.number().int().nonnegative().optional(),
  totalConnectedPages: z.array(FacebookAccountLinkedPageSchema).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type FacebookAccountView = z.infer<typeof FacebookAccountViewSchema>;

export const ListFacebookAccountsResponseSchema = z.object({
  accounts: z.array(FacebookAccountViewSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive().optional(),
  limit: z.number().int().positive().optional(),
  totalPages: z.number().int().nonnegative().optional(),
  healthCounts: z
    .object({
      connected: z.number().int().nonnegative(),
      expired: z.number().int().nonnegative(),
      error: z.number().int().nonnegative(),
    })
    .optional(),
});
export type ListFacebookAccountsResponse = z.infer<
  typeof ListFacebookAccountsResponseSchema
>;

export const DisconnectAccountResponseSchema = z.object({
  success: z.boolean(),
  accountId: z.string().uuid(),
  // Pages whose section copies were disconnected + stripped with the
  // account (spec 174 2A: the account row is retained as a
  // disconnected record, never deleted, and every section's copy
  // becomes a disconnected stub — identity, followers and section
  // kept, all working data removed).
  disconnectedPagesCount: z.number().int().nonnegative(),
  // Whether the Facebook-side authorization was actually revoked.
  // Informational only: local removal is complete regardless —
  // false never requires any action in Facebook Settings.
  facebookRevoked: z.boolean(),
});
export type DisconnectAccountResponse = z.infer<typeof DisconnectAccountResponseSchema>;

/** Unified cross-platform account list (spec 123's social accounts). */

export const SocialDestinationViewSchema = z.object({
  id: z.string(),
  externalDestinationId: z.string(),
  name: z.string(),
  handle: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  timezone: z.string(),
  status: z.string(),
  /** Which section this copy belongs to (spec 174): 'schedule' | 'adu' | 'mirror'; null = created before the section label, belongs to no section. */
  section: z.string().nullable(),
  /** Provider-reported account type (destinations.metadata `account_type`); null = unknown, never guessed. */
  accountType: z.string().nullable(),
});
export type SocialDestinationView = z.infer<typeof SocialDestinationViewSchema>;

export const SocialAccountViewSchema = z.object({
  id: z.string(),
  platform: PlatformSchema,
  externalAccountId: z.string(),
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
  status: z.string(),
  tokenExpiresAt: z.string().nullable(),
  destinations: z.array(SocialDestinationViewSchema),
});
export type SocialAccountView = z.infer<typeof SocialAccountViewSchema>;

export const ListSocialAccountsResponseSchema = z.object({
  accounts: z.array(SocialAccountViewSchema),
});
export type ListSocialAccountsResponse = z.infer<typeof ListSocialAccountsResponseSchema>;

export const MagicLinkResponseSchema = z.object({
  success: z.boolean(),
  magicUrl: z.string(),
  expiresAt: z.string(),
  expiresInSeconds: z.number(),
});
export type MagicLinkResponse = z.infer<typeof MagicLinkResponseSchema>;
