import { z } from 'zod';

import { FacebookPageStatusSchema } from '@fbuploadpro/contracts';

/**
 * Pages resources.
 *
 * Sources: `GET …/pages` and `GET/PATCH …/pages/[pageId]` (responses
 * parsed server-side through the contracts `FacebookPageViewSchema` /
 * `ListFacebookPagesResponseSchema`), the discover/import routes,
 * plus fixtures in `tests/api/facebook-pages.test.ts`.
 */

/**
 * The client page-status enum IS the contracts enum, re-exported
 * (spec 280): the two drifted apart when spec 155 added the six
 * detail statuses to contracts only, and the stale client copy then
 * rejected whole list responses for workspaces with error pages.
 * Deriving it here keeps them identical by construction; the parity
 * test in `pages.test.ts` pins that.
 */
export { FacebookPageStatusSchema };
export type FacebookPageStatus = z.infer<typeof FacebookPageStatusSchema>;

/**
 * Pages list card queue counts, mirroring
 * `PageCardQueueCountsSchema` in @fbuploadpro/contracts: `posted`
 * is the all-time `published` total. Optional so payloads without
 * list counts still parse; the card renders zeros when absent.
 */
export const PageCardQueueCountsSchema = z.object({
  queued: z.number().int().nonnegative(),
  posted: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});
export type PageCardQueueCounts = z.infer<typeof PageCardQueueCountsSchema>;

export const FacebookPageViewSchema = z.object({
  id: z.string().uuid(),
  facebookAccountId: z.string().uuid(),
  // K11: mirrors the contracts view schema — nullable, so a detail
  // payload whose account row is missing (null) parses client-side
  // instead of failing the whole detail fetch as a parse error.
  accountDisplayName: z.string().nullable().optional(),
  accountPictureUrl: z.string().nullable().optional(),
  fbPageId: z.string().min(1),
  pageName: z.string().min(1),
  profilePictureUrl: z.string().nullable().optional(),
  category: z.string().nullable().optional(),
  timezone: z.string(),
  startingFollowers: z.number().int().nonnegative(),
  currentFollowers: z.number().int().nonnegative(),
  followersGained: z.number().int(),
  followersCount: z.number().int().nonnegative(),
  /** Last successful follower check (daily worker or page import); null when never checked. */
  followersUpdatedAt: z.string().nullable().optional(),
  status: FacebookPageStatusSchema,
  tasks: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
  rateLimitedAt: z.string().nullable().optional(),
  unmatchedPostTypes: z.array(z.string()).optional(),
  queueCounts: PageCardQueueCountsSchema.optional(),
  queueCountsError: z.boolean().optional(),
});
export type FacebookPageView = z.infer<typeof FacebookPageViewSchema>;

export const ListFacebookPagesResponseSchema = z.object({
  pages: z.array(FacebookPageViewSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive().optional(),
  limit: z.number().int().positive().optional(),
  totalPages: z.number().int().nonnegative().optional(),
  attentionTotal: z.number().int().nonnegative().optional(),
});
export type ListFacebookPagesResponse = z.infer<typeof ListFacebookPagesResponseSchema>;

/**
 * Spec 321: the four Schedule hub stats (the ADU hub's stats
 * shape, over `destinations`). All four are workspace-global
 * (spec 296 rule) — the stats endpoint takes no filter arguments.
 * `migrationMissing` is set when the `schedule_hub_stats` RPC does
 * not exist yet (migration not applied): the hub then renders zeros
 * instead of failing, the ADU migration-missing path.
 */
export const ScheduleHubStatsSchema = z.object({
  totalPages: z.number().int().nonnegative(),
  activePages: z.number().int().nonnegative(),
  followersGained: z.number().int().nonnegative(),
  totalFollowers: z.number().int().nonnegative(),
});
export type ScheduleHubStats = z.infer<typeof ScheduleHubStatsSchema>;

export const ScheduleHubStatsResponseSchema = z.object({
  stats: ScheduleHubStatsSchema,
  migrationMissing: z.boolean().optional(),
});
export type ScheduleHubStatsResponse = z.infer<
  typeof ScheduleHubStatsResponseSchema
>;

export const QueueStatusCountsSchema = z.object({
  queued: z.number().int().nonnegative(),
  publishing: z.number().int().nonnegative(),
  published: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});
export type QueueStatusCounts = z.infer<typeof QueueStatusCountsSchema>;

export const PageDetailResponseSchema = z.object({
  page: FacebookPageViewSchema,
  queueCounts: QueueStatusCountsSchema,
});
export type PageDetailResponse = z.infer<typeof PageDetailResponseSchema>;

export const UpdatePageResponseSchema = z.object({
  success: z.boolean(),
  page: FacebookPageViewSchema,
});
export type UpdatePageResponse = z.infer<typeof UpdatePageResponseSchema>;

export const DisconnectPageResponseSchema = z.object({
  success: z.boolean(),
  pageId: z.string().uuid(),
});
export type DisconnectPageResponse = z.infer<typeof DisconnectPageResponseSchema>;

/** Discover / import (add-page flow). */

export const DiscoveredPageSchema = z.object({
  fbPageId: z.string().min(1),
  pageName: z.string().min(1),
  profilePictureUrl: z.string().nullable().optional(),
  category: z.string().nullable().optional(),
  // Spec 346: null = unknown (Graph omitted followers_count);
  // absent in an old payload also reads as unknown, never 0.
  currentFollowers: z.number().int().nonnegative().nullable().default(null),
  followersCount: z.number().int().nonnegative().nullable().default(null),
  tasks: z.array(z.string()),
  isImported: z.boolean(),
});
export type DiscoveredPage = z.infer<typeof DiscoveredPageSchema>;

export const DiscoverPagesResponseSchema = z.object({
  accountId: z.string().uuid(),
  accountDisplayName: z.string(),
  pages: z.array(DiscoveredPageSchema),
  total: z.number().int().nonnegative(),
  // Mirrors the contracts DiscoverPagesResponseSchema (R14/K9):
  // the list is never silently partial. Payload `truncated` is
  // cap-only (500-page Graph cap hit — the modal's capped-list
  // text names the cap specifically); `partial` is a mid-list
  // Graph failure; `droppedCount` counts nodes the discover
  // filter removed. Defaults keep old payloads (and old tests)
  // parsing. NOTE: this payload `truncated` is NOT the helper's
  // either-cause flag — the discover route translates
  // truncationReason === 'page_limit' into it.
  truncated: z.boolean().default(false),
  partial: z.boolean().default(false),
  droppedCount: z.number().int().nonnegative().default(0),
});
export type DiscoverPagesResponse = z.infer<typeof DiscoverPagesResponseSchema>;

export const ImportPagesResponseSchema = z.object({
  success: z.boolean(),
  importedCount: z.number().int().nonnegative(),
  pages: z.array(
    z.object({
      id: z.string().uuid(),
      fbPageId: z.string(),
      pageName: z.string(),
    })
  ),
});
export type ImportPagesResponse = z.infer<typeof ImportPagesResponseSchema>;
