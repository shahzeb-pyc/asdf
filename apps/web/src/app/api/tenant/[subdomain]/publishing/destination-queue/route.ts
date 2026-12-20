import { type NextRequest, NextResponse } from 'next/server';
import {
  DestinationEnqueueRequestSchema,
  DestinationEnqueueResponseSchema,
  coerceOverlongReelFormat,
  resolveDestinationPlatformOptions,
  validatePostFormatEligibility,
  type DestinationEnqueueKind,
} from '@fbuploadpro/contracts';
import type { IStorageServiceWithCopy } from '@/lib/storage';
import { resolveSocialRouteContext } from '@/lib/connect/session';
import type { ConnectDbClient } from '@/lib/connect/persist';
import {
  bodyTooLargeResponse,
  enforceIpRateLimit,
  LARGE_JSON_BODY_LIMIT_BYTES,
  readJsonBody,
} from '@/lib/request-body';
import { calculateNextVacantSlot } from '@/lib/slot-scheduler';
import {
  destinationWireStatus,
  fetchDestinationForEnqueue,
  fetchDestinationQueuedTimes,
  fetchReferencedStagedKeys,
  isAccountExpiredForEnqueue,
  fetchDestinationSlots,
  fetchOwnedMedia,
  findQueueItemByIdempotencyKey,
  insertCarouselDestinationQueueItem,
  insertDestinationQueueItem,
  type CarouselQueueMediaRow,
  type OwnedMediaRow,
} from '@/lib/publishing/destination-enqueue';
import {
  copyLibraryMediaToPostOwned,
  isPostStagingStorageKey,
  sweepUnclaimedStagedUploads,
} from '@/lib/publishing/post-owned-media';
import { getStorageService } from '@/lib/storage';
import { refreshDestinationUnmatchedFlag } from '@/lib/server/unmatched-flag';
import { logServerError, trackServerEvent } from '@/lib/server-analytics';
import { getRouteSupabase } from '@/lib/route-auth';
import {
  registerUsage,
  SubscriptionGateError,
} from '@/lib/billing/entitlement';
import {
  claimIdempotencyResult,
  completeIdempotencyResult,
  lookupIdempotencyResult,
  parseIdempotencyKeyHeader,
  releaseIdempotencyClaim,
  storeIdempotencyResult,
  type IdempotencyScope,
} from '@/lib/publishing/idempotency';

/**
 * POST /api/tenant/[subdomain]/publishing/destination-queue
 *
 * The unified destination enqueue (spec 119/132 enabling backend).
 * Inserts ONE row into the unified `queue_items` for a destination in
 * the workspace, in exactly the state the unified claim RPC picks up
 * (`status = 'queued'`; the intent decides `scheduled_time`/`slot_id`):
 *
 *   - now       → scheduled_time = now (claimable on the next pass)
 *   - scheduled → scheduled_time = the requested time (claim holds it
 *                 until then via its `scheduled_time <= now()` rule)
 *   - queue     → scheduled_time/slot_id resolved from the
 *                 destination's unified `posting_slots`, next vacant
 *                 occurrence for the item's format
 *
 * Tenant isolation: session + tenant access via the shared social
 * route context; the destination must belong to the resolved
 * workspace, its stored platform must equal the request's platform
 * (no platform spoofing), and every media id must belong to the
 * session user.
 */
export async function handleDestinationEnqueue(
  request: NextRequest,
  subdomain: string,
  dbClient?: ConnectDbClient,
  storageService?: IStorageServiceWithCopy
): Promise<NextResponse> {
  const context = await resolveSocialRouteContext(request, subdomain, dbClient);
  if (context.errorResponse) {
    return context.errorResponse;
  }
  const { session, client, workspaceId } = context;

  // Idempotency: a retry with a known key returns the stored
  // response without re-executing. This is the response-lost
  // protection — without it, a retry after a dropped response
  // enqueues a second, duplicate post.
  const idempotency = parseIdempotencyKeyHeader(request.headers);
  if (idempotency.invalid) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', message: 'Idempotency-Key must be a UUID' },
      { status: 400 }
    );
  }
  const idempotencyScope: IdempotencyScope | null = idempotency.key
    ? {
        workspaceId,
        userId: session.userId,
        action: 'destination-queue',
        key: idempotency.key,
      }
    : null;
  if (idempotencyScope) {
    try {
      const replay = await lookupIdempotencyResult(client, idempotencyScope);
      if (replay) {
        return NextResponse.json(replay.body, {
          status: replay.status,
          headers: { 'Idempotency-Replayed': 'true' },
        });
      }
      // Heal path: the queue row may exist even when no result was
      // stored (the store after a successful insert is deliberately
      // swallowed, so a store failure used to mean "retry inserts
      // again"). Finding the row by key returns the ORIGINAL item
      // and completes the missing result, instead of duplicating.
      const healed = await findQueueItemByIdempotencyKey(
        client,
        workspaceId,
        idempotencyScope.key
      );
      if (healed) {
        const healedResponse = DestinationEnqueueResponseSchema.parse({
          id: healed.id,
          workspaceId: healed.workspace_id,
          destinationId: healed.destination_id,
          platform: healed.platform,
          kind: healed.kind,
          platformFormat: healed.platform_format ?? null,
          status: healed.status,
          scheduledTime: healed.scheduled_time
            ? new Date(healed.scheduled_time).toISOString()
            : null,
          slotId: healed.slot_id ?? null,
          createdAt: new Date(healed.created_at).toISOString(),
        });
        const completed = await completeIdempotencyResult(client, idempotencyScope, {
          status: 201,
          body: healedResponse,
        });
        if (!completed) {
          // No sentinel to complete (e.g. it expired): the healed
          // row is still the correct answer, and a plain store here
          // cannot duplicate anything — it only records the replay.
          await storeIdempotencyResult(client, idempotencyScope, {
            status: 201,
            body: healedResponse,
          });
        }
        return NextResponse.json(healedResponse, {
          status: 201,
          headers: { 'Idempotency-Replayed': 'true' },
        });
      }
    } catch {
      // The request has not executed yet: failing loudly here is
      // safe, while executing blindly could duplicate the post.
      return NextResponse.json(
        {
          error: 'IDEMPOTENCY_STORE_UNAVAILABLE',
          message: 'Idempotency store unavailable',
        },
        { status: 500 }
      );
    }
  }

  // Large-body cap, not the 64 KiB default: a Facebook composer
  // caption alone may legitimately approach 63,206 characters, so a
  // max-length post would otherwise 413 before validation runs.
  const bodyResult = await readJsonBody(request, LARGE_JSON_BODY_LIMIT_BYTES);
  if (!bodyResult.ok) {
    if (bodyResult.reason === 'too-large') return bodyTooLargeResponse();
    return NextResponse.json(
      { error: 'INVALID_REQUEST', message: 'Invalid JSON payload' },
      { status: 400 }
    );
  }

  const parsed = DestinationEnqueueRequestSchema.safeParse(bodyResult.value);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', details: parsed.error.issues },
      { status: 400 }
    );
  }
  const data = parsed.data;

  // Apply the platform's schema to the options as a whole: an omitted
  // options object must still satisfy it (YouTube has no omission
  // path) and schema defaults (TikTok privacy) must materialise
  // before the row is written.
  const optionsResult = resolveDestinationPlatformOptions(
    data.platform,
    data.platformOptions as Record<string, unknown> | undefined
  );
  if (!optionsResult.ok) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', message: optionsResult.error },
      { status: 400 }
    );
  }

  const destination = await fetchDestinationForEnqueue(
    client,
    workspaceId,
    data.destinationId
  );
  if (!destination) {
    return NextResponse.json({ error: 'Destination not found' }, { status: 404 });
  }
  if (destination.platform !== data.platform) {
    return NextResponse.json(
      {
        error: 'PLATFORM_MISMATCH',
        message: 'The destination belongs to a different platform than the request.',
      },
      { status: 400 }
    );
  }

  // Expired-account gate (BG1, kept as a backup alongside expiry
  // propagation): an account whose stored status is 'expired', or
  // whose token has already lapsed, may not accept NEW queue items —
  // propagation will also have flipped its active pages to 'error',
  // but this check closes the window before propagation lands and
  // gives the user a reconnect prompt instead of a page error.
  // Nothing is written when this gate fires, and already-queued
  // posts are left alone. A 'revoked' account (launch prep, P0-2:
  // the user removed the app on the platform's side) is gated the
  // same way, reported distinctly so the user is not told a removed
  // app merely "expired".
  if (isAccountExpiredForEnqueue(destination)) {
    const revoked = destination.accountStatus === 'revoked';
    return NextResponse.json(
      {
        error: revoked ? 'ACCOUNT_REVOKED' : 'ACCOUNT_EXPIRED',
        message: revoked
          ? 'This Facebook account was disconnected on Facebook’s side. Reconnect the account, then queue again.'
          : 'This Facebook account’s session has expired. Reconnect the account, then queue again.',
      },
      { status: 409 }
    );
  }

  // Page-status gate (server side — the client gate alone is never
  // trusted). Only active pages may queue: paused pages are blocked
  // like every other non-publishable status (no queueing with a
  // warning), and are rejected here, before any row is written.
  const wireStatus = destinationWireStatus(destination);
  const pageStatusMessages: Partial<Record<string, string>> = {
    invalid_token:
      'This Page’s connection has expired. Reconnect the Page, then try again.',
    page_checkpoint:
      'This Page is waiting on a Facebook identity check. Resolve it in Facebook, then try again.',
    fb_rate_limited:
      'This Page is rate-limited by Facebook right now. Wait for the limit to lift, then try again.',
    page_restricted:
      'Facebook has temporarily limited this Page’s access. Wait for the restriction to lift, then try again.',
    disconnected:
      'This Page is disconnected. Add it again, then try again.',
    paused:
      'This Page is paused. Resume posting, then try again.',
  };
  if (wireStatus !== 'active') {
    return NextResponse.json(
      {
        error: 'PAGE_NOT_PUBLISHABLE',
        message:
          pageStatusMessages[wireStatus] ??
          'This Page cannot publish right now. Fix the Page connection, then try again.',
      },
      { status: 409 }
    );
  }

  // Subscription gate, server-side: a paid period must be active
  // and the destination must fit the across-features cap. Using a
  // destination here registers it in the usage registry, so the
  // same destination in a second section counts again (two rows,
  // two units — spec 174 PR 2B). Admins are
  // not gated (they approve subscriptions; they do not subscribe).
  // The legacy SQL test harness has no Supabase client, so the
  // gate runs only when one is present; in production the route
  // context client IS the Supabase admin client, so it always runs.
  if (session.role !== 'admin') {
    const billingClient = getRouteSupabase(client);
    if (billingClient) {
      try {
        await registerUsage(
          billingClient,
          session.userId,
          destination.platform,
          destination.externalDestinationId ?? destination.id,
          'destination-queue',
          destination.id
        );
      } catch (err) {
        if (err instanceof SubscriptionGateError) {
          const status =
            err.code === 'SUBSCRIPTION_CAP_REACHED' || err.code === 'SUBSCRIPTION_REQUIRED'
              ? 403
              : 500;
          return NextResponse.json({ error: err.code, message: err.message }, { status });
        }
        throw err;
      }
    } else {
      logServerError('[billing] destination-queue gate skipped: no billing client', null, {
        source: 'billing',
      });
    }
  }

  // Media ownership + kind compatibility.
  //
  // Media/posting separation (Facebook): a queued post never stores
  // a library link. Library bytes are copied to a post-owned key at
  // queue time (below) and composer staged bytes are adopted as-is,
  // so a later library delete deletes only the library file — the
  // post's media is already its own. The worker publishes from the
  // url alone, so media_item_id NULL is safe on this path.
  // Non-Facebook destinations keep the historical library-linked row
  // (their composers are out of this change's scope).
  //
  // K6: repo-defined media limits, checked at enqueue for
  // Facebook only — the only limits applied are the ones the
  // repo already defines in validatePostFormatEligibility
  // (reel > 90s, story photo > 10 MB, story video > 60s).
  // No Facebook limit is invented here: unknown facts (null
  // duration/size on the library row, or absent on staged media)
  // pass, exactly as the validator's own semantics treat them.
  // Other platforms keep their own rules; this gate never touches
  // them. The PATCH path needs no equivalent: it cannot change a
  // post's media, and its caption/format rules (reel 2,200, story
  // comment) are already enforced there.
  //
  // Overlong reels are CONVERTED, not refused: a Facebook reel
  // whose video is known to exceed 90 seconds is queued as a feed
  // video instead (platformFormat null), via
  // coerceOverlongReelFormat. The conversion is the route's
  // authoritative backstop for any caller — the composer converts
  // first (it knows the duration for staged uploads and library
  // items), so the request normally already arrives as a video.
  // The effective format is what eligibility validates AND what
  // the row stores, so the queued item, the slot format, and the
  // publisher all agree it is a feed video.
  //
  // Returns an eligibility error message, or null when the facts
  // pass (or there is no media / the platform is not Facebook),
  // plus the effective platform format for the row.
  const facebookEligibilityError = (facts: {
    mediaType: 'image' | 'video';
    fileSize: number | null;
    durationSeconds: number | null;
    aspectRatio: string | null;
  } | null): { error: string | null; effectivePlatformFormat: string | null } => {
    const noResult = { error: null, effectivePlatformFormat: data.platformFormat ?? null };
    if (destination.platform !== 'facebook' || facts === null) return noResult;
    const effectivePlatformFormat = coerceOverlongReelFormat(
      data.platformFormat,
      facts.durationSeconds
    );
    const postFormat =
      effectivePlatformFormat === 'reel' ? 'reel' : data.kind;
    const eligibility = validatePostFormatEligibility({
      postFormat,
      caption: data.caption,
      firstComment: data.firstComment ?? null,
      linkUrl: data.linkUrl ?? null,
      media: {
        mediaType: facts.mediaType,
        fileSize: facts.fileSize,
        durationSeconds: facts.durationSeconds,
        aspectRatio: facts.aspectRatio,
      },
    });
    return {
      error: eligibility.valid
        ? null
        : (eligibility.error ?? 'This media does not fit the post format.'),
      effectivePlatformFormat,
    };
  };
  // The platform format the row stores: the request's, unless the
  // media facts converted an overlong reel to a feed video (set by
  // the eligibility check below, in whichever media branch runs).
  let resolvedPlatformFormat: string | null = data.platformFormat ?? null;
  let primaryMedia: OwnedMediaRow | null = null;

  // Carousel photos (spec 323, Facebook only — the contract
  // refuses carouselMedia elsewhere, and the destination platform
  // was already matched to the request above; this guard is the
  // route's own defence). EVERY photo is validated before any
  // copy or row: library photos must be owned images, staged
  // photos must be the caller's own staging keys that still
  // exist, and eligibility (image rules) runs per photo. Order
  // is publish order and is preserved exactly.
  type CarouselPhotoPlan =
    | { source: 'library'; row: OwnedMediaRow }
    | { source: 'staged'; storageKey: string };
  let carouselPlan: CarouselPhotoPlan[] | null = null;
  if (data.carouselMedia) {
    if (destination.platform !== 'facebook') {
      return NextResponse.json(
        {
          error: 'CAROUSEL_FACEBOOK_ONLY',
          message: 'Carousel posts are only supported for Facebook here.',
        },
        { status: 400 }
      );
    }
    const libraryIds = data.carouselMedia
      .filter((entry) => entry.source === 'library')
      .map((entry) => (entry as { mediaItemId: string }).mediaItemId);
    const libraryRows =
      libraryIds.length > 0
        ? await fetchOwnedMedia(client, session.userId, libraryIds)
        : [];
    const libraryById = new Map(libraryRows.map((row) => [row.id, row]));
    if (libraryIds.some((id) => !libraryById.has(id))) {
      return NextResponse.json({ error: 'Media not found' }, { status: 404 });
    }
    const plan: CarouselPhotoPlan[] = [];
    for (const entry of data.carouselMedia) {
      if (entry.source === 'library') {
        const row = libraryById.get(entry.mediaItemId) as OwnedMediaRow;
        if (row.media_type !== 'image') {
          return NextResponse.json(
            {
              error: 'INVALID_FORMAT',
              message: 'Carousel photos must be images, not videos.',
            },
            { status: 400 }
          );
        }
        const { error: eligibilityError } = facebookEligibilityError({
          mediaType: 'image',
          fileSize: typeof row.file_size === 'number' ? row.file_size : null,
          durationSeconds: null,
          aspectRatio: row.aspect_ratio ?? null,
        });
        if (eligibilityError) {
          return NextResponse.json(
            { error: 'INVALID_FORMAT', message: eligibilityError },
            { status: 400 }
          );
        }
        plan.push({ source: 'library', row });
      } else {
        if (!isPostStagingStorageKey(session.userId, entry.storageKey)) {
          return NextResponse.json(
            {
              error: 'INVALID_STAGED_MEDIA',
              message: 'The staged media key does not belong to this user.',
            },
            { status: 400 }
          );
        }
        // A staged video can never join a carousel: the contract
        // entry carries no media type, so a video-extension key
        // is refused here instead of queueing a photo Facebook
        // will reject at publish.
        if (/\.(mp4|mov|webm|mkv|avi)$/i.test(entry.storageKey)) {
          return NextResponse.json(
            {
              error: 'INVALID_FORMAT',
              message: 'Carousel photos must be images, not videos.',
            },
            { status: 400 }
          );
        }
        const checkStorage = storageService ?? getStorageService();
        const found = await checkStorage.listObjects({
          prefix: entry.storageKey,
          maxKeys: 1,
        });
        if (!found.some((foundEntry) => foundEntry.key === entry.storageKey)) {
          return NextResponse.json(
            {
              error: 'STAGED_MEDIA_NOT_FOUND',
              message:
                'This upload is no longer available — it may have been cleaned up. Please upload it again.',
            },
            { status: 400 }
          );
        }
        const { error: eligibilityError } = facebookEligibilityError({
          mediaType: 'image',
          fileSize:
            typeof entry.fileSize === 'number' ? entry.fileSize : null,
          durationSeconds: null,
          aspectRatio: entry.aspectRatio ?? null,
        });
        if (eligibilityError) {
          return NextResponse.json(
            { error: 'INVALID_FORMAT', message: eligibilityError },
            { status: 400 }
          );
        }
        plan.push({ source: 'staged', storageKey: entry.storageKey });
      }
    }
    carouselPlan = plan;
    // The primary media mirrors photo 0 for existing consumers;
    // a staged first photo has no library row.
    const first = plan[0];
    primaryMedia = first?.source === 'library' ? first.row : null;
  }

  if (data.mediaItemIds.length > 0) {
    const mediaRows = await fetchOwnedMedia(client, session.userId, data.mediaItemIds);
    if (mediaRows.length !== data.mediaItemIds.length) {
      return NextResponse.json({ error: 'Media not found' }, { status: 404 });
    }
    primaryMedia = mediaRows.find((m) => m.id === data.mediaItemIds[0]) ?? null;

    if (primaryMedia && (data.kind === 'image' || data.kind === 'video')) {
      const mediaKind = primaryMedia.media_type === 'video' ? 'video' : 'image';
      if (mediaKind !== data.kind) {
        return NextResponse.json(
          {
            error: 'INVALID_FORMAT',
            message: `The selected media is a ${mediaKind}, which does not match a ${data.kind} post.`,
          },
          { status: 400 }
        );
      }
    }

    if (primaryMedia) {
      const { error: eligibilityError, effectivePlatformFormat } =
        facebookEligibilityError({
          mediaType: primaryMedia.media_type === 'video' ? 'video' : 'image',
          fileSize:
            typeof primaryMedia.file_size === 'number' ? primaryMedia.file_size : null,
          durationSeconds:
            primaryMedia.duration_seconds === null ||
            primaryMedia.duration_seconds === undefined
              ? null
              : Number(primaryMedia.duration_seconds),
          aspectRatio: primaryMedia.aspect_ratio ?? null,
        });
      resolvedPlatformFormat = effectivePlatformFormat;
      if (eligibilityError) {
        return NextResponse.json(
          { error: 'INVALID_FORMAT', message: eligibilityError },
          { status: 400 }
        );
      }
    }
  }

  // Staged media (Facebook composer device uploads only): no library
  // row exists, so there is nothing to fetch — but the key must be
  // one of this user's own post-staging keys. The public URL is
  // recomputed server-side at insert time, never taken from the
  // client. Eligibility runs on the staged facts themselves, since
  // there is no library row to read them from.
  let stagedMedia: typeof data.stagedMedia | null = null;
  if (data.stagedMedia) {
    // Capture once: property narrowing on `data.stagedMedia` does not
    // survive the awaits below, so all uses in this block go through
    // this local (validation behaviour unchanged).
    const staged = data.stagedMedia;
    if (destination.platform !== 'facebook') {
      return NextResponse.json(
        {
          error: 'STAGED_MEDIA_FACEBOOK_ONLY',
          message: 'Staged media is only supported for Facebook posts.',
        },
        { status: 400 }
      );
    }
    if (!isPostStagingStorageKey(session.userId, staged.storageKey)) {
      return NextResponse.json(
        {
          error: 'INVALID_STAGED_MEDIA',
          message: 'The staged media key does not belong to this user.',
        },
        { status: 400 }
      );
    }
    // The bytes must still exist: a staged upload abandoned for
    // over a day is swept, so a stale draft must fail loudly here
    // ("upload it again") instead of queueing a dead key.
    {
      const checkStorage = storageService ?? getStorageService();
      const found = await checkStorage.listObjects({
        prefix: staged.storageKey,
        maxKeys: 1,
      });
      if (!found.some((entry) => entry.key === staged.storageKey)) {
        return NextResponse.json(
          {
            error: 'STAGED_MEDIA_NOT_FOUND',
            message:
              'This upload is no longer available — it may have been cleaned up. Please upload it again.',
          },
          { status: 400 }
        );
      }
    }
    stagedMedia = staged;
    const { error: eligibilityError, effectivePlatformFormat } =
      facebookEligibilityError({
        mediaType: stagedMedia.mediaType,
        fileSize:
          typeof stagedMedia.fileSize === 'number' ? stagedMedia.fileSize : null,
        durationSeconds:
          typeof stagedMedia.durationSeconds === 'number'
            ? stagedMedia.durationSeconds
            : null,
        aspectRatio: stagedMedia.aspectRatio ?? null,
      });
    resolvedPlatformFormat = effectivePlatformFormat;
    if (eligibilityError) {
      return NextResponse.json(
        { error: 'INVALID_FORMAT', message: eligibilityError },
        { status: 400 }
      );
    }
  }

  // Intent → row state.
  //
  // Facebook destinations are publisher-driven: queued posts store
  // NO time and NO slot link — the posting times are the schedule,
  // and the publisher takes the first fitting queued post when a
  // time comes. Fixed-date ("scheduled") posts do not exist for
  // Facebook at all, and enqueueing with zero active times succeeds:
  // the post waits (with the unmatched warning) until a time exists.
  // Other platforms keep the previous stored-time behaviour; their
  // one-off paths are owned by the pending composer decision, not
  // removed here.
  if (destination.platform === 'facebook' && data.intent === 'scheduled') {
    return NextResponse.json(
      {
        error: 'ONE_OFF_NOT_SUPPORTED',
        message:
          'Facebook posts go out through your posting times, in queue order. Pick a posting time instead of a fixed date.',
      },
      { status: 400 }
    );
  }

  let scheduledTime: string | null;
  let slotId: string | null = null;

  if (data.intent === 'now') {
    scheduledTime = new Date().toISOString();
  } else if (data.intent === 'scheduled') {
    // Presence + futurity are schema-enforced; the cast-free read is
    // via the refined field.
    scheduledTime = new Date(data.scheduledAt as string).toISOString();
  } else if (destination.platform === 'facebook') {
    // Publisher-driven: no stored time, no slot link (a pinned
    // slotId, if supplied, is ignored — posts are not slot-linked).
    // Zero active times is not an error: the post waits.
    scheduledTime = null;
    slotId = null;
  } else {
    const allSlots = await fetchDestinationSlots(client, destination.id);

    let candidateSlots = allSlots;
    if (data.slotId) {
      const pinned = allSlots.find((s) => s.id === data.slotId);
      if (!pinned) {
        return NextResponse.json({ error: 'Queue slot not found' }, { status: 404 });
      }
      candidateSlots = [pinned];
    } else if (!allSlots.some((s) => s.is_active)) {
      return NextResponse.json(
        {
          error: 'NO_SLOTS_CONFIGURED',
          message:
            'No active posting times configured for this destination. Please configure a posting time or provide a schedule.',
        },
        { status: 400 }
      );
    }

    const existingQueued = await fetchDestinationQueuedTimes(client, destination.id);
    // Slot coverage is recorded in the slot's kind list; backfilled
    // Facebook slots carry the platform format vocabulary ('reel'),
    // so match on the platform format when the request carries one.
    const formatForSlot: string = data.platformFormat ?? data.kind;
    const computed = calculateNextVacantSlot({
      slots: candidateSlots.map((s) => ({
        id: s.id,
        slotTime: s.time_of_day,
        timezone: destination.timezone,
        isActive: Boolean(s.is_active),
        allowedFormats: s.kind ?? null,
      })),
      existingScheduledTimes: existingQueued,
      now: new Date(),
      postFormat: formatForSlot,
    });

    if (!computed) {
      return NextResponse.json(
        {
          error: 'NO_VACANT_SLOTS',
          message: 'No vacant posting time available for this destination',
        },
        { status: 400 }
      );
    }
    slotId = computed.slotId;
    scheduledTime = computed.scheduledTime.toISOString();
  }

  // Post-owned media (Facebook only), resolved AFTER every
  // validation and BEFORE the claim/insert, so a failed copy never
  // holds a claim and a failed insert never leaves a post behind:
  //   - staged media is adopted as-is (already post-owned);
  //   - library media is copied to a fresh post-owned key, and the
  //     row stores media_item_id NULL — the post never references
  //     the library afterwards, so deleting the library file
  //     deletes only that file.
  // A copy failure fails loud with no row written. Non-Facebook
  // destinations keep the historical library-linked row.
  let postOwnedMedia: { url: string; storageKey: string } | null = null;
  let copiedKey: string | null = null;
  // Spec 323: every library copy made for a carousel, for the
  // all-or-nothing cleanup below.
  const copiedCarouselKeys: string[] = [];
  let resolvedCarouselMedia: CarouselQueueMediaRow[] | null = null;
  let resolvedStorage: IStorageServiceWithCopy | null = null;
  if (destination.platform === 'facebook' && carouselPlan !== null) {
    // Copy library photos to post-owned keys, adopt staged keys
    // as-is, in publish order. All-or-nothing — a copy failure
    // removes the copies already made and fails loud with no row
    // written — a carousel never queues with a photo missing.
    resolvedStorage = storageService ?? getStorageService();
    const resolved: CarouselQueueMediaRow[] = [];
    try {
      for (const photo of carouselPlan) {
        if (photo.source === 'staged') {
          resolved.push({
            mediaUrl: resolvedStorage.getPublicUrl(photo.storageKey),
            mediaStorageKey: photo.storageKey,
            thumbnailUrl: null,
          });
        } else {
          if (!photo.row.storage_key) {
            throw new Error(
              `Library photo ${photo.row.id} has no storage key to copy`
            );
          }
          const copied = await copyLibraryMediaToPostOwned(
            resolvedStorage,
            session.userId,
            photo.row.storage_key
          );
          copiedCarouselKeys.push(copied.storageKey);
          resolved.push({
            mediaUrl: copied.url,
            mediaStorageKey: copied.storageKey,
            thumbnailUrl: photo.row.thumbnail_url ?? null,
          });
        }
      }
    } catch (err) {
      console.error('Failed to copy carousel library media to post-owned storage:', err);
      for (const key of copiedCarouselKeys) {
        try {
          await resolvedStorage.deleteObject(key);
        } catch (cleanupErr) {
          console.error(`Failed to clean up post-owned copy ${key}:`, cleanupErr);
        }
      }
      return NextResponse.json(
        {
          error: 'MEDIA_COPY_FAILED',
          message: 'Could not prepare the post media. Please try again.',
        },
        { status: 500 }
      );
    }
    resolvedCarouselMedia = resolved;
    // Primary mirrors photo 0 (the list table stays authoritative
    // for what publishes).
    const firstPhoto = resolved[0] as CarouselQueueMediaRow;
    postOwnedMedia = {
      url: firstPhoto.mediaUrl,
      storageKey: firstPhoto.mediaStorageKey as string,
    };
  } else if (destination.platform === 'facebook') {
    if (stagedMedia !== null) {
      resolvedStorage = storageService ?? getStorageService();
      postOwnedMedia = {
        url: resolvedStorage.getPublicUrl(stagedMedia.storageKey),
        storageKey: stagedMedia.storageKey,
      };
    } else if (primaryMedia?.storage_key) {
      try {
        resolvedStorage = storageService ?? getStorageService();
        const copied = await copyLibraryMediaToPostOwned(
          resolvedStorage,
          session.userId,
          primaryMedia.storage_key
        );
        postOwnedMedia = copied;
        copiedKey = copied.storageKey;
      } catch (err) {
        console.error('Failed to copy library media to post-owned storage:', err);
        return NextResponse.json(
          {
            error: 'MEDIA_COPY_FAILED',
            message: 'Could not prepare the post media. Please try again.',
          },
          { status: 500 }
        );
      }
    }
  }

  // Best-effort removal of this attempt's copy: a copy with no row
  // behind it is orphaned bytes (the sweep only covers post-staging,
  // never post-media). Used on every failure path after the copy —
  // concurrent-loser 409, claim-store 500, failed insert — never on
  // success, where the row references the copy. A failed cleanup is
  // logged, never fatal. The loser's key is its own fresh UUID, so
  // deleting it can never touch the winner's row.
  const cleanupCopiedKey = async () => {
    const keys = [
      ...(copiedKey ? [copiedKey] : []),
      ...copiedCarouselKeys,
    ];
    if (resolvedStorage) {
      for (const key of keys) {
        try {
          await resolvedStorage.deleteObject(key);
        } catch (err) {
          console.error(`Failed to clean up post-owned copy ${key}:`, err);
        }
      }
    }
  };

  // Atomic claim, AFTER every validation and BEFORE the insert:
  // a concurrent same-key request must see this claim and stop,
  // and a failed validation above must never hold a claim (a fixed
  // retry must execute fresh, not meet a 5-minute processing lock).
  if (idempotencyScope) {
    try {
      const claim = await claimIdempotencyResult(client, idempotencyScope);
      if (claim === 'already-processing') {
        await cleanupCopiedKey();
        return NextResponse.json(
          {
            error: 'IDEMPOTENCY_IN_PROGRESS',
            message:
              'This post is already being added. Please wait a moment and try again.',
          },
          { status: 409 }
        );
      }
    } catch {
      await cleanupCopiedKey();
      return NextResponse.json(
        {
          error: 'IDEMPOTENCY_STORE_UNAVAILABLE',
          message: 'Idempotency store unavailable',
        },
        { status: 500 }
      );
    }
  }

  const insertInput = {
    workspaceId,
    destinationId: destination.id,
    platform: destination.platform,
    kind: data.kind as DestinationEnqueueKind,
    platformFormat: resolvedPlatformFormat,
    caption: data.caption,
    title: data.title ?? null,
    firstComment: data.firstComment ?? null,
    mediaItemId: postOwnedMedia !== null ? null : (primaryMedia?.id ?? null),
    mediaUrl: postOwnedMedia?.url ?? primaryMedia?.url ?? null,
    mediaStorageKey: postOwnedMedia?.storageKey ?? primaryMedia?.storage_key ?? null,
    linkUrl: data.linkUrl ?? null,
    platformOptions: optionsResult.options,
    scheduledTime,
    slotId,
    idempotencyKey: idempotencyScope?.key ?? null,
  };
  const created =
    resolvedCarouselMedia !== null
      ? await insertCarouselDestinationQueueItem(client, {
          ...insertInput,
          carouselMedia: resolvedCarouselMedia,
        })
      : await insertDestinationQueueItem(client, insertInput);

  if (!created) {
    // The insert definitively did not happen, so the claim can be
    // released at once — an immediate retry is safe and must not
    // wait out the 5-minute sentinel. A copy made for this attempt
    // is removed best-effort, so a failed queue never orphans
    // post-owned bytes; a failed cleanup is logged, never fatal.
    await cleanupCopiedKey();
    if (idempotencyScope) {
      await releaseIdempotencyClaim(client, idempotencyScope);
    }
    return NextResponse.json({ error: 'Failed to enqueue post' }, { status: 500 });
  }

  if (destination.platform === 'facebook') {
    // A new queued post can introduce an unmatched format.
    await refreshDestinationUnmatchedFlag(client, destination.id);
    // Lazy staged-upload sweep, fire-and-forget: unclaimed staged
    // bytes older than the retention window are removed in the
    // background. It never blocks or fails the enqueue — a sweep
    // failure is logged loudly server-side.
    void (async () => {
      try {
        const referenced = await fetchReferencedStagedKeys(
          client,
          workspaceId,
          session.userId
        );
        const sweepStorage = resolvedStorage ?? storageService ?? getStorageService();
        const report = await sweepUnclaimedStagedUploads(
          sweepStorage,
          session.userId,
          referenced
        );
        if (report.error || report.failed.length > 0) {
          console.error('Staged upload sweep had failures:', report);
        }
      } catch (err) {
        console.error('Staged upload sweep failed:', err);
      }
    })();
  }

  const response = DestinationEnqueueResponseSchema.parse({
    id: created.id,
    workspaceId: created.workspace_id,
    destinationId: created.destination_id,
    platform: created.platform,
    kind: created.kind,
    platformFormat: created.platform_format ?? null,
    status: created.status,
    scheduledTime: created.scheduled_time
      ? new Date(created.scheduled_time).toISOString()
      : null,
    slotId: created.slot_id ?? null,
    createdAt: new Date(created.created_at).toISOString(),
  });
  // Complete the claim with an UPDATE, not an upsert: an upsert
  // with ignoreDuplicates would DO NOTHING against the sentinel
  // row and leave the key stuck at "processing". If completion
  // fails, the response still goes out — the next retry heals the
  // missing result from the queue row itself (see the heal path
  // at the top of this handler).
  if (idempotencyScope) {
    await completeIdempotencyResult(client, idempotencyScope, {
      status: 201,
      body: response,
    });
  }
  // Analytics: fresh inserts only. Idempotency replays return early
  // above with the stored result and never re-emit, so retries do
  // not inflate the count. Fire-and-forget — never blocks the response.
  void trackServerEvent('post_queued', session.userId, {
    platform: created.platform,
    post_type: created.kind,
  });

  return NextResponse.json(response, { status: 201 });
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  const limited = await enforceIpRateLimit(request, 'tenant_destination_enqueue', 60);
  if (limited) return limited;
  return handleDestinationEnqueue(request, subdomain);
}
