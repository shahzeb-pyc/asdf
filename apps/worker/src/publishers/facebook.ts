import {
  CAROUSEL_MAX_PHOTOS,
  CAROUSEL_MIN_PHOTOS,
  destinationFbStatusMarker,
  evaluateGraphApiError,
  isPageGoneSignal,
  PublishRecheckSchema,
  ValidationError,
  type PublishRecheck,
  type ClassifiedPublishError,
  type DatabaseDestinationRow,
  type DatabaseSocialAccountRow,
  type DatabaseUnifiedQueueItemRow,
  type GraphRateLimitTelemetry,
  type IFacebookPublishClient,
  type Platform,
  type Publisher,
  type PublisherTokenSet,
  type PublishOutcome,
  type RefreshedTokenSet,
} from '@fbuploadpro/contracts';
import {
  FacebookGraphError,
  FacebookPublishClient,
  FacebookPublishOutcomeUnknownError,
  FacebookPublishRecheckRequiredError,
  type FacebookPublishDiagnostic,
} from '../fb-client.js';

// ==========================================
// Facebook publisher (spec 122 — port of the pre-121 dispatcher)
// ==========================================
//
// This module moves the existing Facebook publishing behaviour behind
// the contracts `Publisher` interface with NO behaviour change. The
// parity source of truth is the pre-121 dispatcher deleted in PR #653
// (`git show fe45344:apps/worker/src/dispatcher.ts`): per-format
// dispatch, the first-comment flow, the retry/backoff formula, the
// max-retries handling, and the Graph-error status side effects are
// reproduced here in the unified `PublishOutcome` vocabulary.
//
// Translation notes (old vocabulary -> unified vocabulary, spec 120):
//   - Page status `fb_rate_limited` -> destination status `rate_limited`,
//     `invalid_token` -> `error`, `page_checkpoint` -> `error`,
//     `paused` -> `disconnected` (the backfill CASE in migration
//     20261022120000; the settle RPC also translates legacy names, but
//     this publisher emits the new names directly).
//   - Account status `expired` is spelled the same in both vocabularies.
//   - The old 3-day `fb_rate_limited` recovery was driven by the page
//     status timestamp in the old claim SQL. The claim RPCs now flip a
//     `rate_limited` destination back to `active` once its
//     `metadata.rate_limited_at` anchor (written by the settle RPC on
//     marking, `updated_at` as the legacy-only fallback) is 3+ days old
//     — the same 3-day window, kept as a status anchor, not a cooldown
//     write (migration 20261102160000 removed cooldown pacing).
//   - Graph telemetry `bucUsageMaxPct` -> `rateUsagePct` (the old
//     `buc_usage_pct` page column is `destinations.rate_usage_pct`).

export const FACEBOOK_PLATFORM: Platform = 'facebook';

/** Dispatch retry/backoff tuning — identical to the old dispatcher. */
const DISPATCH_RETRY_BASE_DELAY_SECONDS = 300;
const DISPATCH_RETRY_MAX_DELAY_SECONDS = 3600;

/** First-comment retry tuning — identical to the old dispatcher. */
const FIRST_COMMENT_MAX_ATTEMPTS = 3;
const FIRST_COMMENT_RETRY_DELAY_MS = 500;

/**
 * Spec 364 delayed-recheck tuning. Delay floor: 60 minutes from the
 * outcome-unknown attempt start before the recheck/retry may run.
 * Listing lag is proven >20s for a long feed video (ingest +
 * processing + listing — Mysteries Mapped 2026-12-30 read absent
 * inside the attempt, then duplicated on retries 4h/20h later
 * because no recheck ran at retry time); 60 minutes is 180x the
 * spec 362 window and posting slots are typically hourly/daily, so
 * the floor rarely delays a post beyond its next slot. Inconclusive
 * rechecks (verification reads failing) defer with doubling backoff
 * and are bounded — max 5, or 24h from the attempt — then fail loud
 * `publish_outcome_unknown`. Never an infinite defer, never a blind
 * republish.
 */
export const PUBLISH_RECHECK_DELAY_SECONDS = 3600;
const PUBLISH_RECHECK_MAX_INCONCLUSIVE = 5;
const PUBLISH_RECHECK_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PUBLISH_RECHECK_INCONCLUSIVE_BASE_SECONDS = 900;

export type FacebookFormat = 'text' | 'image' | 'reel' | 'video' | 'story' | 'carousel';

interface ExtractedError {
  code: number | undefined;
  subcode: number | undefined;
  message: string;
  telemetry: GraphRateLimitTelemetry | undefined;
  isAuthError: boolean;
  isPermanentPolicyError: boolean;
  isPermanentClientError: boolean;
  isRateLimit: boolean;
  /**
   * Full failure diagnostic from the client (failing phase, HTTP status,
   * raw body), when the client recorded one. Carried into the outcome's
   * `detail` by `failureOutcome` so settlement persists it.
   */
  diagnostic: FacebookPublishDiagnostic | undefined;
}

function isRateLimitErrorCode(code?: number, subcode?: number): boolean {
  if (code === undefined) return false;
  if (code === 4 || code === 17 || code === 32 || code === 341 || code === 613) {
    return true;
  }
  if (code === 368 && subcode === 1390008) {
    return true;
  }
  if (code >= 80000 && code <= 80014) {
    return true;
  }
  return false;
}

function numericField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Extracts the Graph error shape from any thrown value. Facebook client
 * failures are `FacebookGraphError`s (flags + telemetry carried on the
 * instance); plain objects with a numeric `code` are read defensively;
 * everything else yields no code and is classified by the fallback in
 * `classifyExtracted` — exactly the old dispatcher's fallback, under
 * which an error with no permanent/auth signal was transient.
 */
function extractError(err: unknown): ExtractedError {
  const rawMessage = err instanceof Error ? err.message : String(err);

  if (err instanceof FacebookGraphError) {
    return {
      code: err.code,
      subcode: err.errorSubcode,
      message: rawMessage,
      telemetry: err.telemetry,
      isAuthError: err.isAuthError,
      isPermanentPolicyError: err.isPermanentPolicyError,
      isPermanentClientError: err.isPermanentClientError,
      isRateLimit: err.isRateLimit,
      diagnostic: err.diagnostic,
    };
  }

  const record = (err ?? {}) as Record<string, unknown>;
  const code = numericField(record.code);
  const subcode =
    numericField(record.error_subcode) ?? numericField(record.errorSubcode) ?? numericField(record.subcode);
  // Spec 155: the raw message is part of the classification — the
  // classifier reads it for the 368 suspension / developer-app rules
  // and the 200 "api access blocked" rule.
  const evaluation = code !== undefined ? evaluateGraphApiError(code, subcode, rawMessage) : null;

  // Plain-object errors may still carry telemetry + a phase
  // diagnostic in the FacebookGraphError shape — read them
  // defensively so a body-less failure still settles with
  // http_<status> and its diagnostic, never bare `unknown`.
  // (Carousel helper errors arrive already wrapped as
  // FacebookGraphError by fb-client.)
  const rawDiagnostic = record.diagnostic as
    | Record<string, unknown>
    | undefined;
  const diagnostic: FacebookPublishDiagnostic | undefined =
    rawDiagnostic && typeof rawDiagnostic.phase === 'string'
      ? {
          phase: rawDiagnostic.phase as FacebookPublishDiagnostic['phase'],
          ...(typeof rawDiagnostic.httpStatus === 'number'
            ? { httpStatus: rawDiagnostic.httpStatus }
            : {}),
          ...(typeof rawDiagnostic.rawBody === 'string'
            ? { rawBody: rawDiagnostic.rawBody }
            : {}),
        }
      : undefined;
  const telemetry = record.telemetry as GraphRateLimitTelemetry | undefined;

  return {
    code,
    subcode,
    message: rawMessage,
    telemetry:
      telemetry && typeof telemetry === 'object' ? telemetry : undefined,
    isAuthError: evaluation?.requiresReauth === true,
    isPermanentPolicyError: code === 368 && (subcode === 4854002 || subcode === 1404082 || subcode === 1404102),
    isPermanentClientError:
      code === 100 ||
      code === 506 ||
      code === 1609005 ||
      code === 382 ||
      code === 1363040 ||
      (code !== undefined && code >= 400 && code < 500 && evaluation?.requiresReauth !== true),
    isRateLimit:
      isRateLimitErrorCode(code, subcode) || (code === 368 && subcode !== 4854002 && subcode !== 1404082 && subcode !== 1404102),
    diagnostic,
  };
}

/**
 * Classifies an extracted error. Priority mirrors the old dispatcher's
 * outcome computation, expressed in the shared taxonomy:
 *   auth      — evaluation requires reauth (190/102) or the Graph
 *               error's auth flag. Spec 155: 10 / 200-299 no longer
 *               require reauth (they are missing-permission / developer-
 *               app states now), so they classify `permanent`, not `auth`;
 *   permanent — permanent policy (368/4854002, 368/1404082, 368/1404102), permanent
 *               client (100, 506, 1609005, 382, 1363040, other 4xx), or any
 *               non-transient evaluation that is not auth;
 *   retryable — transient evaluations, rate-limit codes
 *               (4/17/32/341/613/80000-80014, 368 non-policy), and the
 *               old fallback for unknown errors (no code, or no
 *               permanent/auth signal), which the old dispatcher
 *               treated as transient.
 *
 * The message follows the old dispatcher's rule: for 368 with subcode
 * 4854002, 1404082 or 1404102 the canonical evaluation message replaces the raw
 * Graph message; every other error keeps its raw message.
 */
function classifyExtracted(extracted: ExtractedError): ClassifiedPublishError {
  const { code, subcode } = extracted;
  // Spec 155: pass the message so the classifier's message-dependent
  // rules apply here too — without it a 368 + "suspended" message
  // would still classify retryable (rate-limited) and keep retrying
  // a suspended account.
  const evaluation = code !== undefined ? evaluateGraphApiError(code, subcode, extracted.message) : null;

  const message =
    code === 368 && (subcode === 4854002 || subcode === 1404082 || subcode === 1404102) && evaluation
      ? evaluation.message
      : extracted.message;

  let kind: ClassifiedPublishError['kind'];
  if (extracted.isAuthError || evaluation?.requiresReauth === true) {
    kind = 'auth';
  } else if (
    extracted.isPermanentPolicyError ||
    extracted.isPermanentClientError ||
    (evaluation !== null && !evaluation.isTransient)
  ) {
    kind = 'permanent';
  } else if (
    evaluation?.isTransient === true ||
    extracted.isRateLimit ||
    isRateLimitErrorCode(code, subcode)
  ) {
    kind = 'retryable';
  } else {
    // Old dispatcher fallback: `!isAuth && !isPermanentPolicy &&
    // !isPermanentClient` was transient, for coded and uncoded errors
    // alike (validation errors, transport failures, unknown errors).
    kind = 'retryable';
  }

  return {
    kind,
    // No numeric Graph code (e.g. a body-less HTTP 400): store the HTTP
    // status as the code instead of `unknown`, so the queue item's own
    // error fields carry a real reason. Classification above keys off
    // the numeric code, so this changes no retry/permanent decision.
    code:
      errCodeString(extracted) ??
      (extracted.diagnostic?.httpStatus !== undefined
        ? `http_${extracted.diagnostic.httpStatus}`
        : 'unknown'),
    ...(subcode !== undefined ? { subcode: String(subcode) } : {}),
    message,
    ...(extracted.telemetry?.estimatedTimeToRegainAccessMinutes &&
    extracted.telemetry.estimatedTimeToRegainAccessMinutes > 0
      ? {
          retryDelaySeconds:
            extracted.telemetry.estimatedTimeToRegainAccessMinutes * 60,
        }
      : {}),
  };
}

function errCodeString(extracted: ExtractedError): string | undefined {
  return extracted.code !== undefined ? String(extracted.code) : undefined;
}

/** Maps an old page status onto the unified destination status (spec 120). */
function mapDestinationStatus(
  oldPageStatus: string
): DatabaseDestinationRow['status'] | undefined {
  switch (oldPageStatus) {
    // Spec 356/360: page-restricted and deactivated-page
    // (page_not_accessible) park on the coarse rate_limited status
    // (same 3-day anchor/timed re-probe); the marker distinguishes
    // them. While fresh the destination is unclaimable; after the
    // window the claim flips it active and the next publish
    // re-probes — success reactivates, failure re-parks.
    case 'fb_rate_limited':
    case 'page_restricted':
    case 'page_not_accessible':
      return 'rate_limited';
    case 'invalid_token':
      return 'error';
    case 'page_checkpoint':
      return 'error';
    // Spec 155: the new detail statuses all ride on coarse `error` —
    // the detail lives in the `fb_status` marker (see
    // `targetDestinationFbStatus` on the outcome), not in the coarse
    // status. Queued work pauses on `error` (the readiness check
    // treats it as unclaimable) and is never failed for the error
    // itself.
    case 'missing_page_access':
    case 'missing_permission':
    case 'check_developer_app':
    case 'account_suspended':
    case '2fa_required_on_BM':
      return 'error';
    case 'paused':
      return 'disconnected';
    case 'active':
      return 'active';
    default:
      return undefined;
  }
}

/**
 * Resolves the post's Facebook format from its stored fields. Exported
 * for the spec-301 posting-defaults helper, which needs the same
 * reel-vs-video decision at publish time (the 90-second rule may have
 * converted a reel to a feed video at enqueue).
 */
export function resolveFacebookFormat(item: DatabaseUnifiedQueueItemRow): FacebookFormat {
  const pf = item.platform_format?.trim().toLowerCase();
  switch (pf) {
    case 'text':
    case 'link':
      return 'text';
    case 'image':
    case 'photo':
      return 'image';
    case 'reel':
    case 'reels':
      return 'reel';
    case 'video':
      return 'video';
    case 'story':
    case 'stories':
      return 'story';
    case 'carousel':
      return 'carousel';
    default:
      break;
  }
  // No (recognised) platform format: the normalised kind drives, which
  // is how backfilled rows read (`reel` arrives as kind `video` with
  // platform_format `reel`, handled above; a bare kind `video` is a
  // feed video, matching the old dispatcher's media-type fallback).
  switch (item.kind) {
    case 'text':
      return 'text';
    case 'image':
      return 'image';
    case 'video':
      return 'video';
    case 'story':
      return 'story';
    case 'carousel':
      return 'carousel';
    default:
      return 'video';
  }
}

/**
 * Whether a story item is a photo story. The old dispatcher branched on
 * the claimed row's media type (`image` -> photo story, anything else
 * -> video story). The unified row carries no media-type column, so
 * the signal is, in order: an explicit media type in
 * `platform_options`, a photo/image story format label, then the media
 * URL's image extension — falling back to video, the old default.
 */
function isPhotoStory(item: DatabaseUnifiedQueueItemRow): boolean {
  const options = item.platform_options ?? {};
  const optionMediaType =
    (typeof options.media_type === 'string' && options.media_type) ||
    (typeof options.mediaType === 'string' && options.mediaType) ||
    '';
  if (optionMediaType) return optionMediaType.toLowerCase() === 'image';

  const pf = item.platform_format?.trim().toLowerCase() ?? '';
  if (pf.includes('photo') || pf.includes('image')) return true;
  if (pf.includes('video')) return false;

  const url = (item.media_url ?? '').split('?')[0]?.toLowerCase() ?? '';
  return /\.(?:jpe?g|png|gif|webp|avif)$/.test(url);
}

/**
 * Spec 293: whether this queue item asked for the AI content label.
 * Media formats only (image/reel/video/carousel) — a text or story item never
 * carries the flag (the enqueue boundary refuses it on text), and the
 * flag is the literal `true` in `platform_options`: absent, false, or
 * any other value means off, so old rows and malformed values can
 * never label a post by accident.
 */
function wantsAiGeneratedLabel(
  item: DatabaseUnifiedQueueItemRow,
  format: FacebookFormat
): boolean {
  if (format === 'text' || format === 'story') return false;
  const options = (item.platform_options ?? {}) as Record<string, unknown>;
  // Stored key is camelCase `isAiGenerated` (the enqueue options
  // vocabulary); the Graph field `is_ai_generated` is only the wire
  // name the client sends to Facebook. Do not confuse the two.
  return options.isAiGenerated === true;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class FacebookPublisher implements Publisher {
  readonly platform: Platform = FACEBOOK_PLATFORM;
  private readonly client: IFacebookPublishClient;

  constructor(client: IFacebookPublishClient = new FacebookPublishClient()) {
    this.client = client;
  }

  /**
   * Classifies any error thrown by the Facebook client. Pure and
   * total: never throws. See `classifyExtracted` for the parity rules.
   */
  mapError(err: unknown): ClassifiedPublishError {
    if (err instanceof FacebookPublishOutcomeUnknownError) {
      return {
        kind: 'permanent',
        code: 'publish_outcome_unknown',
        message: err.message,
      };
    }
    if (err instanceof FacebookPublishRecheckRequiredError) {
      return {
        kind: 'retryable',
        code: 'publish_recheck_required',
        message: err.message,
      };
    }
    return classifyExtracted(extractError(err));
  }

  /**
   * Facebook token refresh is interface completeness, not a stub.
   *
   * Spec 121's refresh job NEVER calls a publisher for a Facebook
   * account: Facebook's contracts refresh strategy is
   * `lapse-detection`, and `runRefreshCycle` (apps/worker/src/refresh.ts)
   * handles Facebook rows itself — flipping the account to `expired`
   * once its user token has actually lapsed — before any publisher is
   * looked up. There is no Facebook refresh grant to spend, so the
   * correct implementation returns the supplied tokens unchanged.
   */
  refreshTokens(
    _account: DatabaseSocialAccountRow,
    tokens: PublisherTokenSet
  ): Promise<RefreshedTokenSet> {
    return Promise.resolve({
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? null,
      tokenExpiresAt: tokens.tokenExpiresAt ?? null,
    });
  }

  async publish(
    item: DatabaseUnifiedQueueItemRow,
    destination: DatabaseDestinationRow,
    tokens: PublisherTokenSet
  ): Promise<PublishOutcome> {
    const pageId = destination.external_destination_id;
    const accessToken = tokens.destinationToken ?? '';

    // Old dispatcher: a missing/empty Page token was a direct `failed`
    // outcome with no error code and no status side effects (token
    // decryption itself now happens in the consumer, before publish).
    // The unified vocabulary carries that as a permanent failure with
    // a descriptive code and — like the old outcome — no destination
    // or account status, so no expired cascade fires for it.
    if (!accessToken) {
      return {
        status: 'failed',
        error: {
          kind: 'permanent',
          code: 'missing_destination_token',
          message:
            'Token decryption failed: Access token is missing or page is soft-deleted',
        },
      };
    }

    const format = resolveFacebookFormat(item);
    const effectiveMaxRetries = item.max_retries ?? 3;

    let publishResult: {
      postId: string;
      telemetry?: GraphRateLimitTelemetry | undefined;
      aiLabelAppliedAtPublish?: boolean | undefined;
      carousel?:
        | {
            publishedPhotoCount: number;
            failedPhotoIndexes: number[];
            totalPhotoCount: number;
          }
        | undefined;
    };
    // Spec 364: a stored recheck marker means a previous attempt
    // timed out and the post was not found on Facebook immediately.
    // Recheck after the delay, immediately before any retry publish:
    // found settles published (success tail below completes the
    // first comment / AI label the timed-out attempt never reached),
    // provably absent lets dispatch proceed, not-due/inconclusive
    // defers bounded, malformed/unverifiable fails loud. Dispatch
    // never runs blind past a marker.
    const recheckGate = await this.runDelayedRecheck(
      item,
      format,
      pageId,
      accessToken
    );
    if (recheckGate.outcome) return recheckGate.outcome;
    if (recheckGate.foundResult) {
      publishResult = recheckGate.foundResult;
    } else {
      try {
        publishResult = await this.dispatchByFormat(format, item, pageId, accessToken);
      } catch (err: unknown) {
        return this.failureOutcome(
          err,
          item.retry_count,
          effectiveMaxRetries,
          item.publish_recheck ?? null
        );
      }
    }

    // Spec 323 partial publish: dropped photos settle as
    // published-with-warning (detail + warning text), terminal
    // success — settle never re-queues the dropped photos.
    let carouselWarning: string | undefined;
    let carouselDetail: Record<string, unknown> | undefined;
    if (
      publishResult.carousel &&
      publishResult.carousel.failedPhotoIndexes.length > 0
    ) {
      const { publishedPhotoCount, failedPhotoIndexes, totalPhotoCount } =
        publishResult.carousel;
      carouselWarning = `Published with ${publishedPhotoCount} of ${totalPhotoCount} photos — ${failedPhotoIndexes.length} ${failedPhotoIndexes.length === 1 ? 'photo' : 'photos'} could not be uploaded and ${failedPhotoIndexes.length === 1 ? 'was' : 'were'} left out.`;
      carouselDetail = {
        carousel: {
          publishedPhotoCount,
          failedPhotoIndexes,
          totalPhotoCount,
        },
      };
      console.error(
        `[carousel] item=${item.id} post=${publishResult.postId} published ${publishedPhotoCount}/${totalPhotoCount} photos; dropped indexes ${failedPhotoIndexes.join(',')}`
      );
    }

    // Spec 293: AI content label — the post is live, so the label
    // edit (v27, edit-only) runs on the new post id in this same run.
    // Spec 363: reels are the exception — their label rode the reel
    // finish call (the edit cannot label a reel's video id), so the
    // edit is skipped when dispatch already applied it at publish.
    // A failure here never fails the publish: retrying the publish
    // would double-post, so it settles as published-with-warning (the
    // same shape as the first-comment failure below) — persisted in
    // `detail`, carried in the publish log's warning, and logged
    // loudly in Worker Logs. The step never throws and never flips
    // destination/account status.
    //
    // Spec 358: the label edit and the automated first comment both
    // need only the post id and neither depends on the other, so
    // they run concurrently instead of sequentially holding the
    // consumer slot (media-path cost, 1M posts/day stage 3). Each
    // keeps its own retry policy and best-effort warning shape; the
    // outcome below is identical either way.
    const aiLabelPromise = (async (): Promise<{
      warning?: string;
      detail?: Record<string, unknown>;
    }> => {
      if (!wantsAiGeneratedLabel(item, format)) return {};
      if (publishResult.aiLabelAppliedAtPublish === true) return {};
      try {
        if (typeof this.client.setAiGenerated === 'function') {
          await this.client.setAiGenerated({
            postId: publishResult.postId,
            accessToken,
          });
        }
        return {};
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(
          `[ai-label] item=${item.id} post=${publishResult.postId} failed: ${message}`
        );
        return {
          warning:
            'Published, but the AI content label could not be applied — add it on Facebook for this post.',
          detail: {
            aiLabel: { attempted: true, applied: false, error: message },
          },
        };
      }
    })();

    // Automated first comment — strictly forbidden on stories, exactly
    // as the old dispatcher: 3 attempts, and a failure after the post
    // is live settles as a comment warning on a published outcome,
    // never as a post failure. Spec 357: the comment may carry one
    // image (picked from the workspace pool by the posting-defaults
    // transform) with or without text.
    const firstCommentPromise = (async (): Promise<{
      commentId?: string;
      warning?: string;
    }> => {
      const firstCommentText = item.first_comment?.trim() ?? '';
      const firstCommentImageUrl = item.first_comment_image_url ?? undefined;
      if (
        format === 'story' ||
        (firstCommentText.length === 0 && !firstCommentImageUrl)
      ) {
        return {};
      }
      const comment = await this.postFirstCommentWithRetry({
        postId: publishResult.postId,
        accessToken,
        message: firstCommentText.length > 0 ? firstCommentText : undefined,
        attachmentUrl: firstCommentImageUrl,
        itemId: item.id,
      });
      return {
        ...(comment.commentId ? { commentId: comment.commentId } : {}),
        ...(comment.warning ? { warning: comment.warning } : {}),
      };
    })();

    const [aiLabel, firstComment] = await Promise.all([
      aiLabelPromise,
      firstCommentPromise,
    ]);
    const aiLabelWarning = aiLabel.warning;
    const aiLabelDetail = aiLabel.detail;
    const externalCommentId = firstComment.commentId;
    const commentWarning = firstComment.warning;

    // BUC usage is reported on every published outcome that carried
    // it, as the `rateUsagePct` meter only. There is no cooldown on
    // success: migration 20261102160000 removed the >= 85% pacing
    // trigger, so a high BUC reading never gates the destination.
    let rateUsagePct: number | undefined;
    if (
      publishResult.telemetry?.bucUsageMaxPct !== undefined &&
      publishResult.telemetry.bucUsageMaxPct !== null
    ) {
      rateUsagePct = publishResult.telemetry.bucUsageMaxPct;
    }

    return {
      status: 'published',
      externalPostId: publishResult.postId,
      ...(externalCommentId !== undefined ? { externalCommentId } : {}),
      ...([carouselWarning, aiLabelWarning, commentWarning].filter(Boolean)
        .length > 0
        ? {
            commentWarning: [carouselWarning, aiLabelWarning, commentWarning]
              .filter(Boolean)
              .join(' '),
          }
        : {}),
      ...(aiLabelDetail !== undefined || carouselDetail !== undefined
        ? { detail: { ...carouselDetail, ...aiLabelDetail } }
        : {}),
      ...(rateUsagePct !== undefined ? { rateUsagePct } : {}),
    };
  }

  /**
   * Spec 364 delayed-recheck gate, run before dispatch whenever the
   * item carries a stored marker. Returns exactly one of:
   *   - `outcome`: settle this instead of publishing (deferred while
   *     the delay floor / inconclusive backoff runs, failed loud when
   *     the marker is malformed, unverifiable, or the inconclusive
   *     bound is exhausted);
   *   - `foundResult`: the timed-out post is live on Facebook —
   *     settle published with this id, exactly one publish ever;
   *   - neither: provably absent at the delayed recheck (final read
   *     round complete) — dispatch may proceed, and that settle
   *     clears the marker unless a new one is armed.
   * No marker -> neither, dispatch as today.
   */
  private async runDelayedRecheck(
    item: DatabaseUnifiedQueueItemRow,
    format: FacebookFormat,
    pageId: string,
    accessToken: string
  ): Promise<{
    outcome?: PublishOutcome;
    foundResult?: {
      postId: string;
      aiLabelAppliedAtPublish?: boolean | undefined;
      carousel?:
        | {
            publishedPhotoCount: number;
            failedPhotoIndexes: number[];
            totalPhotoCount: number;
          }
        | undefined;
    };
  }> {
    if (item.publish_recheck === null || item.publish_recheck === undefined) {
      return {};
    }
    const parsed = PublishRecheckSchema.safeParse(item.publish_recheck);
    if (!parsed.success) {
      console.error(
        `[publish-recheck] item=${item.id} malformed marker; refusing blind republish`
      );
      return {
        outcome: {
          status: 'failed',
          error: {
            kind: 'permanent',
            code: 'publish_outcome_unknown',
            message:
              'Publish outcome unknown and the stored recheck marker is malformed. ' +
              'The post may already be live on Facebook; not retrying to avoid a duplicate.',
          },
        },
      };
    }
    const marker: PublishRecheck = parsed.data;
    const nowMs = Date.now();
    const notBeforeMs = Date.parse(marker.notBefore);
    if (nowMs < notBeforeMs) {
      return {
        outcome: {
          status: 'deferred',
          error: {
            kind: 'retryable',
            code: 'publish_recheck_pending',
            message:
              'Previous publish timed out and was not found on Facebook immediately; ' +
              'rechecking on Facebook after a delay before any retry.',
          },
          retryDelaySeconds: Math.max(
            1,
            Math.ceil((notBeforeMs - nowMs) / 1000)
          ),
          publishRecheck: marker,
          detail: { publishRecheck: marker },
        },
      };
    }
    if (typeof this.client.verifyPublishedPost !== 'function') {
      console.error(
        `[publish-recheck] item=${item.id} client cannot verify; refusing blind republish`
      );
      return {
        outcome: {
          status: 'failed',
          error: {
            kind: 'permanent',
            code: 'publish_outcome_unknown',
            message:
              'Publish outcome unknown and this client cannot recheck on Facebook. ' +
              'The post may already be live; not retrying to avoid a duplicate.',
          },
        },
      };
    }
    let found: { postId: string } | null;
    try {
      found = await this.client.verifyPublishedPost({
        pageId,
        accessToken,
        kind: marker.kind,
        caption: marker.caption,
        knownVideoId: marker.knownVideoId,
        attemptStartedAtMs: Date.parse(marker.attemptStartedAt),
      });
    } catch (err: unknown) {
      // Inconclusive verification (reads failing under the same Graph
      // degradation that caused the timeout): defer bounded, never
      // republish. Exhausted bound / stale attempt fails loud.
      const message = err instanceof Error ? err.message : String(err);
      const inconclusiveCount = marker.inconclusiveCount + 1;
      const attemptAgeMs = nowMs - Date.parse(marker.attemptStartedAt);
      if (
        inconclusiveCount > PUBLISH_RECHECK_MAX_INCONCLUSIVE ||
        attemptAgeMs > PUBLISH_RECHECK_MAX_AGE_MS
      ) {
        console.error(
          `[publish-recheck] item=${item.id} inconclusive bound exhausted ` +
            `(count=${inconclusiveCount}); failing loud: ${message}`
        );
        return {
          outcome: {
            status: 'failed',
            error: {
              kind: 'permanent',
              code: 'publish_outcome_unknown',
              message:
                `Publish outcome unknown and delayed rechecks stayed inconclusive: ${message}. ` +
                'The post may already be live on Facebook; not retrying to avoid a duplicate.',
            },
            detail: { publishRecheck: marker },
          },
        };
      }
      const backoffSeconds = Math.min(
        PUBLISH_RECHECK_DELAY_SECONDS,
        PUBLISH_RECHECK_INCONCLUSIVE_BASE_SECONDS *
          2 ** (inconclusiveCount - 1)
      );
      const nextMarker: PublishRecheck = {
        ...marker,
        inconclusiveCount,
        notBefore: new Date(nowMs + backoffSeconds * 1000).toISOString(),
      };
      console.error(
        `[publish-recheck] item=${item.id} recheck inconclusive ` +
          `(count=${inconclusiveCount}); deferring ${backoffSeconds}s: ${message}`
      );
      return {
        outcome: {
          status: 'deferred',
          error: {
            kind: 'retryable',
            code: 'publish_recheck_inconclusive',
            message:
              'Delayed recheck on Facebook was inconclusive; ' +
              'rechecking again after a delay before any retry.',
          },
          retryDelaySeconds: backoffSeconds,
          publishRecheck: nextMarker,
          detail: { publishRecheck: nextMarker },
        },
      };
    }
    if (!found) {
      console.info(
        `[publish-recheck] item=${item.id} provably absent at delayed recheck; retry publish may proceed`
      );
      return {};
    }
    console.info(
      `[publish-recheck] item=${item.id} found live post ${found.postId}; settling published, no republish`
    );
    // The label rode the original publish for reels (spec 363 finish
    // call, incl. the video-format reel fallback); feed formats still
    // need the edit in the success tail. Carousel survivors are
    // unknowable from the listing — report the full set, as spec 362.
    const aiLabelAppliedAtPublish =
      wantsAiGeneratedLabel(item, format) &&
      (format === 'reel' ||
        (format === 'video' &&
          typeof this.client.publishVideo !== 'function'));
    return {
      foundResult: {
        postId: found.postId,
        aiLabelAppliedAtPublish,
        ...(format === 'carousel' && item.carousel_media
          ? {
              carousel: {
                publishedPhotoCount: item.carousel_media.length,
                failedPhotoIndexes: [],
                totalPhotoCount: item.carousel_media.length,
              },
            }
          : {}),
      },
    };
  }

  private async dispatchByFormat(
    format: FacebookFormat,
    item: DatabaseUnifiedQueueItemRow,
    pageId: string,
    accessToken: string
  ): Promise<{
    postId: string;
    telemetry?: GraphRateLimitTelemetry | undefined;
    aiLabelAppliedAtPublish?: boolean | undefined;
    carousel?:
      | {
          publishedPhotoCount: number;
          failedPhotoIndexes: number[];
          totalPhotoCount: number;
        }
      | undefined;
  }> {
    const client = this.client;
    switch (format) {
      case 'text': {
        if (typeof client.publishTextPost === 'function') {
          return client.publishTextPost({
            pageId,
            accessToken,
            message: item.caption,
            linkUrl: item.link_url,
          });
        }
        throw new ValidationError('Facebook client does not support publishTextPost');
      }
      case 'image': {
        if (!item.media_url) {
          throw new ValidationError('Media URL is required for image publishing');
        }
        return client.publishPhoto({
          pageId,
          accessToken,
          imageUrl: item.media_url,
          caption: item.caption,
        });
      }
      case 'reel': {
        if (!item.media_url) {
          throw new ValidationError('Media URL is required for reel publishing');
        }
        const aiLabel = wantsAiGeneratedLabel(item, format);
        const result = await client.publishReel({
          pageId,
          accessToken,
          videoUrl: item.media_url,
          caption: item.caption,
          // Queue / ADU row id, so the [reel-publish] console lines in
          // Cloudflare Worker Logs name the post that failed.
          itemId: item.id,
          // Spec 363: the label rides the reel finish call.
          isAiGenerated: aiLabel,
        });
        return { ...result, aiLabelAppliedAtPublish: aiLabel };
      }
      case 'video': {
        if (!item.media_url) {
          throw new ValidationError('Media URL is required for video publishing');
        }
        if (typeof client.publishVideo === 'function') {
          return client.publishVideo({
            pageId,
            accessToken,
            videoUrl: item.media_url,
            caption: item.caption,
          });
        }
        const aiLabel = wantsAiGeneratedLabel(item, format);
        const result = await client.publishReel({
          pageId,
          accessToken,
          videoUrl: item.media_url,
          caption: item.caption,
          // Same reel path as the 'reel' case: the item id belongs on
          // the [reel-publish] console lines too.
          itemId: item.id,
          // Spec 363: same finish-call label as the 'reel' case.
          isAiGenerated: aiLabel,
        });
        return { ...result, aiLabelAppliedAtPublish: aiLabel };
      }
      case 'story': {
        if (!item.media_url) {
          throw new ValidationError('Media URL is required for story publishing');
        }
        if (isPhotoStory(item)) {
          if (typeof client.publishPhotoStory === 'function') {
            return client.publishPhotoStory({
              pageId,
              accessToken,
              imageUrl: item.media_url,
            });
          }
          throw new ValidationError('Facebook client does not support publishPhotoStory');
        }
        if (typeof client.publishVideoStory === 'function') {
          return client.publishVideoStory({
            pageId,
            accessToken,
            videoUrl: item.media_url,
          });
        }
        throw new ValidationError('Facebook client does not support publishVideoStory');
      }
      case 'carousel': {
        // Spec 323: publish from the ordered list the consumer
        // attached (queue_item_media is authoritative). A missing
        // or short list fails LOUD — it never silently degrades
        // to the primary photo mirrored on the row.
        const media = item.carousel_media;
        if (
          !media ||
          media.length < CAROUSEL_MIN_PHOTOS ||
          media.length > CAROUSEL_MAX_PHOTOS
        ) {
          throw new ValidationError(
            `Carousel queue item ${item.id} has ${media?.length ?? 0} photos in its media list; expected ${CAROUSEL_MIN_PHOTOS}–${CAROUSEL_MAX_PHOTOS}. Refusing to publish from the primary photo alone.`
          );
        }
        if (typeof client.publishCarousel !== 'function') {
          throw new ValidationError('Facebook client does not support publishCarousel');
        }
        const ordered = [...media].sort((a, b) => a.position - b.position);
        const result = await client.publishCarousel({
          pageId,
          accessToken,
          caption: item.caption,
          photoUrls: ordered.map((photo) => photo.media_url),
        });
        return {
          postId: result.postId,
          ...(result.telemetry ? { telemetry: result.telemetry } : {}),
          carousel: {
            publishedPhotoCount: result.publishedPhotoCount,
            failedPhotoIndexes: result.failedPhotoIndexes,
            totalPhotoCount: ordered.length,
          },
        };
      }
      default: {
        throw new ValidationError(`Unsupported post format: ${String(format)}`);
      }
    }
  }

  private async postFirstCommentWithRetry(params: {
    postId: string;
    accessToken: string;
    message?: string | undefined;
    attachmentUrl?: string | undefined;
    itemId: string;
  }): Promise<{ commentId: string | null; warning: string | null }> {
    let attempt = 1;
    for (;;) {
      try {
        const commentRes = await this.client.postComment({
          postId: params.postId,
          accessToken: params.accessToken,
          message: params.message,
          attachmentUrl: params.attachmentUrl,
        });
        return { commentId: commentRes.commentId, warning: null };
      } catch (commentErr: unknown) {
        if (attempt >= FIRST_COMMENT_MAX_ATTEMPTS) {
          const errMsg =
            commentErr instanceof Error ? commentErr.message : String(commentErr);
          // Spec 357 text-only fallback: the image attempts all
          // failed (no comment id ever returned, so no double
          // comment) and there is text — one final attempt without
          // the image so the link still lands. Logged loudly; the
          // warning names the image failure either way.
          if (params.attachmentUrl && params.message) {
            console.error(
              `[FacebookPublisher] First comment image failed for queue item ${params.itemId} (post ${params.postId}) after ${FIRST_COMMENT_MAX_ATTEMPTS} attempts: ${errMsg} — retrying text-only.`
            );
            try {
              const fallback = await this.client.postComment({
                postId: params.postId,
                accessToken: params.accessToken,
                message: params.message,
              });
              return {
                commentId: fallback.commentId,
                warning: `Published post and first comment, but the comment image failed: ${errMsg}`,
              };
            } catch (fallbackErr: unknown) {
              const fallbackMsg =
                fallbackErr instanceof Error
                  ? fallbackErr.message
                  : String(fallbackErr);
              console.warn(
                `[FacebookPublisher] First comment text-only fallback failed for queue item ${params.itemId} (post ${params.postId}):`,
                fallbackErr
              );
              return {
                commentId: null,
                warning: `Published post but first comment failed: ${fallbackMsg}`,
              };
            }
          }
          console.warn(
            `[FacebookPublisher] First comment failed for queue item ${params.itemId} (post ${params.postId}):`,
            commentErr
          );
          return {
            commentId: null,
            warning: `Published post but first comment failed: ${errMsg}`,
          };
        }
        await sleepMs(attempt * FIRST_COMMENT_RETRY_DELAY_MS);
        attempt += 1;
      }
    }
  }

  /**
   * Builds the failure outcome for a publish error, reproducing the old
   * dispatcher's outcome computation field for field:
   *   - status: `retry` only when the error is transient and
   *     retry_count < max_retries, otherwise `failed`;
   *   - retry delay: telemetry regain minutes when present, else
   *     min(3600, 300 * 2^retry_count);
   *   - destination status: the evaluation's non-active page status,
   *     mapped to the unified vocabulary;
   *   - account status: `expired` only when the classifier evaluation
   *     says `expired`. The old dispatcher also expired the account
   *     for any auth error carrying code 190/102, which bypassed the
   *     classifier and expired the account for codes the classifier
   *     deliberately keeps active (190/459, 190/464, 190/492,
   *     190/2069032) — that second disjunct is removed; the
   *     evaluation is the single decision point.
   *   Volume-limit errors (4/17/32/341/613/80000-80014) never park the
   *   page: they retry with the existing backoff and no status flip.
   *   Only the 368 spam throttle (and the temporarily-blocked signal)
   *   marks the destination `rate_limited`, and the settle RPC stamps
   *   the 3-day anchor when it does — there is no cooldown write
   *   (migration 20261102160000).
   */
  private failureOutcome(
    err: unknown,
    retryCount: number,
    effectiveMaxRetries: number,
    priorMarker: PublishRecheck | null = null
  ): PublishOutcome {
    // Spec 364: outcome-unknown, not found on Facebook immediately.
    // Settle a retry (budget consumed, as today) carrying the durable
    // recheck marker — the next attempt rechecks after the delay,
    // immediately before republishing. No retry budget left: failed
    // loud, the post may already be live.
    if (err instanceof FacebookPublishRecheckRequiredError) {
      const marker: PublishRecheck = {
        kind: err.kind,
        caption: err.caption,
        knownVideoId: err.knownVideoId,
        attemptStartedAt: new Date(err.attemptStartedAtMs).toISOString(),
        notBefore: new Date(
          err.attemptStartedAtMs + PUBLISH_RECHECK_DELAY_SECONDS * 1000
        ).toISOString(),
        recheckCount: (priorMarker?.recheckCount ?? 0) + 1,
        inconclusiveCount: 0,
      };
      if (retryCount >= effectiveMaxRetries) {
        return {
          status: 'failed',
          error: {
            kind: 'permanent',
            code: 'publish_outcome_unknown',
            message:
              `${err.message} No retry budget remains to recheck.`,
          },
          detail: {
            publishRecheck: marker,
            ...(err.phase !== undefined ? { phase: err.phase } : {}),
          },
        };
      }
      return {
        status: 'retry',
        error: {
          kind: 'retryable',
          code: 'publish_recheck_required',
          message: err.message,
        },
        retryDelaySeconds: PUBLISH_RECHECK_DELAY_SECONDS,
        publishRecheck: marker,
        detail: {
          publishRecheck: marker,
          ...(err.phase !== undefined ? { phase: err.phase } : {}),
        },
      };
    }
    // Spec 362: outcome-unknown and unverifiable (story / empty
    // caption) — settle failed loud, never retry. A blind retry is
    // exactly what duplicated posts on Mysteries Mapped; the post
    // may already be live and only a human/Facebook check can say.
    if (err instanceof FacebookPublishOutcomeUnknownError) {
      return {
        status: 'failed',
        error: {
          kind: 'permanent',
          code: 'publish_outcome_unknown',
          message: err.message,
        },
        ...(err.phase !== undefined
          ? { detail: { phase: err.phase } }
          : {}),
      };
    }
    const extracted = extractError(err);
    const classified = classifyExtracted(extracted);
    const { code, subcode } = extracted;
    // Spec 155: pass the message — the classifier's message-dependent
    // rules (368 suspension / developer-app, 200 "api access blocked")
    // only fire with it.
    const evaluation = code !== undefined ? evaluateGraphApiError(code, subcode, extracted.message) : null;

    // Spec 155: the page is gone — no numeric code (e.g. a body-less
    // HTTP 404) or an unmapped one, but the message / HTTP status says
    // the page no longer exists. Only when the classifier had no
    // opinion: a mapped evaluation (even `active`, e.g. a content
    // error) is never overridden by the message.
    const pageGone =
      evaluation === null &&
      isPageGoneSignal(extracted.message, extracted.diagnostic?.httpStatus);

    let targetDestinationStatus: DatabaseDestinationRow['status'] | undefined;
    let targetDestinationFbStatus: PublishOutcome['targetDestinationFbStatus'];
    if (pageGone) {
      // Spec 360: park timed like the coded 190 deactivated-page
      // branch, so an uncoded page-gone also re-probes after 3 days.
      targetDestinationStatus = 'rate_limited';
      targetDestinationFbStatus = 'page_not_accessible';
    } else if (evaluation?.pageStatus && evaluation.pageStatus !== 'active') {
      targetDestinationStatus = mapDestinationStatus(evaluation.pageStatus);
      // The detail marker rides with the coarse status: a detail
      // status sets it, `fb_rate_limited` clears it (its anchor is
      // `rate_limited_at`). An `active` evaluation leaves both the
      // status and the marker untouched — a failure that says nothing
      // about the page must not disturb either.
      targetDestinationFbStatus = destinationFbStatusMarker(evaluation.pageStatus);
    } else if (code === 368 && subcode === 1390008) {
      targetDestinationStatus = 'rate_limited';
      // Rate-limited clears any stale detail marker — the anchor is
      // `rate_limited_at`, and a leftover marker would resurface as
      // the wrong status if the page later flips to `error`.
      targetDestinationFbStatus = null;
    }
    // `active` is not a side effect: the old outcome left the page
    // status untouched for active evaluations.
    if (targetDestinationStatus === 'active') {
      targetDestinationStatus = undefined;
    }

    // Settlement side-effect vocabulary, not the row vocabulary
    // (spec 248): a publisher only ever expires an account, so the
    // local is typed as the outcome's field — the widened row status
    // ('disconnected' included) must not flow into the settle args.
    let targetAccountStatus: PublishOutcome['targetAccountStatus'];
    // Classifier-only: expire the account only when the evaluation
    // says expired. (The legacy `isAuthError && (190 || 102)`
    // disjunct bypassed the classifier and expired the account for
    // 190/459, 190/464, 190/492 and 190/2069032, whose evaluations
    // keep the account active.)
    const isAccountExpired = evaluation?.accountStatus === 'expired';
    if (isAccountExpired) {
      targetAccountStatus = 'expired';
    }

    const isTransient = classified.kind === 'retryable';
    // Content codes 100 / 1609005 (media Facebook couldn't fetch, link
    // scraper failure) are permanent by classification, but the owner
    // overruled that: they retry ×2, then fail — media-fetch failures
    // are sometimes transient. The ×2 cap is independent of the tick's
    // outer 5 budget: retry while retryCount < 2, failed at 2. `kind`
    // stays the terminal classification; `status` carries the retry
    // disposition.
    const isContentRetryCode = code === 100 || code === 1609005;
    const canRetry =
      (isTransient && retryCount < effectiveMaxRetries) ||
      (isContentRetryCode && retryCount < 2);

    const detail =
      extracted.diagnostic !== undefined
        ? diagnosticToDetail(extracted.diagnostic)
        : undefined;

    let retryDelaySeconds: number | undefined;

    if (canRetry) {
      if (
        extracted.telemetry?.estimatedTimeToRegainAccessMinutes &&
        extracted.telemetry.estimatedTimeToRegainAccessMinutes > 0
      ) {
        retryDelaySeconds = extracted.telemetry.estimatedTimeToRegainAccessMinutes * 60;
      } else {
        retryDelaySeconds = Math.min(
          DISPATCH_RETRY_MAX_DELAY_SECONDS,
          DISPATCH_RETRY_BASE_DELAY_SECONDS * Math.pow(2, retryCount || 0)
        );
      }
    }

    return {
      status: canRetry ? 'retry' : 'failed',
      error: classified,
      // Full failure diagnostic (phase, HTTP status, raw body, both
      // upload attempts when both failed) — the consumer settles it into
      // `publish_logs.detail` via `p_detail`, so a body-less 400 is never
      // again stored with nothing but code `unknown` to go on.
      ...(detail !== undefined ? { detail } : {}),
      ...(retryDelaySeconds !== undefined ? { retryDelaySeconds } : {}),
      ...(targetDestinationStatus !== undefined ? { targetDestinationStatus } : {}),
      ...(targetDestinationFbStatus !== undefined ? { targetDestinationFbStatus } : {}),
      ...(targetAccountStatus !== undefined ? { targetAccountStatus } : {}),
    };
  }
}

/** Turns a client diagnostic into the outcome's `detail` record. */
function diagnosticToDetail(
  diagnostic: FacebookPublishDiagnostic
): Record<string, unknown> {
  return {
    phase: diagnostic.phase,
    ...(diagnostic.httpStatus !== undefined ? { httpStatus: diagnostic.httpStatus } : {}),
    ...(diagnostic.rawBody !== undefined ? { rawBody: diagnostic.rawBody } : {}),
    ...(diagnostic.attempts !== undefined ? { attempts: diagnostic.attempts } : {}),
  };
}
