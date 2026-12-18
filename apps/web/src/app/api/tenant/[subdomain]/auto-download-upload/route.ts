import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import {
  AduBulkCreateSchema,
  AduBulkItemSchema,
  AduCreateConfigSchema,
  generateDailyRandomTimes,
  resolveAduBulkItemSchedule,
  sanitizeSourceIdentity,
  validateAduBulkFixedTimes,
  type AduBulkItem,
  type AduSourcePlatform,
} from '@fbuploadpro/contracts';
import {
  aduContext,
  aduDestinationKeysForCap,
  ensureAduDestination,
  fetchAduAccountDiscoveredPages,
  registerAduConfigUsage,
  restoreDisconnectedAduDestination,
  wipeAduConfigData,
  aduMissingTable,
  aduRpcMissing,
  buildAduConfigViews,
  parseAduHubListRows,
  parseAduHubStatsRow,
  type AduHubConfigView,
  type AduDiscoveredGraphPage,
  type AduWipedConfigPreserved,
} from '@/lib/server/adu';
import {
  assertFeatureAddWithinCap,
  getEntitlement,
  type Entitlement,
} from '@/lib/billing/entitlement';
import { logServerError } from '@/lib/server-analytics';
import {
  getBillingAdminClient,
  subscriptionGateResponse,
} from '@/lib/billing/route-helpers';
import { statusFilterToValue } from '@/lib/adu-hub-helpers';

function statsFromRows(statsRows: unknown): {
  totalPages: number;
  activePages: number;
  followersGained: number;
  totalFollowers: number;
  errorPages: number;
} | null {
  // RPC names match the old in-memory stats exactly: totalFollowers
  // is the sum of current_followers, followersGained is the sum of the
  // net growth (current_followers minus starting_followers, floored at 0).
  // totalPages here is the total config count (misnamed, kept).
  // activePages counts status='active' in the same filtered set;
  // errorPages counts error-state configs in the search set ignoring
  // the status filter (spec 283) — both come from the stats RPC.
  // Null on a malformed row — the caller treats it as a stats failure.
  const parsed = parseAduHubStatsRow(statsRows);
  if (!parsed) return null;
  return {
    totalPages: parsed.total_count,
    activePages: parsed.active_pages,
    followersGained: parsed.net_gained_sum,
    totalFollowers: parsed.total_followers_sum,
    errorPages: parsed.error_pages,
  };
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ subdomain: string }> }
) {
  const { subdomain } = await params;
  const resolved = await aduContext(request, subdomain);
  if ('errorResponse' in resolved) return resolved.errorResponse;
  const { workspaceId, supabase } = resolved.context;
  // Search/status/sort/page are applied in the database by the
  // unified adu_hub_list / adu_hub_stats RPCs (20261113170000, F21):
  // one platform-parameterised pair for all three hubs, called here
  // with p_platform 'facebook'. The old code loaded every config for
  // the workspace and sliced one page in memory, which silently
  // truncated past PostgREST's 1,000-row limit. Only the 50 rows of
  // the requested page are ever built into views, and totals/stats
  // come from the database, not from a sliced array.
  const search = request.nextUrl.searchParams.get('q')?.trim() ?? '';
  const statusFilter = request.nextUrl.searchParams.get('status') ?? 'All Statuses';
  const sort = request.nextUrl.searchParams.get('sort') ?? 'Newest First';
  const page = Math.max(1, Number(request.nextUrl.searchParams.get('page') ?? '1') || 1);
  const pageSize = 50;
  // Spec 283: 'Error' is a group value (the 11 error statuses plus
  // sync errors), not a single config status — it passes straight
  // through to the RPCs as the group sentinel and never reaches
  // `statusFilterToValue`, which maps single labels only.
  const statusValue = statusFilter === 'Error' ? 'Error' : statusFilterToValue(statusFilter);
  // F6 (adu-opt-a): the client caches stats on a longer TTL than the
  // list, so it can ask for stats alone (`stats=only`) or skip them
  // on page turns (`stats=none`). Default (no param, or any other
  // value) is the current combined response, unchanged.
  const statsParam = request.nextUrl.searchParams.get('stats');
  if (statsParam === 'only') {
    const { data: statsRows, error: statsError } = await supabase.rpc('adu_hub_stats', {
      p_workspace_id: workspaceId,
      p_platform: 'facebook',
      p_search: search || null,
      p_status: statusValue,
    });
    if (statsError) {
      // A stats-only response cannot fall back to zeros silently —
      // the stats ARE the response. A missing RPC means the ADU
      // migrations have not been applied yet (same banner as the list
      // path); any other failure is a loud 500.
      if (aduRpcMissing(statsError)) {
        return NextResponse.json({
          stats: { totalPages: 0, activePages: 0, followersGained: 0, totalFollowers: 0, errorPages: 0 },
          migrationMissing: true,
        });
      }
      console.error(`ADU hub stats failed: code=${statsError.code ?? 'unknown'}`);
      return NextResponse.json({ error: 'Failed to load pages.' }, { status: 500 });
    }
    const stats = statsFromRows(statsRows);
    if (!stats) {
      console.error('ADU hub stats returned an invalid row');
      return NextResponse.json({ error: 'Failed to load pages.' }, { status: 500 });
    }
    return NextResponse.json({ stats });
  }
  // F2 (adu-opt-a): list + stats run concurrently instead of
  // sequentially — the same filtered scan, one trip saved per load.
  // `stats=none` skips the stats RPC entirely (the resolved stub
  // keeps the Promise.all shape; its result is never read).
  const [listResult, statsResult] = await Promise.all([
    supabase.rpc('adu_hub_list', {
      p_workspace_id: workspaceId,
      p_platform: 'facebook',
      p_search: search || null,
      p_status: statusValue,
      p_sort: sort,
      p_limit: pageSize,
      p_offset: (page - 1) * pageSize,
    }),
    statsParam === 'none'
      ? Promise.resolve({ data: null, error: null })
      : supabase.rpc('adu_hub_stats', {
          p_workspace_id: workspaceId,
          p_platform: 'facebook',
          p_search: search || null,
          p_status: statusValue,
        }),
  ]);
  const { data: rows, error } = listResult;
  if (error) {
    // 42P01 = ADU tables missing; 42883 / PGRST202 = the RPC itself
    // missing, which also means the ADU migrations have not been
    // applied yet. PGRST202 is the case PostgREST actually returns
    // for a missing RPC — without it, an unapplied migration renders
    // as a bare "Failed to load pages." with no migration banner.
    if (aduRpcMissing(error)) {
      return NextResponse.json({ configs: [], total: 0, page: 1, migrationMissing: true });
    }
    console.error(`ADU hub list failed: code=${error.code ?? 'unknown'}`);
    return NextResponse.json({ error: 'Failed to load pages.' }, { status: 500 });
  }
  // List rows are validated against the contracts schema at this
  // boundary (F21): a malformed row is a loud 500, never a wrong hub.
  const listRows = parseAduHubListRows(rows);
  if (!listRows) {
    console.error('ADU hub list returned an invalid row');
    return NextResponse.json({ error: 'Failed to load pages.' }, { status: 500 });
  }
  const total = listRows[0]?.total_count ?? 0;
  const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);
  // Hub views are slim (F7) and built in ONE batched call (F1): one
  // destinations lookup + one grouped-counts RPC for the whole page,
  // instead of 7 trips per config. Order is preserved.
  const views: AduHubConfigView[] = await buildAduConfigViews(
    supabase,
    listRows,
    { hub: true },
  );
  if (statsParam === 'none') {
    return NextResponse.json({ configs: views, total, page, totalPages });
  }
  const { data: statsRows, error: statsError } = statsResult;
  if (statsError) {
    console.error(`ADU hub stats failed: code=${statsError.code ?? 'unknown'}`);
  }
  // A failed stats RPC reads as zeros (the pre-existing behaviour:
  // the RPC returns no rows on error, so the sums fall back to 0).
  // Ignore any rows that arrive alongside the error — the stats are
  // untrusted once the call has failed. A malformed stats row is
  // treated the same way (logged, then zeros).
  const parsedStats = statsError ? null : statsFromRows(statsRows);
  if (!statsError && !parsedStats) {
    console.error('ADU hub stats returned an invalid row');
  }
  const stats = parsedStats
    ? { ...parsedStats, totalPages: total }
    : { totalPages: total, activePages: 0, followersGained: 0, totalFollowers: 0, errorPages: 0 };
  return NextResponse.json({
    configs: views,
    total,
    page,
    totalPages,
    stats,
  });
}

import type { SupabaseClient } from '@supabase/supabase-js';

interface AduRouteContext {
  workspaceId: string;
  supabase: SupabaseClient;
}

/**
 * A discovered page reference: a Facebook page id under one account,
 * as returned by the Pages picker's discover route. The server never
 * trusts a client-supplied page token — submit re-discovers the
 * account's pages and matches by fbPageId (see below), so a forged
 * reference cannot attach an arbitrary page to this workspace.
 */
const AduDiscoveredPageRefSchema = z.object({
  fbPageId: z.string().min(1).max(64),
  accountId: z.string().uuid(),
});

/**
 * Bulk/single items accept either an existing `destinationId` or a
 * `discovered` page reference — never both, never neither. The
 * contracts schemas cannot express the alternative (they require
 * `destinationId`), so the extension lives here at this route's
 * boundary; the shared schedule/timezone validation below still runs
 * on the contracts schemas over the resolved items.
 */
const AduBulkItemWithDiscoverySchema = AduBulkItemSchema.extend({
  destinationId: AduBulkItemSchema.shape.destinationId.optional(),
  discovered: AduDiscoveredPageRefSchema.optional(),
}).superRefine((item, ctx) => {
  if (Boolean(item.destinationId) === Boolean(item.discovered)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        'Each page needs either an existing destination or a discovered Facebook page.',
    });
  }
});

const AduBulkCreateWithDiscoverySchema = AduBulkCreateSchema.extend({
  items: z.array(AduBulkItemWithDiscoverySchema).min(1).max(1000),
});

// `AduCreateConfigSchema` is a ZodEffects (its fixed-times check is a
// `.superRefine`), so it has no `.extend`/`.shape` — unwrap the inner
// object first. Unwrapping drops the original refinement, so the
// fixed-times check is re-applied here verbatim (keep in sync with
// `AduCreateConfigSchema` in `packages/contracts/src/domain/adu.ts`).
const AduCreateConfigWithDiscoverySchema = AduCreateConfigSchema.innerType()
  .extend({
    destinationId: AduCreateConfigSchema.innerType().shape.destinationId.optional(),
    discovered: AduDiscoveredPageRefSchema.optional(),
  })
  .superRefine((item, ctx) => {
    if (item.scheduleType === 'fixed') {
      if (!item.postingTimes || item.postingTimes.length !== item.postsPerDay) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Fixed posting requires ${item.postsPerDay} posting times.`,
          path: ['postingTimes'],
        });
      }
    }
    if (Boolean(item.destinationId) === Boolean(item.discovered)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Each page needs either an existing destination or a discovered Facebook page.',
      });
    }
  });

type DiscoverFetchResult =
  | { ok: true; pages: AduDiscoveredGraphPage[] }
  | { ok: false; error: string };

/**
 * Resolves one discovered reference to a real destination id: the
 * account's pages are re-fetched server-side, the fbPageId must
 * match one of them, and the destinations row is ensured (upserted
 * with the encrypted per-page token) before any config is created.
 */
async function resolveDiscoveredPage(
  ctx: AduRouteContext,
  discovered: { fbPageId: string; accountId: string },
  fetchForAccount: (accountId: string) => Promise<DiscoverFetchResult>,
): Promise<{ ok: true; destinationId: string } | { ok: false; error: string }> {
  const fetched = await fetchForAccount(discovered.accountId);
  if (!fetched.ok) return { ok: false, error: fetched.error };
  const page = fetched.pages.find((p) => p.fbPageId === discovered.fbPageId);
  if (!page) {
    return {
      ok: false,
      error: 'That Facebook page was not found on this account.',
    };
  }
  const ensured = await ensureAduDestination(
    ctx.supabase,
    ctx.workspaceId,
    discovered.accountId,
    page,
  );
  if (!ensured.ok) return { ok: false, error: ensured.error };
  return { ok: true, destinationId: ensured.destinationId };
}

/**
 * Resolves discovered bulk items to real destination ids. One Graph
 * fetch per account, cached for the request. Items that fail to
 * resolve land in `failed` with the Facebook page id as their key.
 * The destinations upsert runs before the shared fixed-times
 * validation and cap gate (both operate on destination ids); a later
 * validation failure can leave an orphan destinations row behind,
 * which is benign: it is the same page record a Pages import would
 * have created.
 */
async function resolveDiscoveredBulkItems(
  ctx: AduRouteContext,
  items: Array<z.infer<typeof AduBulkItemWithDiscoverySchema>>,
): Promise<{
  resolved: AduBulkItem[];
  failed: Array<{ destinationId: string; error: string }>;
}> {
  const { workspaceId, supabase } = ctx;
  const pagesByAccount = new Map<string, Promise<DiscoverFetchResult>>();
  const fetchForAccount = (accountId: string) => {
    const cached = pagesByAccount.get(accountId);
    if (cached) return cached;
    const pending = fetchAduAccountDiscoveredPages(
      supabase,
      workspaceId,
      accountId,
    );
    pagesByAccount.set(accountId, pending);
    return pending;
  };
  const resolved: AduBulkItem[] = [];
  const failed: Array<{ destinationId: string; error: string }> = [];
  for (const item of items) {
    if (item.destinationId) {
      resolved.push({
        destinationId: item.destinationId,
        sourcePlatform: item.sourcePlatform,
        sourceUsername: item.sourceUsername,
        schedule: item.schedule,
      });
      continue;
    }
    // superRefine guarantees `discovered` is present here; the
    // guard below is belt and braces, never silent.
    if (!item.discovered) {
      failed.push({
        destinationId: '',
        error:
          'Each page needs either an existing destination or a discovered Facebook page.',
      });
      continue;
    }
    const result = await resolveDiscoveredPage(ctx, item.discovered, fetchForAccount);
    if (!result.ok) {
      failed.push({ destinationId: item.discovered.fbPageId, error: result.error });
      continue;
    }
    resolved.push({
      destinationId: result.destinationId,
      sourcePlatform: item.sourcePlatform,
      sourceUsername: item.sourceUsername,
      schedule: item.schedule,
    });
  }
  return { resolved, failed };
}

async function createOne(
  ctx: AduRouteContext,
  input: {
    destinationId: string;
    sourcePlatform: AduSourcePlatform;
    sourceUsername: string;
    timezone: string;
    postsPerDay: number;
    scheduleType: 'dailyrandom' | 'fixed';
    postingTimes?: string[] | undefined;
  }
): Promise<{ ok: boolean; id?: string; error?: string }> {
  const { workspaceId, supabase } = ctx;
  const username = sanitizeSourceIdentity(input.sourcePlatform, input.sourceUsername);
  if (!username) return { ok: false, error: 'Enter a source username.' };
  const { data: destination, error: destError } = await supabase
    .from('destinations')
    .select('id, avatar_url, metadata, status, account_id, external_destination_id')
    .eq('workspace_id', workspaceId)
    .eq('id', input.destinationId)
    .eq('platform', 'facebook')
    .eq('section', 'adu')
    .maybeSingle();
  if (destError || !destination) {
    return { ok: false, error: 'That Facebook page was not found in this workspace.' };
  }
  const postingTimes =
    input.scheduleType === 'fixed'
      ? (input.postingTimes ?? [])
      : generateDailyRandomTimes(input.postsPerDay);
  const metadata = (destination.metadata ?? {}) as Record<string, unknown>;
  // Spec 307 decision 2: a re-add starts fresh — but ONLY for a
  // page the dialog treats as re-addable (disconnected and not
  // paused, the same predicate as the dialog's alreadyAdded check).
  // An actively configured page, or a paused one, is NOT wiped: a
  // create for it must still fail with "already configured", never
  // silently destroy a live config.
  const readdable =
    (destination as { status?: unknown }).status === 'disconnected' &&
    metadata.fb_status !== 'paused';
  // Spec 308: a disconnected page is restored through LIVE
  // discovery before anything else is created — the account's pages
  // are re-fetched from Facebook and the destination is ensured
  // with a fresh encrypted page token and status `active`. A
  // tokenless active page can never publish, so the restore runs
  // FIRST: a restore failure fails loud with nothing created and
  // the stale config left intact for a retry, while a wipe failure
  // after a successful restore leaves the page tokened and active
  // (the retry then succeeds from there). The restore re-reads the
  // destination afterwards, so the config below seeds followers
  // from the FRESH row (spec 307 decision e): baseline kept,
  // current refreshed from Facebook.
  let seedMetadata = metadata;
  if (readdable) {
    const accountId = (destination as { account_id?: unknown }).account_id;
    const externalId = (destination as { external_destination_id?: unknown })
      .external_destination_id;
    if (
      typeof accountId !== 'string' ||
      !accountId ||
      typeof externalId !== 'string' ||
      !externalId
    ) {
      return {
        ok: false,
        error: 'This page could not be reconnected. Please remove it and add it again from Facebook.',
      };
    }
    const restored = await restoreDisconnectedAduDestination(supabase, workspaceId, {
      id: input.destinationId,
      account_id: accountId,
      external_destination_id: externalId,
    });
    if (!restored.ok) {
      return { ok: false, error: restored.error };
    }
    const { data: fresh, error: freshError } = await supabase
      .from('destinations')
      .select('id, avatar_url, metadata, status')
      .eq('workspace_id', workspaceId)
      .eq('id', input.destinationId)
      .eq('platform', 'facebook')
      .eq('section', 'adu')
      .maybeSingle();
    if (freshError || !fresh) {
      return { ok: false, error: 'Could not add this page. Please try again.' };
    }
    seedMetadata = (fresh.metadata ?? {}) as Record<string, unknown>;
  }
  // Any pre-fix leftovers (a config + queued reels + published job
  // history left behind by a removal that predates the wipe) are
  // cleared before the new config is created, so the page behaves
  // exactly like a brand-new add. Followers + analytics are NOT
  // cleared: the old config's analytics seed the new row below, and
  // the follower baseline comes from the destination metadata
  // (decision e).
  const { data: staleConfig, error: staleError } = readdable
    ? await supabase
        .from('adu_configs')
        .select('id')
        .eq('workspace_id', workspaceId)
        .eq('destination_id', input.destinationId)
        .maybeSingle()
    : { data: null, error: null };
  if (staleError) {
    return { ok: false, error: 'Could not add this page. Please try again.' };
  }
  let preservedAnalytics: AduWipedConfigPreserved | null = null;
  if (staleConfig) {
    const wiped = await wipeAduConfigData(
      supabase,
      workspaceId,
      (staleConfig as { id: string }).id,
    );
    if (!wiped.ok) {
      return { ok: false, error: 'Could not add this page. Please try again.' };
    }
    preservedAnalytics = wiped.preserved;
  }
  // Spec 307 decision (e): the baseline is the count from when the
  // page first came to the tool — the destination metadata carries
  // it across a removal, so a re-add keeps it and only the current
  // count is refreshed (from Facebook on the discovered path, from
  // the last known total on the destination-id path). The old code
  // seeded both from current_followers, which zeroed the gained
  // count on every re-add.
  // Spec 347: unknown stays unknown — no numeric seed means the
  // baseline/current seed null (never 0), and the first real
  // reading becomes the baseline. A known current with no baseline
  // still seeds the baseline from it (decision e).
  const seedNumber = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? value
      : null;
  const startingFollowers =
    seedNumber(seedMetadata.starting_followers) ??
    seedNumber(seedMetadata.current_followers);
  const currentFollowers = seedNumber(seedMetadata.current_followers);
  const { data, error } = await supabase
    .from('adu_configs')
    .insert({
      workspace_id: workspaceId,
      destination_id: input.destinationId,
      source_platform: input.sourcePlatform,
      source_username: username,
      timezone: input.timezone,
      posts_per_day: input.postsPerDay,
      schedule_type: input.scheduleType,
      posting_times: postingTimes,
      status: 'active',
      sync_status: 'pending',
      starting_followers: startingFollowers,
      current_followers: currentFollowers,
      // Spec 347: copy the metadata check time when present
      // instead of stamping now — no fresh Facebook check happened
      // on this path, so a fresh stamp would lie about when the
      // count was last verified. Absent metadata time seeds null
      // (never checked), matching an unknown count.
      followers_updated_at:
        typeof seedMetadata.followers_updated_at === 'string'
          ? seedMetadata.followers_updated_at
          : null,
      // Spec 307 decision 3: analytics survive a re-add — the wiped
      // config's values seed the new row until the next insights run
      // refills them from Facebook. No stale config, no seeding.
      ...(preservedAnalytics
        ? {
            analytics_1d: preservedAnalytics.analytics1d,
            analytics_7d: preservedAnalytics.analytics7d,
            analytics_28d: preservedAnalytics.analytics28d,
            analytics_locations: preservedAnalytics.analyticsLocations,
            analytics_updated_at: preservedAnalytics.analyticsUpdatedAt,
          }
        : {}),
    })
    .select('id')
    .single();
  if (error) {
    if (error.code === '23505') {
      return { ok: false, error: 'This page is already configured.' };
    }
    if (aduMissingTable(error)) {
      return {
        ok: false,
        error: 'The ADU tables have not been created yet. Apply migration 20261030120001_adu.sql, then try again.',
      };
    }
    return { ok: false, error: error.message };
  }
  return { ok: true, id: data.id as string };
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ subdomain: string }> }
) {
  const { subdomain } = await params;
  const resolved = await aduContext(request, subdomain);
  if ('errorResponse' in resolved) return resolved.errorResponse;
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Invalid request body.' }, { status: 400 });
  }
  // Bulk: { items: [...], timezone, postsPerDay, scheduleType, postingTimes? }
  // Items carry either `destinationId` or a `discovered` page reference.
  if (Array.isArray((body as { items?: unknown }).items)) {
    const parsed = AduBulkCreateWithDiscoverySchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid bulk request.' },
        { status: 400 }
      );
    }
    // Discovered items resolve to real destination ids first, so the
    // shared validation, cap gate, and create loop below all operate
    // on destination ids exactly as before. Items that fail to
    // resolve are reported per item, never dropped silently.
    const { resolved: resolvedItems, failed: resolveFailed } =
      await resolveDiscoveredBulkItems(resolved.context, parsed.data.items);
    // Fixed-times validation lives in contracts (shared + per-item
    // 'separate' schedules, old wording), so the route and the tests
    // cannot drift apart.
    const fixedError = validateAduBulkFixedTimes({ ...parsed.data, items: resolvedItems });
    if (fixedError) {
      return NextResponse.json({ error: fixedError }, { status: 400 });
    }
    // Plan cap gate: the cap gate CHECKS the target (creation registers the unit, see registerAduConfigUsage) pages
    // against the Facebook cap, so an over-cap batch is rejected
    // here, before any config row is created. Admins are never
    // gated, and a missing billing client skips the gate (same rule
    // as the destination-queue gate). The gate always uses the admin
    // client, never the route's working client — in production they
    // are the same client, and in tests the working client is a fake
    // that must not answer billing queries. Unknown destination ids
    // are skipped by the key loader — createOne rejects them per
    // item downstream.
    // R3: the entitlement is read once here and shared with every
    // item's register below — the only writes between the two reads
    // are the config rows themselves, so the shared answer is
    // exact. Undefined when the gate is skipped (admin / no
    // client); each register re-reads on its own then, as before.
    let sharedEntitlement: Entitlement | undefined;
    if (resolved.context.role !== 'admin') {
      const billingClient = getBillingAdminClient();
      if (!billingClient) {
        // A missing billing client skips the gate (same rule as the
        // destination-queue gate) — but the skip is logged loudly
        // (audit fix 2026-11-01): a silent skip is a fail-open.
        logServerError('[billing] ADU cap gate skipped: no billing client', null, {
          source: 'billing',
        });
      }
      if (billingClient) {
        try {
          const keys = await aduDestinationKeysForCap(
            billingClient,
            resolved.context.workspaceId,
            'facebook',
            resolvedItems.map((item) => item.destinationId)
          );
          sharedEntitlement = await getEntitlement(billingClient, resolved.context.userId);
          await assertFeatureAddWithinCap(
            billingClient,
            resolved.context.userId,
            'facebook',
            keys,
            'adu',
            undefined,
            sharedEntitlement
          );
        } catch (err) {
          const gateResponse = subscriptionGateResponse(err);
          if (gateResponse) return gateResponse;
          return NextResponse.json(
            { error: 'Failed to check the plan limit. Please try again.' },
            { status: 500 }
          );
        }
      }
    }
    const created: string[] = [];
    const failed: Array<{ destinationId: string; error: string }> = [...resolveFailed];
    for (const item of resolvedItems) {
      const schedule = resolveAduBulkItemSchedule(item, parsed.data);
      const result = await createOne(resolved.context, {
        ...item,
        timezone: schedule.timezone,
        postsPerDay: schedule.postsPerDay,
        scheduleType: parsed.data.scheduleType,
        postingTimes: schedule.postingTimes,
      });
      if (result.ok && result.id) {
        // Cap at add (audit fix 2026-11-01): creation registers
        // the destination's unit; a registration failure rolls
        // the config back and fails this item, never a success
        // without a unit.
        const reg = await registerAduConfigUsage(resolved.context, 'facebook', item.destinationId, result.id, sharedEntitlement);
        if (reg.ok) created.push(result.id);
        else failed.push({ destinationId: item.destinationId, error: reg.error instanceof Error ? reg.error.message : 'Failed to register the plan limit.' });
      } else failed.push({ destinationId: item.destinationId, error: result.error ?? 'Failed to create.' });
    }
    return NextResponse.json({ created, failed }, { status: failed.length > 0 && created.length === 0 ? 400 : 201 });
  }
  const parsed = AduCreateConfigWithDiscoverySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Invalid request.' },
      { status: 400 }
    );
  }
  // A discovered page resolves to a real destination id first (same
  // re-discovery + upsert as the bulk path); afterwards this path is
  // identical to the existing-destination path.
  let destinationId = parsed.data.destinationId;
  if (!destinationId && parsed.data.discovered) {
    const result = await resolveDiscoveredPage(
      resolved.context,
      parsed.data.discovered,
      (accountId) =>
        fetchAduAccountDiscoveredPages(
          resolved.context.supabase,
          resolved.context.workspaceId,
          accountId,
        ),
    );
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }
    destinationId = result.destinationId;
  }
  if (!destinationId) {
    return NextResponse.json(
      { error: 'Each page needs either an existing destination or a discovered Facebook page.' },
      { status: 400 }
    );
  }
  // Plan cap gate (single-add path; same rule as the bulk path above).
  // R3: the entitlement is read once here and shared with the
  // register below — the only write between the two reads is the
  // config row itself, so the shared answer is exact.
  let sharedEntitlement: Entitlement | undefined;
  if (resolved.context.role !== 'admin') {
    const billingClient = getBillingAdminClient();
    if (!billingClient) {
      // A missing billing client skips the gate (same rule as the
      // destination-queue gate) — but the skip is logged loudly
      // (audit fix 2026-11-01): a silent skip is a fail-open.
      logServerError('[billing] ADU cap gate skipped: no billing client', null, {
        source: 'billing',
      });
    }
    if (billingClient) {
      try {
        const keys = await aduDestinationKeysForCap(
          billingClient,
          resolved.context.workspaceId,
          'facebook',
          [destinationId]
        );
        sharedEntitlement = await getEntitlement(billingClient, resolved.context.userId);
        await assertFeatureAddWithinCap(
          billingClient,
          resolved.context.userId,
          'facebook',
          keys,
          'adu',
          undefined,
          sharedEntitlement
        );
      } catch (err) {
        const gateResponse = subscriptionGateResponse(err);
        if (gateResponse) return gateResponse;
        return NextResponse.json(
          { error: 'Failed to check the plan limit. Please try again.' },
          { status: 500 }
        );
      }
    }
  }
  const result = await createOne(resolved.context, { ...parsed.data, destinationId });
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 400 });
  }
  if (result.id) {
    const reg = await registerAduConfigUsage(resolved.context, 'facebook', destinationId, result.id, sharedEntitlement);
    if (!reg.ok) {
      const gateResponse = subscriptionGateResponse(reg.error);
      if (gateResponse) return gateResponse;
      return NextResponse.json(
        { error: 'The plan limit could not be registered. Please try again.' },
        { status: 500 }
      );
    }
  }
  return NextResponse.json({ id: result.id }, { status: 201 });
}
