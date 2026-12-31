import { z } from 'zod';
import {
  PublishRecheckSchema,
  type PublishRecheck,
} from '../publishing/publish-recheck.js';

export interface DatabaseUserRow {
  id: string;
  email: string;
  name: string | null;
  role: 'user' | 'seller' | 'admin';
  status: 'active' | 'suspended';
  phone: string | null;
  normalized_email: string | null;
  created_at: string;
  updated_at: string;
}

export interface DatabaseWorkspaceRow {
  id: string;
  owner_id: string;
  name: string;
  subdomain: string;
  created_at: string;
  updated_at: string;
}

/**
 * Spec 326: one connect-link short code. Only the SHA-256 hash of the
 * code is stored — a database read never yields a usable bearer link.
 * A reference code never expires (external_reference set, expires_at
 * null) and is revoked when replaced; a normal code expires in 15
 * minutes and carries no reference.
 */
export interface DatabaseConnectLinkCodeRow {
  id: string;
  code_hash: string;
  workspace_id: string;
  tenant_subdomain: string;
  user_id: string;
  platform: Platform;
  external_reference: string | null;
  expected_fb_account_id: string | null;
  expected_display_name: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Spec 357: one posting-defaults row per workspace. Text pools are
 *  jsonb string arrays; the image pool is a jsonb array of
 *  {media_item_id, url, thumbnail_url} snapshots. */
export interface DatabaseWorkspacePostingSettingsRow {
  workspace_id: string;
  caption_start_enabled: boolean;
  caption_start_texts: string[];
  first_comment_enabled: boolean;
  first_comment_texts: string[];
  first_comment_images: Array<{
    media_item_id: string;
    url: string;
    thumbnail_url: string | null;
  }>;
  created_at: string;
  updated_at: string;
}

export interface DatabaseMediaFolderRow {
  id: string;
  user_id: string;
  workspace_id: string | null;
  name: string;
  parent_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface DatabaseMediaItemRow {
  id: string;
  user_id: string;
  workspace_id: string | null;
  folder_id: string | null;
  name: string;
  file_size: number;
  mime_type: string;
  media_type: 'video' | 'image' | 'text';
  storage_key: string;
  url: string;
  thumbnail_key: string | null;
  thumbnail_url: string | null;
  duration_seconds: number | null;
  aspect_ratio: string;
  caption_text: string | null;
  created_at: string;
  updated_at: string;
}

/** Platforms supported by the unified schema (spec 119 §4.1, spec 120). */
export const PlatformSchema = z.enum([
  'facebook',
  'instagram',
  'threads',
  'youtube',
  'x',
  'tiktok',
]);

export type Platform = z.infer<typeof PlatformSchema>;

export interface DatabasePlatformCredentialsRow {
  id: string;
  workspace_id: string;
  platform: Platform;
  client_id: string;
  encrypted_client_secret: string;
  status: 'unverified' | 'valid' | 'invalid';
  last_tested_at: string | null;
  /** Meta app display name, fetched from the Graph API at connect time (migration 20261102032000). NULL until first verification. */
  app_name: string | null;
  /** Unified Login configuration ID (migration 20261102150000). NULL for
   * pre-Unified rows, which have no configuration. Not a secret. */
  config_id: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Runtime schema for a `social_accounts` row (migration
 * 20261022120000 §4b). Snake-case keys mirror the real table exactly:
 * `scopes` is TEXT[] (nullable), `metadata` is JSONB NOT NULL, and
 * `status` uses the unified account vocabulary
 * ('active' | 'expired' | 'revoked' | 'error' | 'disconnected').
 * A disconnected row (spec 248) carries a NULL access token: the
 * disconnect strip NULLs both tokens and the expiry, so
 * `encrypted_access_token` is nullable here.
 */
export const DatabaseSocialAccountRowSchema = z
  .object({
    id: z.string().uuid(),
    workspace_id: z.string().uuid(),
    platform: PlatformSchema,
    external_account_id: z.string().min(1).max(255),
    display_name: z.string().min(1).max(255),
    avatar_url: z.string().nullable(),
    encrypted_access_token: z.string().min(1).nullable(),
    encrypted_refresh_token: z.string().nullable(),
    token_expires_at: z.string().datetime({ offset: true }).nullable(),
    scopes: z.array(z.string()).nullable(),
    status: z.enum(['active', 'expired', 'revoked', 'error', 'disconnected']),
    metadata: z.record(z.unknown()),
    /**
     * Spec 326: external reference stamped by a reference connect link
     * (null = never connected through one). Optional so row parses keep
     * working against a database where the migration has not landed
     * yet; validated whenever present.
     */
    external_reference: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/)
      .nullable()
      .optional(),
    created_at: z.string().datetime({ offset: true }),
    updated_at: z.string().datetime({ offset: true }),
  })
  // Boundary correction (spec 139 B15): real PostgREST rows carry
  // columns these schemas do not model (e.g. the refresh-lease pair
  // added by migration 20261022130000). Passing unknown keys through —
  // instead of silently stripping them — keeps a validated row
  // faithful to the database row; every modelled field above keeps
  // its full validation. The same correction is applied to the
  // destination and unified queue-item row schemas below.
  .passthrough();

export type DatabaseSocialAccountRow = z.infer<typeof DatabaseSocialAccountRowSchema>;

/**
 * Typed view over a `destinations.metadata` JSONB bag. The bag stays
 * open — platforms keep their own keys in it (e.g. the TikTok/YouTube
 * `providerAccountId` the Post-for-Me publishers read) — so unknown
 * keys pass through untouched; the keys modelled here are validated.
 *
 * `account_type` is the provider-reported account type of the
 * destination's account (Instagram: 'BUSINESS' / 'MEDIA_CREATOR' /
 * 'CREATOR', exactly as the Instagram API reports it). The Instagram
 * connect flow persists it at connect time; the worker's Instagram
 * publisher reads it for the Business-only story gate, and the web
 * destination detail surfaces it so the composer can offer Stories
 * only to known-Business destinations (spec 132 §4.1). A destination
 * connected before this field existed carries no `account_type` —
 * readers must treat that as "unknown", never guess a type.
 */
export const DatabaseDestinationMetadataSchema = z
  .object({
    account_type: z.string().min(1).max(64).optional(),
    /**
     * When the destination was last marked `rate_limited` (written by
     * the settle RPC on every rate_limited marking, migration
     * 20261102160000). The 3-day reactivation clock reads this, with
     * `updated_at` as the legacy-only fallback for rows marked before
     * the anchor existed. Cleared on manual resume to `active`.
     */
    rate_limited_at: z.string().datetime({ offset: true }).optional(),
  })
  .passthrough();

export type DatabaseDestinationMetadata = z.infer<
  typeof DatabaseDestinationMetadataSchema
>;

/**
 * The destination's provider-reported account type from its metadata,
 * or null when the metadata carries none (unknown — never guessed).
 * Malformed metadata also yields null here; row-level validation
 * (DatabaseDestinationRowSchema) is the loud boundary.
 */
export function destinationAccountTypeFromMetadata(
  metadata: unknown
): string | null {
  const parsed = DatabaseDestinationMetadataSchema.safeParse(metadata);
  if (!parsed.success) return null;
  return parsed.data.account_type ?? null;
}

/**
 * The section (feature) a destination row belongs to (spec 174).
 * One table, one row per section: a page imported into two features
 * has two rows carrying different sections. Required on every row from
 * PR 1A; a row created by old code in the deploy window carries NULL
 * in the database and fails the row schema loudly (stated trade-off —
 * caught by the Phase 4 straggler backfill and the daily check).
 * Publish Now has no section (spec 180): it persists nothing, so
 * there is no 'publish_now' destination row anymore.
 */
export const DestinationSectionSchema = z.enum([
  'schedule',
  'adu',
  'mirror',
]);

export type Section = z.infer<typeof DestinationSectionSchema>;

/**
 * Runtime schema for a `destinations` row (migration
 * 20261022120000 §4c). `rate_usage_pct` is SMALLINT with a 0–100 CHECK,
 * `timezone` is VARCHAR(50), and `encrypted_destination_token` is the
 * only nullable token column.
 */
export const DatabaseDestinationRowSchema = z
  .object({
    id: z.string().uuid(),
    workspace_id: z.string().uuid(),
    account_id: z.string().uuid(),
    platform: PlatformSchema,
    external_destination_id: z.string().min(1).max(255),
    section: DestinationSectionSchema,
    name: z.string().min(1).max(255),
    handle: z.string().max(255).nullable(),
    avatar_url: z.string().nullable(),
    timezone: z.string().min(1).max(50),
    status: z.enum(['active', 'rate_limited', 'disconnected', 'error']),
    encrypted_destination_token: z.string().nullable(),
    rate_usage_pct: z.number().int().min(0).max(100),
    metadata: DatabaseDestinationMetadataSchema,
    created_at: z.string().datetime({ offset: true }),
    updated_at: z.string().datetime({ offset: true }),
  })
  // Boundary correction (spec 139 B15): `.passthrough()` — see the
  // social_accounts schema above. In particular a real destination
  // row carrying platform data (e.g. a `platform_options` record with
  // platform keys such as a TikTok `soundId`) must not lose that data
  // to unknown-key stripping at the worker trust boundary.
  .passthrough();

export type DatabaseDestinationRow = z.infer<typeof DatabaseDestinationRowSchema>;

export interface DatabasePostingSlotRow {
  id: string;
  destination_id: string;
  /** Format coverage, carried verbatim from the pre-unification slot table. */
  kind: string[];
  time_of_day: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

/**
 * One ordered photo of a carousel queue item (`queue_item_media`,
 * spec 323 §3). Post-owned bytes, exactly like a single-media
 * post's primary media: library photos are copied at enqueue,
 * staged uploads adopted, and there is deliberately NO
 * `media_items` FK — a library delete can never break a queued
 * carousel. `position` is the publish order (0-based, unique per
 * item).
 */
export const DatabaseQueueItemMediaRowSchema = z.object({
  id: z.string().uuid(),
  queue_item_id: z.string().uuid(),
  position: z.number().int().nonnegative(),
  media_url: z.string().min(1),
  media_storage_key: z.string().max(500).nullable(),
  thumbnail_url: z.string().nullable(),
  created_at: z.string().datetime({ offset: true }),
});

export type DatabaseQueueItemMediaRow = z.infer<
  typeof DatabaseQueueItemMediaRowSchema
>;

/**
 * Runtime schema for a unified `queue_items` row (migration
 * 20261022120000 §4e). Snake-case keys mirror the real table exactly.
 * Note the drift this guards: the unified status vocabulary has NO
 * 'skipped' (legacy 'skipped' backfilled to 'cancelled'), `kind` has
 * NO 'reel' (reels are kind 'video' with platform_format 'reel'), and
 * the error columns are TEXT, not numeric.
 */
export const DatabaseUnifiedQueueItemRowSchema = z
  .object({
    id: z.string().uuid(),
    workspace_id: z.string().uuid(),
    destination_id: z.string().uuid(),
    // Boundary correction (spec 139 B15): the queue item's FK to the
    // workspace's platform credentials row is NULLABLE — managed
    // platforms (Post-for-Me YouTube/TikTok) and global-app platforms
    // (X) hold no per-workspace credentials row, so a real row
    // legitimately carries NULL here. Optional because claim/load
    // projections may omit the column entirely.
    platform_credentials_id: z.string().uuid().nullable().optional(),
    platform: PlatformSchema,
    kind: z.enum(['text', 'image', 'video', 'story', 'carousel']),
    platform_format: z.string().max(50).nullable(),
    caption: z.string(),
    title: z.string().nullable(),
    first_comment: z.string().nullable(),
    media_item_id: z.string().uuid().nullable(),
    media_url: z.string().nullable(),
    media_storage_key: z.string().max(500).nullable(),
    link_url: z.string().nullable(),
    // A free-form record on purpose: platform keys the contracts do
    // not model (e.g. a TikTok `soundId`) pass through untouched —
    // per-platform strictness lives in the per-platform options
    // schemas, not in this row boundary.
    platform_options: z.record(z.unknown()),
    // Boundary correction (2026-11-02, stuck-post root cause):
    // the column has been NULLABLE since 20261027130000
    // (ALTER COLUMN scheduled_time DROP NOT NULL), and the
    // Facebook retry/deferred settle NULLs it — so a real row
    // legitimately carries NULL here, and requiring a string threw
    // ValidationError in the consumer before publishing.
    scheduled_time: z.string().datetime({ offset: true }).nullable(),
    slot_id: z.string().uuid().nullable(),
    status: z.enum(['queued', 'publishing', 'published', 'failed', 'cancelled']),
    claimed_at: z.string().datetime({ offset: true }).nullable(),
    retry_count: z.number().int().nonnegative(),
    max_retries: z.number().int().nonnegative(),
    error_code: z.string().nullable(),
    error_subcode: z.string().nullable(),
    error_message: z.string().nullable(),
    external_post_id: z.string().max(255).nullable(),
    external_comment_id: z.string().max(255).nullable(),
    // Spec 354: durable publish-attempt ownership. The consumer stamps
    // these via the `begin_publish_attempt` RPC immediately before the
    // platform publish call; settle clears them in every outcome. A
    // redelivery that finds a live marker from another attempt must
    // never republish (the previous attempt may have reached the
    // platform) — recovery terminally fails it loud instead. Optional
    // because rows loaded before the migration / by narrow projections
    // may omit the columns entirely.
    publish_attempt_id: z.string().uuid().nullable().optional(),
    publish_attempt_started_at: z
      .string()
      .datetime({ offset: true })
      .nullable()
      .optional(),
    // Spec 364: durable delayed-recheck marker (JSONB column). Set
    // atomically by the settle RPC when an outcome-unknown publish
    // could not be found on Facebook immediately; the publisher must
    // recheck after `notBefore`, immediately before any retry
    // publish. Null/absent on every item that never timed out (and
    // on rows loaded by projections predating the column). A
    // malformed marker fails this boundary validation loud — the
    // consumer never publishes from a row it cannot read, so a
    // corrupt marker can never become a blind republish.
    publish_recheck: PublishRecheckSchema.nullable().optional(),
    created_at: z.string().datetime({ offset: true }),
    updated_at: z.string().datetime({ offset: true }),
    // Spec 323: the ordered photo list of a carousel item,
    // attached by the worker consumer from `queue_item_media`
    // before publishing (the table is authoritative for what
    // publishes; the row's primary media fields mirror position
    // 0 for existing consumers). Absent on every other kind and
    // on rows loaded without the list — a carousel reaching the
    // publisher without it fails loud, never degrades to the
    // primary photo.
    carousel_media: z.array(DatabaseQueueItemMediaRowSchema).optional(),
    // Spec 357: the first-comment image picked at random from the
    // workspace pool, attached in-memory by the posting-defaults
    // transform before publishing. Never a DB column; absent/null
    // means the first comment is text-only (or absent).
    first_comment_image_url: z.string().url().nullable().optional(),
  })
  // Boundary correction (spec 139 B15): `.passthrough()` — see the
  // social_accounts schema above.
  .passthrough();

export type DatabaseUnifiedQueueItemRow = z.infer<typeof DatabaseUnifiedQueueItemRowSchema>;

/**
 * Spec 355: envelope returned by the `load_publish_context` RPC —
 * one round trip carrying every row the publish consumer used to
 * load sequentially (queue item, destination, social account,
 * carousel media, Facebook posting-defaults inputs).
 *
 * Rows travel RAW (records, not the row schemas above) on purpose:
 * the consumer boundary-validates each row with its row schema in
 * the original order (item → status/external-id guards →
 * destination → account → readiness → media), so a malformed
 * destination can never block the stored-external-id settle guard
 * or a skipped item. This schema validates the envelope shape
 * only; a malformed envelope fails loud at the consumer boundary.
 *
 * `destination` / `account` / `carousel_media` / posting-defaults
 * fields are only populated for a `publishing` item with no stored
 * external post id — the only shape that can reach them.
 * `posting_defaults_error` carries a settings-read failure caught
 * inside the RPC (spec 301: a defaults failure never blocks a
 * post; the consumer logs it loudly and publishes stored copy).
 */
const PublishContextRawRowSchema = z.record(z.unknown());

export const PublishContextSchema = z.object({
  item: PublishContextRawRowSchema.nullable(),
  destination: PublishContextRawRowSchema.nullable(),
  account: PublishContextRawRowSchema.nullable(),
  carousel_media: z.array(PublishContextRawRowSchema),
  posting_defaults: PublishContextRawRowSchema.nullable(),
  posting_defaults_error: z.string().nullable(),
});

export type PublishContext = z.infer<typeof PublishContextSchema>;

/**
 * Spec 355: envelope returned by the `settle_publish_outcome`
 * wrapper RPC — the settle result plus the best-effort follower
 * failures (unmatched-flag refresh, fb_status marker), which never
 * reopen the settle and are returned so the consumer logs them
 * loudly exactly as the separate calls did.
 */
export const SettlePublishOutcomeResultSchema = z.object({
  result: z.string(),
  refresh_error: z.string().nullable(),
  marker_error: z.string().nullable(),
});

export type SettlePublishOutcomeResult = z.infer<
  typeof SettlePublishOutcomeResultSchema
>;

export interface DatabaseUnifiedPublishLogRow {
  id: string;
  queue_item_id: string;
  destination_id: string;
  platform: Platform;
  attempt_no: number;
  result: 'success' | 'retry' | 'failure' | 'deferred';
  external_post_id: string | null;
  response_code: number | null;
  response_message: string | null;
  duration_ms: number | null;
  detail: Record<string, unknown> | null;
  created_at: string;
}

/**
 * What `claim_due_queue_items` returns (spec 211): the item id and its
 * destination id. The claimer (`apps/worker/src/claimer.ts`) reads
 * exactly `id`, and the claim-RPC parity rig (case c6) reads
 * `destination_id` to assert the per-destination headroom bound; the
 * consumers re-load the full item/account/destination rows before
 * publishing — the 29-column joined row the RPC used to return is gone
 * (migration 20261120134000). Keep this in step with that migration's
 * RETURNS TABLE; `Database.Functions` below records it as the return.
 */
export interface ClaimedUnifiedQueueItemRpcResult {
  id: string;
  destination_id: string;
}

/**
 * Arguments for `enqueue_carousel_queue_item` (spec 323 §3): one
 * RPC inserts the carousel queue item (queue_seq next, status
 * queued, primary media mirroring photo 0) and every
 * `queue_item_media` row in ONE transaction, returning the item
 * row — a claim can therefore never observe a carousel without
 * its photos. `p_media` is the ordered photo list (2–10 entries,
 * validated again inside the RPC).
 */
export interface EnqueueCarouselQueueItemArgs {
  p_workspace_id: string;
  p_destination_id: string;
  p_platform: Platform;
  p_caption: string;
  p_title: string | null;
  p_first_comment: string | null;
  p_link_url: string | null;
  p_platform_options: Record<string, unknown>;
  p_scheduled_time: string | null;
  p_slot_id: string | null;
  p_idempotency_key: string | null;
  p_media: Array<{
    media_url: string;
    media_storage_key: string | null;
    thumbnail_url: string | null;
  }>;
}

/**
 * Argument shapes for the unified-schema RPC overloads (spec 119 §4.2,
 * migrations 20261022120000 §6 + 20261022140000). `Database.Functions`
 * below records these signatures; production call sites (worker
 * claimer/consumers) call exactly them. The pre-unification overloads
 * were dropped with their tables in the Phase 7 migration
 * (20261024130000) and their argument types removed with them.
 */
export interface ClaimDueQueueItemsUnifiedArgs {
  p_platform: Platform;
  /**
   * Required in the real signature: `p_lane_kind_set TEXT[]` has NO
   * default in the migration (unlike p_limit / p_max_per_destination).
   * It is nullable — NULL (or an empty array) claims every kind.
   */
  p_lane_kind_set: string[] | null;
  p_limit?: number;
  p_max_per_destination?: number;
}

export interface SettleQueueItemOutcomeUnifiedArgs {
  p_queue_item_id: string;
  p_workspace_id: string;
  p_destination_id: string;
  /**
   * Settle vocabulary: `published` | `queued`/`retry` (a failed attempt;
   * the item's retry_count becomes p_retry_count) | `failed` |
   * `deferred` (spec 139, 2026-10-24: a deferral that is not the item's
   * fault — cap hit, platform-wide pause — the item returns to `queued`
   * and its retry_count is left UNCHANGED by the RPC, whatever
   * p_retry_count carries).
   */
  p_outcome_status: string;
  p_external_post_id?: string | null;
  p_external_comment_id?: string | null;
  p_retry_count?: number;
  p_retry_delay_seconds?: number;
  p_error_code?: string | null;
  p_error_subcode?: string | null;
  p_error_message?: string | null;
  p_comment_warning?: string | null;
  p_target_destination_status?: string | null;
  p_target_account_status?: string | null;
  p_rate_usage_pct?: number | null;
  /**
   * Platform session state persisted to `publish_logs.detail`
   * (PublishOutcome.detail). Optional: a parallel migration adds the
   * `p_detail` parameter with a NULL default, so passing it is safe
   * against both the current and the extended RPC.
   */
  p_detail?: Record<string, unknown> | null;
  /**
   * Spec 358: consumer-measured publish duration in milliseconds
   * (attempt acquire -> publish outcome), written to
   * `publish_logs.duration_ms` by the settle RPC. Null/omitted when
   * no publish ran (defer, DLQ, stored-id guard) — honest unknown,
   * never a fabricated zero. The RPC parameter defaults NULL, so
   * omitting it is safe against both signatures.
   */
  p_duration_ms?: number | null;
  /**
   * Spec 364: delayed-recheck marker persisted atomically with a
   * retry/deferred settle (`queue_items.publish_recheck`). Omitted/
   * null clears any stored marker; published/failed settles clear it
   * in the RPC regardless. The RPC parameter defaults NULL, and
   * callers only send it when arming/preserving a marker, so normal
   * settles are unaffected during the deploy window.
   */
  p_publish_recheck?: PublishRecheck | null;
}

export interface RecoverStuckPublishingItemsUnifiedArgs {
  p_platform: Platform;
  p_timeout_minutes?: number;
}

/** Spec 326: one code element of the `issue_connect_link_codes` RPC. */
export interface IssueConnectLinkCodeRpcInput {
  code_hash: string;
  external_reference: string | null;
  expected_fb_account_id: string | null;
  expected_display_name: string | null;
  expires_at: string | null;
}

export interface IssueConnectLinkCodesArgs {
  p_workspace_id: string;
  p_tenant_subdomain: string;
  p_user_id: string;
  p_platform: Platform;
  p_codes: IssueConnectLinkCodeRpcInput[];
}

export interface IssueConnectLinkCodesResult {
  id: string;
  external_reference: string | null;
  /** Spec 340: previous active codes revoked for this issued code. */
  revoked_count: number;
}

export interface StampSocialAccountExternalReferenceArgs {
  p_workspace_id: string;
  p_platform: Platform;
  p_account_id: string;
  p_external_reference: string;
}

/**
 * Generic Supabase Database type mapping for type-safe SupabaseClient<Database>
 */
export interface Database {
  public: {
    Tables: {
      users: {
        Row: DatabaseUserRow;
        Insert: Partial<DatabaseUserRow> & { email: string };
        Update: Partial<DatabaseUserRow>;
      };
      workspaces: {
        Row: DatabaseWorkspaceRow;
        Insert: Partial<DatabaseWorkspaceRow> & { owner_id: string; name: string; subdomain: string };
        Update: Partial<DatabaseWorkspaceRow>;
      };
      workspace_posting_settings: {
        Row: DatabaseWorkspacePostingSettingsRow;
        Insert: Partial<DatabaseWorkspacePostingSettingsRow> & {
          workspace_id: string;
        };
        Update: Partial<DatabaseWorkspacePostingSettingsRow>;
      };
      connect_link_codes: {
        Row: DatabaseConnectLinkCodeRow;
        Insert: Partial<DatabaseConnectLinkCodeRow> & {
          code_hash: string;
          workspace_id: string;
          tenant_subdomain: string;
          user_id: string;
          platform: Platform;
        };
        Update: Partial<DatabaseConnectLinkCodeRow>;
      };
      media_folders: {
        Row: DatabaseMediaFolderRow;
        Insert: Partial<DatabaseMediaFolderRow> & { user_id: string; workspace_id?: string; name: string };
        Update: Partial<DatabaseMediaFolderRow>;
      };
      media_items: {
        Row: DatabaseMediaItemRow;
        Insert: Partial<DatabaseMediaItemRow> & {
          user_id: string;
          workspace_id?: string;
          name: string;
          file_size: number;
          mime_type: string;
          media_type: 'video' | 'image' | 'text';
          storage_key: string;
          url: string;
        };
        Update: Partial<DatabaseMediaItemRow>;
      };
      platform_credentials: {
        Row: DatabasePlatformCredentialsRow;
        Insert: Partial<DatabasePlatformCredentialsRow> & {
          workspace_id: string;
          platform: Platform;
          client_id: string;
          encrypted_client_secret: string;
        };
        Update: Partial<DatabasePlatformCredentialsRow>;
      };
      social_accounts: {
        Row: DatabaseSocialAccountRow;
        Insert: Partial<DatabaseSocialAccountRow> & {
          workspace_id: string;
          platform: Platform;
          external_account_id: string;
          display_name: string;
          encrypted_access_token: string;
        };
        Update: Partial<DatabaseSocialAccountRow>;
      };
      destinations: {
        Row: DatabaseDestinationRow;
        Insert: Partial<DatabaseDestinationRow> & {
          workspace_id: string;
          account_id: string;
          platform: Platform;
          external_destination_id: string;
          section: Section;
          name: string;
        };
        Update: Partial<DatabaseDestinationRow>;
      };
      posting_slots: {
        Row: DatabasePostingSlotRow;
        Insert: Partial<DatabasePostingSlotRow> & {
          destination_id: string;
          time_of_day: string;
        };
        Update: Partial<DatabasePostingSlotRow>;
      };
      queue_items: {
        Row: DatabaseUnifiedQueueItemRow;
        Insert: Partial<DatabaseUnifiedQueueItemRow> & {
          workspace_id: string;
          destination_id: string;
          platform: Platform;
          kind: DatabaseUnifiedQueueItemRow['kind'];
          scheduled_time: string;
        };
        Update: Partial<DatabaseUnifiedQueueItemRow>;
      };
      queue_item_media: {
        Row: DatabaseQueueItemMediaRow;
        Insert: Partial<DatabaseQueueItemMediaRow> & {
          queue_item_id: string;
          position: number;
          media_url: string;
        };
        Update: Partial<DatabaseQueueItemMediaRow>;
      };
      publish_logs: {
        Row: DatabaseUnifiedPublishLogRow;
        Insert: Partial<DatabaseUnifiedPublishLogRow> & {
          queue_item_id: string;
          destination_id: string;
          platform: Platform;
          result: DatabaseUnifiedPublishLogRow['result'];
        };
        Update: Partial<DatabaseUnifiedPublishLogRow>;
      };
    };
    Functions: {
      claim_due_queue_items: {
        Args: ClaimDueQueueItemsUnifiedArgs;
        Returns: ClaimedUnifiedQueueItemRpcResult[];
      };
      enqueue_carousel_queue_item: {
        Args: EnqueueCarouselQueueItemArgs;
        Returns: DatabaseUnifiedQueueItemRow;
      };
      settle_queue_item_outcome: {
        Args: SettleQueueItemOutcomeUnifiedArgs;
        Returns: void;
      };
      recover_stuck_publishing_items: {
        Args: RecoverStuckPublishingItemsUnifiedArgs;
        Returns: number;
      };
      issue_connect_link_codes: {
        Args: IssueConnectLinkCodesArgs;
        Returns: IssueConnectLinkCodesResult[];
      };
      stamp_social_account_external_reference: {
        Args: StampSocialAccountExternalReferenceArgs;
        Returns: boolean;
      };
    };
  };
}

export interface DatabaseClient {
  query<T = unknown>(text: string, params?: unknown[]): Promise<T[]>;
  queryOne<T = unknown>(text: string, params?: unknown[]): Promise<T | null>;
  withTransaction?<T>(callback: (client: any) => Promise<T>): Promise<T>;
  close?(): Promise<void>;
}
