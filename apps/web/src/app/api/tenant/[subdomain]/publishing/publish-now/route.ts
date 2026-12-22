import { type NextRequest, NextResponse } from 'next/server';
import {
  composerTextLimitForType,
  decryptToken,
  evaluateGraphApiError,
  fetchAllFacebookPages,
  getTokenEncryptionKey,
  isFacebookAccountRestricted,
  publishFacebookCarouselPost,
  PublishNowRequestSchema,
  PublishNowResponseSchema,
  publishNowValidationMessage,
  setFacebookAiGeneratedLabel,
  type CarouselPhotoInput,
  type PublishNowMedia,
  type PublishNowResult,
} from '@fbuploadpro/contracts';
import { getSupabaseAdminClient } from '@/lib/auth/clients';
import { resolveSocialRouteContext } from '@/lib/connect/session';
import {
  claimIdempotencyResult,
  completeIdempotencyResult,
  lookupIdempotencyResult,
  parseIdempotencyKeyHeader,
  releaseIdempotencyClaim,
  storeIdempotencyResult,
  updateIdempotencyResult,
  type IdempotencyScope,
} from '@/lib/publishing/idempotency';
import {
  bodyTooLargeResponse,
  LARGE_JSON_BODY_LIMIT_BYTES,
  readJsonBody,
} from '@/lib/request-body';
import { getPublicBaseUrl, getStorageService, encodeStorageKey } from '@/lib/storage';
import { logServerError, trackServerEvent } from '@/lib/server-analytics';
import {
  deletePostOwnedBytesBestEffort,
  isPostOwnedStorageKey,
} from '@/lib/publishing/post-owned-media';
import {
  assertPaidPlan,
  SubscriptionGateError,
} from '@/lib/billing/entitlement';

/**
 * POST /api/tenant/[subdomain]/publishing/publish-now
 *
 * Direct, synchronous, multi-page Facebook publish that saves
 * nothing to the database except the idempotency record. It
 * deliberately does NOT use destination-queue (which inserts
 * queue_items), does NOT use the publish-now re-time routes
 * (which never call Facebook), and does NOT write publish-log,
 * destination, media, or posting-slot rows. The only other
 * database access here is READS: the account's encrypted token,
 * and (for library media) the media row's URL for ownership +
 * URL resolution.
 *
 * Per target, the page token is obtained transiently: the account
 * token is decrypted server-side, Graph /me/accounts is re-queried
 * (exactly as the discover route does), the matching page's token
 * is used in memory only, and it is never sent to the browser and
 * never stored. Publishing continues to the remaining pages even
 * when one fails; the response carries one result per target.
 *
 * Graph calls mirror the worker's Facebook publisher shapes
 * (apps/worker/src/fb-client.ts): text → /feed, photo → /photos,
 * video → /videos, reel → 3-phase /video_reels, each publish
 * mutating call made exactly once per page (single-attempt).
 *
 * Audit BG16 (owner decision 2026-10-30): this route honours the
 * `Idempotency-Key` header (action `publish-now`, same
 * idempotency_keys pattern as PR #29). A resend with a known key
 * returns the STORED results without re-executing, so a
 * response-lost retry cannot duplicate already-published pages.
 * A result is stored when at least one target published (partial
 * success counts — that is exactly the case a retry must not
 * re-publish); when nothing published, nothing is stored, so a
 * fresh retry with the same key executes again. A stored result
 * whose first comment failed is the one exception to blind replay:
 * a resend carrying the same first comment retries ONLY the
 * comment against the stored post id, never re-publishes the post.
 * Absent a key, behaviour is unchanged (no replay possible) — the
 * UI therefore sends one stable key per publish run, and a fresh
 * key for a deliberate retry of failed pages. Account-state
 * behaviour is unchanged by this change (Publish Now still
 * ignores destinations/status/expiry by owner decision).
 *
 * Two deliberate divergences from the worker, both from the
 * uniform code-1 failures on the preview: (1) before attempting,
 * the route checks the publish rights Facebook itself reports —
 * the page's `tasks` from /me/accounts and an explicit
 * `pages_manage_posts` decline on /me/permissions — and fails a
 * page fast with a specific reason when the right is clearly
 * absent, instead of attempting and surfacing generic code 1;
 * (2) photos are uploaded as bytes (multipart `source`) rather
 * than handing Facebook a URL to fetch, because a fresh temporary
 * R2 object is the one media URL the worker never proves
 * Facebook can fetch. Videos keep the worker's `file_url` shape
 * but are reachability-checked first (see below).
 */

const GRAPH_BASE_URL = 'https://graph.facebook.com/v26.0';
const GRAPH_TIMEOUT_MS = 60_000;
const MEDIA_FETCH_TIMEOUT_MS = 300_000;

type PublishNowStep =
  | 'discover'
  | 'feed'
  | 'photos'
  | 'videos'
  | 'reel-start'
  | 'reel-upload'
  | 'reel-finish'
  | 'media-fetch'
  | 'precheck'
  | 'publish';

const PUBLISH_NOW_STEPS: ReadonlySet<string> = new Set([
  'discover',
  'feed',
  'photos',
  'videos',
  'reel-start',
  'reel-upload',
  'reel-finish',
  'media-fetch',
  'precheck',
  'publish',
]);

/** Structured failure info for one publish attempt. Never carries a token. */
interface GraphFailure {
  code?: number | undefined;
  subcode?: number | undefined;
  message: string;
  step?: PublishNowStep | undefined;
  httpStatus?: number | undefined;
  fbtraceId?: string | undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function toGraphFailure(error: unknown): GraphFailure {
  const record = (error ?? {}) as Record<string, unknown>;
  const message =
    nonEmptyString(record.message) ?? 'Publishing failed. Please try again.';
  const stepValue = record.step;
  const step =
    typeof stepValue === 'string' && PUBLISH_NOW_STEPS.has(stepValue)
      ? (stepValue as PublishNowStep)
      : undefined;
  return {
    code: finiteNumber(record.code),
    subcode: finiteNumber(record.subcode),
    message,
    step,
    // Discovery helpers attach `.status`; Graph calls attach `.httpStatus`.
    httpStatus: finiteNumber(record.httpStatus) ?? finiteNumber(record.status),
    fbtraceId: nonEmptyString(record.fbtraceId),
  };
}

/** Attach a publish step to an Error without changing its message. */
function steppedError(message: string, step: PublishNowStep): Error {
  const error = new Error(message);
  (error as unknown as Record<string, unknown>).step = step;
  return error;
}

/**
 * Plain-language reason for Meta's active account restriction
 * (Graph code 1, subcodes 2424009 / 1404078). The restriction is
 * account-level and Meta does not return its specific reason via
 * the API, so no specific reason is claimed here. This check runs
 * before the generic fallback so the restriction is never reported
 * as "An unknown error occurred".
 */
const ACCOUNT_RESTRICTED_MESSAGE =
  "Facebook has restricted this account from posting. Check Account Status on Facebook for the reason and to appeal — retrying won't work until the restriction is lifted.";

/**
 * Restriction detection lives in contracts (shared with Auto Repost) so
 * the subcode list cannot drift between features. Publish Now keeps its
 * own approved copy above and its exact historical semantics (structured
 * codes only — no message fallback); only the detection is shared.
 */
function isAccountRestricted(failure: GraphFailure): boolean {
  return isFacebookAccountRestricted(failure, { messageFallback: false });
}

/** Friendly, user-facing reason for a Graph failure (never a raw dump). */
function friendlyReason(error: unknown): string {
  const failure = toGraphFailure(error);
  if (isAccountRestricted(failure)) return ACCOUNT_RESTRICTED_MESSAGE;
  if (failure.code !== undefined) {
    const evaluation = evaluateGraphApiError(
      failure.code,
      failure.subcode,
      failure.message
    );
    if (evaluation?.message) return evaluation.message;
  }
  return failure.message;
}

async function graphPost(
  url: string,
  accessToken: string,
  body: Record<string, unknown>,
  step: PublishNowStep
): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
  });
  const data = (await response.json().catch(() => ({}))) as {
    error?: {
      message?: string;
      code?: number;
      error_subcode?: number;
      fbtrace_id?: string;
    };
  } & Record<string, unknown>;
  if (!response.ok || data.error) {
    throw {
      message: data.error?.message ?? 'Facebook could not complete this request. Please try again.',
      code: data.error?.code,
      subcode: data.error?.error_subcode,
      step,
      httpStatus: response.status,
      fbtraceId: data.error?.fbtrace_id,
    };
  }
  return data;
}

/**
 * First comment, old Direct Post mechanics: after a page's post
 * succeeds, POST /{postId}/comments with the page token and the
 * trimmed message. A failure here throws like a Graph failure but
 * is caught by the caller and reported as a WARNING on an
 * otherwise published row — it never fails the post, because the
 * post already published.
 */
async function postFirstComment(params: {
  postId: string;
  pageToken: string;
  message: string;
}): Promise<void> {
  const response = await fetch(
    `${GRAPH_BASE_URL}/${encodeURIComponent(params.postId)}/comments`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.pageToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message: params.message }),
      signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
    }
  );
  const data = (await response.json().catch(() => ({}))) as {
    error?: {
      message?: string;
      code?: number;
      error_subcode?: number;
      fbtrace_id?: string;
    };
  };
  if (!response.ok || data.error) {
    throw {
      message: data.error?.message ?? 'Facebook could not complete this request. Please try again.',
      code: data.error?.code,
      subcode: data.error?.error_subcode,
      httpStatus: response.status,
      fbtraceId: data.error?.fbtrace_id,
    };
  }
}

/**
 * Page-level publish rights, from the `tasks` array Facebook returns
 * on /me/accounts. Publishing needs the CREATE_CONTENT task (or
 * MANAGE, which implies it). This is deliberately strict in only
 * one direction: a non-empty tasks list that lacks both is a
 * definite "cannot post" — fail fast with an actionable reason
 * instead of attempting and surfacing Facebook's generic code 1.
 * A missing/empty tasks list is unknown, not a denial — attempt
 * as before rather than blocking a page on absent data.
 */
function hasPublishTask(tasks: unknown): boolean | null {
  if (!Array.isArray(tasks) || tasks.length === 0) return null;
  const normalized = tasks
    .filter((task): task is string => typeof task === 'string')
    .map((task) => task.toUpperCase());
  if (normalized.length === 0) return null;
  return normalized.includes('CREATE_CONTENT') || normalized.includes('MANAGE');
}

/**
 * Whether the account's user token explicitly declined
 * `pages_manage_posts` (server-side GET /me/permissions). Only an
 * explicit 'declined' counts — a missing entry or a failed lookup
 * is unknown and must not block publishing.
 */
async function pagesManagePostsDeclined(accountToken: string): Promise<boolean> {
  try {
    const response = await fetch(
      'https://graph.facebook.com/v26.0/me/permissions?fields=permission,status',
      {
        headers: { Authorization: `Bearer ${accountToken}` },
        signal: AbortSignal.timeout(15_000),
      }
    );
    if (!response.ok) return false;
    const data = (await response.json().catch(() => ({}))) as {
      data?: Array<{ permission?: string; status?: string }>;
    };
    const entry = (data.data ?? []).find(
      (item) => item.permission === 'pages_manage_posts'
    );
    return entry?.status === 'declined';
  } catch {
    return false;
  }
}

/**
 * Server-side reachability check for a media URL that Facebook is
 * asked to fetch (feed videos use `file_url`). A HEAD that the host
 * rejects (405/501) falls back to a ranged GET. A network error or
 * a non-2xx/3xx answer means the URL is not fetchable — fail fast
 * with a specific reason rather than letting Facebook return its
 * generic code 1 for every page. Photos do not need this: they are
 * uploaded as bytes below, so their fetch failure surfaces there.
 */
async function mediaUrlReachable(mediaUrl: string): Promise<boolean> {
  try {
    const head = await fetch(mediaUrl, {
      method: 'HEAD',
      signal: AbortSignal.timeout(15_000),
    });
    if (head.ok) return true;
    if (head.status === 405 || head.status === 501) {
      const ranged = await fetch(mediaUrl, {
        headers: { Range: 'bytes=0-0' },
        signal: AbortSignal.timeout(15_000),
      });
      return ranged.ok;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Photo upload by bytes, not by Facebook-fetched URL. The worker
 * proves `url` works for library media it already serves, but a
 * Publish Now photo can also be a fresh temporary R2 object whose
 * public URL Facebook may not fetch (custom-domain or propagation
 * quirks) — and when that fetch fails Facebook answers with its
 * generic code 1, which tells the user nothing. The server can
 * reach the R2 public URL, so it fetches the bytes and uploads
 * them as multipart `source` (a documented /photos shape) instead.
 * A fetch failure here is a specific media-fetch failure, not a
 * per-page Facebook rejection, and the publish call itself is
 * still exactly one attempt.
 */
/**
 * Fetch one photo's bytes server-side for a multipart upload.
 * Throws a stepped media-fetch error: unreachable bytes, an empty
 * body, or a photo over Facebook's 30 MB photo limit.
 */
async function fetchPhotoBytes(mediaUrl: string): Promise<{
  bytes: Uint8Array;
  contentType: string;
  filename: string;
}> {
  let mediaRes: Response;
  try {
    mediaRes = await fetch(mediaUrl, {
      signal: AbortSignal.timeout(MEDIA_FETCH_TIMEOUT_MS),
    });
  } catch {
    throw steppedError(
      'The photo could not be uploaded to Facebook. Please re-attach the photo and try again.',
      'media-fetch'
    );
  }
  if (!mediaRes.ok || !mediaRes.body) {
    throw steppedError(
      'The photo could not be uploaded to Facebook. Please re-attach the photo and try again.',
      'media-fetch'
    );
  }
  const contentLength = mediaRes.headers.get('content-length');
  const size = contentLength ? Number.parseInt(contentLength, 10) : Number.NaN;
  if (Number.isFinite(size) && size > 30_000_000) {
    throw steppedError(
      'This photo is too large to upload. Choose a smaller photo and try again.',
      'media-fetch'
    );
  }
  const buffer = await mediaRes.arrayBuffer();
  if (buffer.byteLength === 0) {
    throw steppedError(
      'The photo could not be uploaded to Facebook. Please re-attach the photo and try again.',
      'media-fetch'
    );
  }
  if (buffer.byteLength > 30_000_000) {
    throw steppedError(
      'This photo is too large to upload. Choose a smaller photo and try again.',
      'media-fetch'
    );
  }
  return {
    bytes: new Uint8Array(buffer),
    contentType: mediaRes.headers.get('content-type') ?? 'image/jpeg',
    filename:
      new URL(mediaUrl).pathname.split('/').filter(Boolean).pop() ?? 'photo.jpg',
  };
}

async function publishPhotoWithBytes(params: {
  pageId: string;
  pageToken: string;
  caption: string;
  mediaUrl: string;
}): Promise<string> {
  const { pageId, pageToken, caption, mediaUrl } = params;
  const { bytes, contentType, filename } = await fetchPhotoBytes(mediaUrl);
  const form = new FormData();
  form.append('source', new Blob([bytes as BlobPart], { type: contentType }), filename);
  form.append('caption', caption);
  form.append('published', 'true');
  const response = await fetch(
    `${GRAPH_BASE_URL}/${encodeURIComponent(pageId)}/photos`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${pageToken}` },
      body: form,
      signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
    }
  );
  const data = (await response.json().catch(() => ({}))) as {
    post_id?: string;
    id?: string;
    error?: {
      message?: string;
      code?: number;
      error_subcode?: number;
      fbtrace_id?: string;
    };
  };
  if (!response.ok || data.error) {
    throw {
      message: data.error?.message ?? 'Facebook could not complete this request. Please try again.',
      code: data.error?.code,
      subcode: data.error?.error_subcode,
      step: 'photos' as PublishNowStep,
      httpStatus: response.status,
      fbtraceId: data.error?.fbtrace_id,
    };
  }
  const postId = data.post_id ?? data.id;
  if (typeof postId !== 'string' || !postId) {
    throw steppedError('The photo post could not be completed. Please try again.', 'photos');
  }
  return postId;
}

/**
 * Carousel publish for one page (spec 328): fetch every photo's
 * bytes in parallel (same bytes-not-URL reasoning as the single
 * photo path), then hand the survivors to the shared helper,
 * which parallelizes the unpublished uploads and makes the single
 * feed post. A photo whose bytes cannot be fetched (or is over
 * 30 MB) is a failed photo for THIS page — the post still
 * publishes with the rest, even one survivor. Zero survivors
 * fails the page with the first photo's media-fetch reason.
 */
async function publishCarouselWithBytes(params: {
  pageId: string;
  pageToken: string;
  caption: string;
  mediaUrls: string[];
}): Promise<{
  postId: string;
  publishedPhotoCount: number;
  requestedPhotoCount: number;
}> {
  const fetched = await Promise.allSettled(
    params.mediaUrls.map((mediaUrl) => fetchPhotoBytes(mediaUrl))
  );
  const photos: CarouselPhotoInput[] = [];
  let firstFetchFailure: unknown = null;
  for (const result of fetched) {
    if (result.status === 'fulfilled') {
      photos.push({
        kind: 'bytes',
        bytes: result.value.bytes,
        contentType: result.value.contentType,
      });
    } else if (firstFetchFailure === null) {
      firstFetchFailure = result.reason;
    }
  }
  if (photos.length === 0) {
    throw firstFetchFailure;
  }
  const published = await publishFacebookCarouselPost(
    {
      pageId: params.pageId,
      accessToken: params.pageToken,
      caption: params.caption,
      photos,
    },
    { fetch: (input, init) => fetch(input, init), timeoutMs: GRAPH_TIMEOUT_MS }
  );
  return {
    postId: published.postId,
    publishedPhotoCount: published.publishedPhotoCount,
    requestedPhotoCount: params.mediaUrls.length,
  };
}

interface PublishToPageResult {
  postId: string;
  /** Carousel only (spec 328); null for every other type. */
  publishedPhotoCount: number | null;
  requestedPhotoCount: number | null;
}

async function publishToPage(params: {
  pageId: string;
  pageToken: string;
  type: 'text' | 'image' | 'reel' | 'video' | 'carousel';
  caption: string;
  mediaUrl: string | null;
  mediaUrls: string[];
}): Promise<PublishToPageResult> {
  const { pageId, pageToken, type, caption, mediaUrl, mediaUrls } = params;
  const encodedPageId = encodeURIComponent(pageId);
  // `step` tracks the phase in progress so a failure that carries no
  // step of its own (a local throw, a fetch abort) is still reported
  // with the phase it failed in. Graph failures already carry their
  // step from graphPost and are left untouched.
  let step: PublishNowStep = 'publish';
  try {
    if (type === 'text') {
      step = 'feed';
      const data = await graphPost(
        `${GRAPH_BASE_URL}/${encodedPageId}/feed`,
        pageToken,
        { message: caption },
        step
      );
      if (typeof data.id !== 'string' || !data.id) {
        throw steppedError('The post could not be completed. Please try again.', step);
      }
      return { postId: data.id, publishedPhotoCount: null, requestedPhotoCount: null };
    }
    if (type === 'carousel') {
      step = 'photos';
      if (mediaUrls.length === 0) {
        throw steppedError('A carousel post needs 2 to 10 photos.', step);
      }
      return publishCarouselWithBytes({ pageId, pageToken, caption, mediaUrls });
    }
    if (type === 'image') {
      step = 'photos';
      if (!mediaUrl) throw steppedError('An image is required for an image post.', step);
      // Bytes, not a Facebook-fetched URL (see publishPhotoWithBytes).
      const postId = await publishPhotoWithBytes({
        pageId,
        pageToken,
        caption,
        mediaUrl,
      });
      return { postId, publishedPhotoCount: null, requestedPhotoCount: null };
    }
    if (type === 'video') {
      step = 'videos';
      if (!mediaUrl) throw steppedError('A video is required for a video post.', step);
      const data = await graphPost(
        `${GRAPH_BASE_URL}/${encodedPageId}/videos`,
        pageToken,
        { file_url: mediaUrl, description: caption },
        step
      );
      if (typeof data.id !== 'string' || !data.id) {
        throw steppedError('The video post could not be completed. Please try again.', step);
      }
      return { postId: data.id, publishedPhotoCount: null, requestedPhotoCount: null };
    }
    // Reel: 3-phase upload, same shape as the worker's fb-client.
    step = 'reel-start';
    if (!mediaUrl) throw steppedError('A video is required for a reel.', step);
    const start = await graphPost(
      `${GRAPH_BASE_URL}/${encodedPageId}/video_reels`,
      pageToken,
      { upload_phase: 'start' },
      step
    );
    const videoId = start.video_id;
    const uploadUrl = start.upload_url;
    if (typeof videoId !== 'string' || !videoId || typeof uploadUrl !== 'string' || !uploadUrl) {
      throw steppedError('The reel could not be uploaded. Please try again.', step);
    }
    step = 'media-fetch';
    let videoRes: Response;
    try {
      videoRes = await fetch(mediaUrl, {
        signal: AbortSignal.timeout(MEDIA_FETCH_TIMEOUT_MS),
      });
    } catch {
      throw steppedError('The video could not be uploaded to Facebook.', step);
    }
    if (!videoRes.ok || !videoRes.body) {
      throw steppedError('The video could not be uploaded to Facebook.', step);
    }
    step = 'reel-upload';
    // The upload host is rupload, not graph: the worker's
    // streamVideoUpload uses `OAuth` here, not `Bearer`.
    const uploadRes = await fetch(
      uploadUrl,
      {
        method: 'POST',
        headers: {
          Authorization: `OAuth ${pageToken}`,
          offset: '0',
          'Content-Type': 'application/octet-stream',
        },
        body: videoRes.body,
        duplex: 'half',
      } as RequestInit
    );
    if (!uploadRes.ok) {
      const uploadData = (await uploadRes.json().catch(() => ({}))) as {
        error?: {
          message?: string;
          code?: number;
          error_subcode?: number;
          fbtrace_id?: string;
        };
      };
      throw {
        message: uploadData.error?.message ?? 'The reel could not be uploaded. Please try again.',
        code: uploadData.error?.code,
        subcode: uploadData.error?.error_subcode,
        step,
        httpStatus: uploadRes.status,
        fbtraceId: uploadData.error?.fbtrace_id,
      };
    }
    step = 'reel-finish';
    const finish = await graphPost(
      `${GRAPH_BASE_URL}/${encodedPageId}/video_reels`,
      pageToken,
      {
        upload_phase: 'finish',
        video_state: 'PUBLISHED',
        description: caption,
        video_id: videoId,
      },
      step
    );
    const postId = finish.post_id ?? finish.id ?? finish.video_id ?? videoId;
    if (typeof postId !== 'string' || !postId) {
      throw steppedError('The reel could not be completed. Please try again.', step);
    }
    return { postId, publishedPhotoCount: null, requestedPhotoCount: null };
  } catch (error) {
    // Attach the phase in progress only when the failure does not
    // already carry a step (Graph failures from graphPost do).
    const record = error as Record<string, unknown> | null;
    if (record && typeof record === 'object' && typeof record.step !== 'string') {
      (record as Record<string, unknown>).step = step;
    }
    throw error;
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  const routeContext = await resolveSocialRouteContext(request, subdomain);
  if (routeContext.errorResponse) return routeContext.errorResponse;
  const { session, workspaceId } = routeContext;

  // BG16: a present-but-malformed key is a client bug — reject
  // fail-loud before any execution, never treat it as "no key".
  const headerKey = parseIdempotencyKeyHeader(request.headers);
  if (headerKey.invalid) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', message: 'The idempotency key is invalid. Please try again.' },
      { status: 400 }
    );
  }
  const idempotencyScope: IdempotencyScope | null = headerKey.key
    ? {
        workspaceId,
        userId: session.userId,
        action: 'publish-now',
        key: headerKey.key,
      }
    : null;

  const supabase = getSupabaseAdminClient();
  if (!supabase) {
    return NextResponse.json(
      { error: 'Something went wrong. Please try again.' },
      { status: 503 }
    );
  }

  const bodyResult = await readJsonBody(request, LARGE_JSON_BODY_LIMIT_BYTES);
  if (!bodyResult.ok) {
    if (bodyResult.reason === 'too-large') return bodyTooLargeResponse();
    return NextResponse.json(
      { error: 'INVALID_REQUEST', message: 'The request could not be understood. Please try again.' },
      { status: 400 }
    );
  }
  const parsed = PublishNowRequestSchema.safeParse(bodyResult.value);
  if (!parsed.success) {
    // Never a bare code: the message names the actual problem in
    // plain language (see publishNowValidationMessage); details
    // are kept alongside for debugging, never as the display text.
    return NextResponse.json(
      {
        error: 'INVALID_REQUEST',
        message: publishNowValidationMessage(parsed.error),
        details: parsed.error.flatten(),
      },
      { status: 400 }
    );
  }
  const {
    caption,
    postType,
    firstComment,
    aiGeneratedLabel,
    keepMedia,
    targets,
    media,
    mediaList,
  } = parsed.data;

  // Subscription gate, server-side, before any Facebook call:
  // Publish Now is unlimited (owner decision 2026-10-31): the
  // ONLY gate is an active paid period. There is no per-page cap
  // and no usage registration — a paid user may publish now to
  // any number of pages regardless of bought units. Admins are
  // not gated. A gate failure fails the whole request.
  if (session.role !== 'admin') {
    try {
      await assertPaidPlan(supabase, session.userId);
    } catch (err) {
      if (err instanceof SubscriptionGateError) {
        const status = err.code === 'SUBSCRIPTION_REQUIRED' ? 403 : 500;
        return NextResponse.json({ error: err.code, message: err.message }, { status });
      }
      throw err;
    }
  }

  const trimmedFirstComment = firstComment?.trim() || undefined;

  // Explicit type decides emptiness: text needs caption, every
  // other type needs media (the composer clears media on a type
  // switch, so a text post never carries media).
  if (postType === 'text' && caption.trim().length === 0) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', message: 'A text post needs text.' },
      { status: 400 }
    );
  }
  if (postType === 'carousel' && !mediaList) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', message: 'A carousel post needs 2 to 10 photos.' },
      { status: 400 }
    );
  }
  if (postType !== 'text' && postType !== 'carousel' && !media) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', message: 'This post type needs media.' },
      { status: 400 }
    );
  }

  // Explicit type + limit: the picked type is the type published.
  const limit = composerTextLimitForType(postType);
  if (caption.length > limit) {
    return NextResponse.json(
      {
        error: 'INVALID_REQUEST',
        message: `Text exceeds the ${limit.toLocaleString('en-US')}-character limit`,
      },
      { status: 400 }
    );
  }

  // Resolve media URLs server-side — never from the client.
  // Post-owned media (media/posting separation): the key must sit
  // under the caller's own post-owned prefixes (post-staging
  // device uploads, or a library file copied to post-media at pick
  // time), the bytes must still exist, and the URL is recomputed
  // server-side. This route never reads a library row: a library
  // file deleted after picking cannot affect a post composed from
  // its post-owned copy. Temp media (the direct device upload) is
  // unchanged: the URL must be the R2 public URL for a key under
  // the caller's own temp prefix. Every carousel item goes through
  // exactly this same per-media validation (spec 328).
  type ResolvedMedia =
    | { ok: true; url: string; postOwnedKey: string | null }
    | { ok: false; response: NextResponse };
  const resolveMediaItem = async (item: PublishNowMedia): Promise<ResolvedMedia> => {
    if (item.source === 'library') {
      // The composer copies library picks to post-owned storage at
      // pick time; a bare library reference reaching here is stale
      // (e.g. an old client) and must fail loud, never publish
      // library bytes directly.
      return {
        ok: false,
        response: NextResponse.json(
          {
            error: 'INVALID_REQUEST',
            message: 'This media was picked from the Media Library before the separation change. Please pick it again.',
          },
          { status: 400 }
        ),
      };
    }
    if (item.source === 'post-owned' && item.postOwnedKey) {
      if (
        !isPostOwnedStorageKey(session.userId, item.postOwnedKey) ||
        item.postOwnedKey.includes('..')
      ) {
        return {
          ok: false,
          response: NextResponse.json(
            { error: 'INVALID_REQUEST', message: 'The attached media could not be verified. Please re-attach it.' },
            { status: 400 }
          ),
        };
      }
      // The bytes must still exist: a post-owned key abandoned past
      // its retention window is swept, so a stale draft must fail
      // loudly here ("upload it again") instead of publishing a
      // dead key.
      const storage = getStorageService();
      const found = await storage.listObjects({
        prefix: item.postOwnedKey,
        maxKeys: 1,
      });
      if (!found.some((entry) => entry.key === item.postOwnedKey)) {
        return {
          ok: false,
          response: NextResponse.json(
            {
              error: 'INVALID_REQUEST',
              message:
                'This upload is no longer available — it may have been cleaned up. Please upload it again.',
            },
            { status: 400 }
          ),
        };
      }
      return {
        ok: true,
        url: storage.getPublicUrl(item.postOwnedKey),
        postOwnedKey: item.postOwnedKey,
      };
    }
    if (item.source === 'temp' && item.tempKey) {
      // The shared public base (spec 281): the public URL is built
      // from it, so the key is recovered by stripping it. Stored
      // with a trailing slash in some environments — strip it so
      // the prefix check below sees the bare base.
      const publicBaseRaw = getPublicBaseUrl();
      let publicBase: string | null = null;
      if (publicBaseRaw) {
        let stripped = publicBaseRaw;
        while (stripped.endsWith('/')) {
          stripped = stripped.slice(0, -1);
        }
        publicBase = stripped;
      }
      const expectedPrefix = `users/${session.userId}/publish-now-temp/`;
      const keyFromUrl =
        publicBase && item.url.startsWith(`${publicBase}/`)
          ? item.url.slice(publicBase.length + 1)
          : null;
      // The URL the client sends back is the public URL getPublicUrl
      // built at upload time, so its key arrives percent-encoded
      // (spec 257) — compare against the encoded form of the claimed
      // key, and also the raw form for an upload whose URL predates
      // the encoding fix. Either form denotes the same key.
      const keyMatchesUrl =
        keyFromUrl !== null &&
        (keyFromUrl === item.tempKey ||
          keyFromUrl === encodeStorageKey(item.tempKey));
      if (
        !publicBase ||
        !keyMatchesUrl ||
        !item.tempKey.startsWith(expectedPrefix) ||
        item.tempKey.includes('..')
      ) {
        return {
          ok: false,
          response: NextResponse.json(
            { error: 'INVALID_REQUEST', message: 'The uploaded media could not be verified. Please try again.' },
            { status: 400 }
          ),
        };
      }
      return { ok: true, url: item.url, postOwnedKey: null };
    }
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'INVALID_REQUEST', message: 'The attached media could not be verified. Please re-attach it.' },
        { status: 400 }
      ),
    };
  };

  let mediaUrl: string | null = null;
  const mediaUrls: string[] = [];
  const postOwnedKeys = new Set<string>();
  const mediaItems: PublishNowMedia[] =
    postType === 'carousel' ? (mediaList ?? []) : media ? [media] : [];
  for (const item of mediaItems) {
    const resolved = await resolveMediaItem(item);
    if (!resolved.ok) return resolved.response;
    if (postType === 'carousel') {
      mediaUrls.push(resolved.url);
    } else {
      mediaUrl = resolved.url;
    }
    if (resolved.postOwnedKey) postOwnedKeys.add(resolved.postOwnedKey);
  }

  // Feed videos are the one format where Facebook itself fetches
  // the media URL (`file_url`, the worker's shape). If that URL is
  // not reachable at all, every page would fail with Facebook's
  // generic code 1 — fail the whole request early with a specific
  // reason instead. Photos are uploaded as bytes and reels stream
  // bytes, so both surface their own media-fetch failure per page.
  if (postType === 'video' && mediaUrl) {
    if (!(await mediaUrlReachable(mediaUrl))) {
      return NextResponse.json(
        {
          error: 'INVALID_REQUEST',
          message:
            'The video could not be uploaded. Please re-attach the video and try again.',
        },
        { status: 400 }
      );
    }
  }

  let encryptionKey: string;
  try {
    encryptionKey = getTokenEncryptionKey();
  } catch {
    return NextResponse.json(
      { error: 'We could not access your Facebook account. Please try again.' },
      { status: 500 }
    );
  }

  // BG16 replay/claim: lookup runs AFTER all validation above
  // (body, limits, media, encryption key) so a rejected request
  // never claims a key, and BEFORE the publish loop so a resend
  // never re-executes. A lookup failure is 500 fail-loud: the
  // request has not executed yet, so failing it is safe.
  let idempotencyClaimed = false;
  if (idempotencyScope) {
    let stored: Awaited<ReturnType<typeof lookupIdempotencyResult>>;
    try {
      stored = await lookupIdempotencyResult(
        routeContext.client,
        idempotencyScope
      );
    } catch {
      return NextResponse.json(
        { error: 'We could not verify this publish request. Please try again.' },
        { status: 500 }
      );
    }
    if (stored) {
      const replayed = PublishNowResponseSchema.safeParse(stored.body);
      if (!replayed.success) {
        // Corrupt stored body: fail loud, never execute blindly
        // (executing could duplicate the original publish).
        logServerError(
          '[publish-now] Stored idempotency body failed validation',
          new Error('Stored publish-now idempotency body failed validation'),
          {
            source: 'publish-now',
            subdomain,
          }
        );
        return NextResponse.json(
          { error: 'We could not verify this publish request. Please try again.' },
          { status: 500 }
        );
      }
      const replayResults = replayed.data.results;
      // First-comment recovery only: a resend carrying the same
      // first comment retries ONLY the failed comments against
      // the stored post ids. Nothing here re-publishes.
      if (trimmedFirstComment) {
        let commentRetried = false;
        for (const result of replayResults) {
          if (
            result.status !== 'published' ||
            !result.firstCommentFailed ||
            !result.postId
          ) {
            continue;
          }
          try {
            const { data: account, error: accountError } = await supabase
              .from('social_accounts')
              .select('encrypted_access_token')
              .eq('id', result.accountId)
              .eq('workspace_id', workspaceId)
              .eq('platform', 'facebook')
              .maybeSingle();
            if (accountError || !account?.encrypted_access_token) {
              throw new Error('Facebook account not found.');
            }
            const accountToken = await decryptToken(
              account.encrypted_access_token as string,
              encryptionKey
            );
            const { pages } = await fetchAllFacebookPages(
              accountToken,
              'id,name,category,tasks,access_token,followers_count,picture{url}'
            );
            const page = pages.find((p) => String(p.id) === result.fbPageId);
            const pageToken = page?.access_token;
            if (!page || typeof pageToken !== 'string' || !pageToken) {
              throw new Error(
                'This page is no longer available on this Facebook account.'
              );
            }
            await postFirstComment({
              postId: result.postId,
              pageToken,
              message: trimmedFirstComment,
            });
            result.firstCommentFailed = null;
            result.firstCommentReason = null;
            commentRetried = true;
          } catch (commentError) {
            result.firstCommentReason = toGraphFailure(commentError).message.slice(
              0,
              500
            );
            logServerError('[publish-now] First-comment retry failed on replay', commentError, {
              source: 'publish-now',
              subdomain,
            });
          }
        }
        if (commentRetried) {
          // Persist the corrected body best-effort (never throws);
          // the in-band response below already carries the truth.
          await updateIdempotencyResult(routeContext.client, idempotencyScope, {
            status: 200,
            body: { results: replayResults },
          });
        }
      }
      return NextResponse.json(
        { results: replayResults },
        { headers: { 'Idempotency-Replayed': 'true' } }
      );
    }
    let claim: Awaited<ReturnType<typeof claimIdempotencyResult>>;
    try {
      claim = await claimIdempotencyResult(
        routeContext.client,
        idempotencyScope
      );
    } catch {
      return NextResponse.json(
        { error: 'We could not verify this publish request. Please try again.' },
        { status: 500 }
      );
    }
    if (claim === 'already-processing') {
      return NextResponse.json(
        {
          error: 'IDEMPOTENCY_PROCESSING',
          message: 'This publish is already in progress. Please wait for it to finish.',
        },
        { status: 409 }
      );
    }
    idempotencyClaimed = true;
  }

  const results: PublishNowResult[] = [];
  // Per-account cache for this request only: the account token,
  // its re-discovered pages, and its permission state. Previously
  // every target re-ran /me/accounts for its account, so five
  // pages under one account hit Facebook five times for the same
  // list — and the publish-rights checks below need the same
  // data. Nothing here is stored beyond the request.
  interface CachedAccount {
    pages: Awaited<ReturnType<typeof fetchAllFacebookPages>>['pages'];
    permissionsDeclined: boolean;
  }
  const accountCache = new Map<string, CachedAccount>();
  // Sequential, one page at a time, continuing on failure: a burst
  // of parallel publish calls would invite Facebook rate limiting,
  // and a failure on one page must never block the rest.
  for (const target of targets) {
    // Phase in progress outside publishToPage (account lookup and
    // page discovery). publishToPage failures carry their own step
    // and take precedence over this in the catch below.
    let loopStep: PublishNowStep = 'publish';
    try {
      let cached = accountCache.get(target.accountId);
      if (!cached) {
        const { data: account, error: accountError } = await supabase
          .from('social_accounts')
          .select('encrypted_access_token')
          .eq('id', target.accountId)
          .eq('workspace_id', workspaceId)
          .eq('platform', 'facebook')
          .maybeSingle();
        if (accountError || !account?.encrypted_access_token) {
          throw new Error('Facebook account not found.');
        }
        let accountToken: string;
        try {
          accountToken = await decryptToken(
            account.encrypted_access_token as string,
            encryptionKey
          );
        } catch {
          throw new Error('We could not access your Facebook account. Please try again.');
        }
        // Transient tokens: re-discovered now, used only in memory.
        loopStep = 'discover';
        const [fetched, permissionsDeclined] = await Promise.all([
          fetchAllFacebookPages(
            accountToken,
            'id,name,category,tasks,access_token,followers_count,picture{url}'
          ),
          pagesManagePostsDeclined(accountToken),
        ]);
        // A truncated/partial re-discovery can only fail to find a
        // target page, which surfaces as "no longer available" below
        // — it never publishes to the wrong page.
        cached = { pages: fetched.pages, permissionsDeclined };
        accountCache.set(target.accountId, cached);
      }
      const page = cached.pages.find((p) => String(p.id) === target.fbPageId);
      const pageToken = page?.access_token;
      if (!page || typeof pageToken !== 'string' || !pageToken) {
        throw new Error(
          'This page is no longer available on this Facebook account.'
        );
      }
      // Publish-rights pre-checks. Both are fail-fast only on
      // definite data (see hasPublishTask / pagesManagePostsDeclined);
      // anything unknown proceeds to the publish attempt as before,
      // so these checks can never block a page that could publish.
      if (cached.permissionsDeclined) {
        throw steppedError(
          'This Facebook account has not allowed posting to pages. Reconnect the account and allow posting to pages, then try again.',
          'precheck'
        );
      }
      const publishTask = hasPublishTask(page.tasks);
      if (publishTask === false) {
        throw steppedError(
          `You do not have permission to post to ${target.pageName}. Your role on this page does not include creating content — ask a page admin to give you the Create content role, or pick a page you can post to.`,
          'precheck'
        );
      }
      const publishedPost = await publishToPage({
        pageId: target.fbPageId,
        pageToken,
        type: postType,
        caption,
        mediaUrl,
        mediaUrls,
      });
      const postId = publishedPost.postId;
      // AI-generated label (spec 328, image/carousel): applied
      // after this page's post published. A label failure is a
      // warning on the published row — never a failed row, and
      // never retried as a publish (that could double-post).
      let aiLabelFailed = false;
      let aiLabelReason: string | null = null;
      if (aiGeneratedLabel && (postType === 'image' || postType === 'carousel')) {
        try {
          await setFacebookAiGeneratedLabel(
            { postId, accessToken: pageToken },
            { fetch: (input, init) => fetch(input, init), timeoutMs: GRAPH_TIMEOUT_MS }
          );
        } catch (labelError) {
          aiLabelFailed = true;
          aiLabelReason = toGraphFailure(labelError).message.slice(0, 500);
          logServerError('[publish-now] AI-generated label failed for a target', labelError, {
            source: 'publish-now',
            subdomain,
          });
        }
      }
      // First comment: only after this page's post succeeded, and
      // a failure here is a warning, never a failed row — the post
      // published, and retry must never re-publish it to retry
      // the comment.
      let firstCommentFailed = false;
      let firstCommentReason: string | null = null;
      if (trimmedFirstComment) {
        try {
          await postFirstComment({
            postId,
            pageToken,
            message: trimmedFirstComment,
          });
        } catch (commentError) {
          firstCommentFailed = true;
          firstCommentReason = toGraphFailure(commentError).message.slice(0, 500);
          logServerError('[publish-now] First comment failed for a target', commentError, {
            source: 'publish-now',
            subdomain,
          });
        }
      }
      results.push({
        accountId: target.accountId,
        fbPageId: target.fbPageId,
        pageName: target.pageName,
        status: 'published',
        postId,
        reason: null,
        graphCode: null,
        graphSubcode: null,
        step: null,
        httpStatus: null,
        fbtraceId: null,
        firstCommentFailed: firstCommentFailed || null,
        firstCommentReason,
        publishedPhotoCount: publishedPost.publishedPhotoCount,
        requestedPhotoCount: publishedPost.requestedPhotoCount,
        aiLabelFailed: aiLabelFailed || null,
        aiLabelReason,
      });
    } catch (error) {
      const failure = toGraphFailure(error);
      const step = failure.step ?? loopStep;
      logServerError('[publish-now] Publish failed for a target', error, {
        source: 'publish-now',
        subdomain,
        graphCode: failure.code ?? null,
        graphSubcode: failure.subcode ?? null,
        step,
        httpStatus: failure.httpStatus ?? null,
        fbtraceId: failure.fbtraceId ?? null,
      });
      results.push({
        accountId: target.accountId,
        fbPageId: target.fbPageId,
        pageName: target.pageName,
        status: 'failed',
        postId: null,
        reason: friendlyReason(error),
        graphCode: failure.code ?? null,
        graphSubcode: failure.subcode ?? null,
        step,
        httpStatus: failure.httpStatus ?? null,
        fbtraceId: failure.fbtraceId ?? null,
        firstCommentFailed: null,
        firstCommentReason: null,
        publishedPhotoCount: null,
        requestedPhotoCount:
          postType === 'carousel' ? mediaUrls.length : null,
        aiLabelFailed: null,
        aiLabelReason: null,
      });
    }
  }

  const responseBody = PublishNowResponseSchema.parse({ results });
  if (idempotencyScope) {
    if (results.some((result) => result.status === 'published')) {
      // Partial success counts as stored: a retry must not
      // re-publish the pages that already went out.
      if (idempotencyClaimed) {
        const completed = await completeIdempotencyResult(
          routeContext.client,
          idempotencyScope,
          { status: 200, body: responseBody }
        );
        if (!completed) {
          // Sentinel already gone — overwrite unconditionally
          // rather than leaving a stale processing row behind.
          await updateIdempotencyResult(routeContext.client, idempotencyScope, {
            status: 200,
            body: responseBody,
          });
        }
      } else {
        await storeIdempotencyResult(routeContext.client, idempotencyScope, {
          status: 200,
          body: responseBody,
        });
      }
    } else if (idempotencyClaimed) {
      // Nothing published: release the claim so a fresh retry
      // with the same key executes immediately instead of
      // waiting out the 5-minute sentinel.
      await releaseIdempotencyClaim(routeContext.client, idempotencyScope);
    }
  }
  // Analytics: only when at least one page actually published — an
  // all-failed run is not a publish. Fire-and-forget — never blocks
  // the response.
  const publishedCount = results.filter(
    (result) => result.status === 'published'
  ).length;
  if (publishedCount > 0) {
    void trackServerEvent('post_published_now', session.userId, {
      platform: 'facebook',
      page_count: results.length,
      published_count: publishedCount,
    });
  }

  // Post-owned retention: a fully successful run no longer needs
  // its bytes — Facebook holds the posts — so they are removed
  // best-effort (never failing the response). Any failed page
  // keeps the bytes: "Retry failed only" reuses the same keys, and
  // the composer deletes it when the run ends (Done / close /
  // Start over). A failed run therefore never loses its media
  // to this cleanup. Spec 346: a non-final batch of a >50-page
  // publish sets keepMedia — its full success must not delete
  // bytes the later batches still publish from; the final batch
  // (flag absent) cleans up as before.
  const hasPartialCarousel = results.some(
    (result) =>
      result.publishedPhotoCount != null &&
      result.requestedPhotoCount != null &&
      result.publishedPhotoCount < result.requestedPhotoCount
  );
  if (
    postOwnedKeys.size > 0 &&
    results.length > 0 &&
    publishedCount === results.length &&
    !hasPartialCarousel &&
    !keepMedia
  ) {
    await Promise.all(
      [...postOwnedKeys].map((key) =>
        deletePostOwnedBytesBestEffort(getStorageService(), session.userId, key)
      )
    );
  }

  return NextResponse.json(responseBody);
}
