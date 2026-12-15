import { evaluateGraphApiError } from '../domain/facebook-health.js';
import type { GraphRateLimitTelemetry } from '../domain/publishing.js';

// ==========================================
// Facebook multi-photo (carousel) publishing (spec 323 §6)
// ==========================================
//
// The ONE implementation of a Facebook multi-photo feed post,
// shared by In-App Schedule (worker, stored post-owned URLs) and
// Publish Now (web route, photo bytes — a fresh temp URL can fail
// Facebook's fetch with a generic code 1, so Publish Now uploads
// bytes deliberately). Injectable fetch, following the
// `fetchAllFacebookPages` precedent, so both runtimes (Cloudflare
// Worker, Next server) and tests drive the same code.
//
// Publish shape (Graph API):
//   1. Per photo: `POST /{page-id}/photos` with `published: false`
//      (bytes = multipart `source`, url = `url` field). These
//      uploads are invisible until attached, so they are
//      pre-publish/idempotent and retryable: network failures,
//      HTTP 429/5xx, and transient Graph errors retry with
//      backoff, max 3 attempts — the fb-client retry policy.
//   2. `POST /{page-id}/feed` with `{ message, attached_media }`
//      is the commit point: publish-mutating, therefore
//      SINGLE-ATTEMPT, never retried inside this helper. A lost
//      response is ambiguous (the post may have landed); the
//      caller's queue retry re-runs the whole item and
//      Facebook's duplicate detection (506 / 368-1404082)
//      classifies a landed-but-lost feed post, exactly as for
//      every other format.
//
// Partial failure (owner decision, spec 323 §1.7): a photo that
// still fails after its retries is DROPPED and its index
// reported; the survivors publish. 1 survivor still goes through
// `attached_media` (a single-photo post); 0 survivors throws
// loud before any feed call. Auth, rate-limit, and
// permanent-policy errors are NOT partial — they abort the whole
// publish and throw, because a dead token (or a checkpoint, a
// missing permission, a suspended account) must flip the
// account/page state, not silently shrink the post. Account-level
// classification comes from `evaluateGraphApiError`, the same
// classifier the worker settles with, so the abort decision and
// the settle decision can never disagree.
//
// Thrown errors are `FacebookMultiPhotoError`s carrying the Graph
// code/subcode/message (plus HTTP status, telemetry, and the
// same auth/rate-limit/permanent flags `FacebookGraphError`
// carries), so worker classification (auth/permanent/retryable,
// destination markers) works unchanged on them.

/** Fewest photos a carousel post carries (1 photo is an image post). */
export const CAROUSEL_MIN_PHOTOS = 2;
/** Most photos a carousel post carries. */
export const CAROUSEL_MAX_PHOTOS = 10;

export type CarouselPhotoInput =
  | { kind: 'bytes'; bytes: Uint8Array; contentType: string }
  | { kind: 'url'; url: string };

const FB_GRAPH_API_BASE_URL = 'https://graph.facebook.com/v26.0';
// The AI-label edit (`is_ai_generated`) exists only in Graph API
// v27.0 (spec 293) — it gets its own base so the proven v26.0
// publish calls stay exactly where they are.
const FB_GRAPH_API_V27_BASE_URL = 'https://graph.facebook.com/v27.0';

/** Retry tuning for the unpublished uploads — the fb-client policy. */
const UPLOAD_MAX_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 1000;
const RETRY_MAX_DELAY_MS = 8000;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelayMs(attempt: number): number {
  return Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
}

function trimTrailingSlashes(str: string): string {
  let end = str.length;
  while (end > 0 && str.codePointAt(end - 1) === 47) {
    end -= 1;
  }
  return str.slice(0, end);
}

export interface FacebookMultiPhotoErrorData {
  message?: string;
  type?: string;
  code?: number;
  error_subcode?: number;
  fbtrace_id?: string;
}

/**
 * A Graph failure from the multi-photo helper. Carries everything
 * the worker's error classification reads: numeric `code`,
 * `errorSubcode`, the raw Graph `message`, rate-limit telemetry,
 * and the auth/rate-limit/permanent flags (computed exactly as
 * `FacebookGraphError` computes them). `diagnostic` names the
 * failing phase and HTTP status, in the shape the publisher's
 * failure detail persists.
 */
export class FacebookMultiPhotoError extends Error {
  public readonly code: number | undefined;
  public readonly errorSubcode: number | undefined;
  public readonly errorType: string | undefined;
  public readonly fbtraceId: string | undefined;
  public readonly httpStatus: number | undefined;
  public readonly telemetry: GraphRateLimitTelemetry | undefined;
  public readonly diagnostic:
    | { phase: string; httpStatus?: number | undefined; rawBody?: string | undefined }
    | undefined;
  public readonly isRateLimit: boolean;
  public readonly isAuthError: boolean;
  public readonly isPermanentPolicyError: boolean;
  public readonly isPermanentClientError: boolean;

  constructor(
    message: string,
    errorData?: FacebookMultiPhotoErrorData,
    options?: {
      httpStatus?: number | undefined;
      telemetry?: GraphRateLimitTelemetry | undefined;
      phase?: string | undefined;
      rawBody?: string | undefined;
    }
  ) {
    super(message);
    this.name = 'FacebookMultiPhotoError';
    this.code = errorData?.code;
    this.errorSubcode = errorData?.error_subcode;
    this.errorType = errorData?.type;
    this.fbtraceId = errorData?.fbtrace_id;
    this.httpStatus = options?.httpStatus;
    this.telemetry = options?.telemetry;
    this.diagnostic =
      options?.phase !== undefined
        ? {
            phase: options.phase,
            ...(options.httpStatus !== undefined
              ? { httpStatus: options.httpStatus }
              : {}),
            ...(options.rawBody !== undefined ? { rawBody: options.rawBody } : {}),
          }
        : undefined;

    const evaluation =
      this.code !== undefined
        ? evaluateGraphApiError(this.code, this.errorSubcode, message)
        : null;
    // `isAuthError` means exactly "the token is dead — the account
    // must reconnect" (the classifier's `requiresReauth`), the
    // same narrowed meaning FacebookGraphError carries.
    this.isAuthError = evaluation?.requiresReauth === true;
    this.isPermanentPolicyError =
      this.code === 368 &&
      (this.errorSubcode === 4854002 ||
        this.errorSubcode === 1404082 ||
        this.errorSubcode === 1404102);
    this.isPermanentClientError =
      this.code === 100 ||
      this.code === 506 ||
      this.code === 1609005 ||
      this.code === 382 ||
      this.code === 1363040 ||
      (typeof this.code === 'number' &&
        this.code >= 400 &&
        this.code < 500 &&
        !this.isAuthError);
    this.isRateLimit =
      this.code === 4 ||
      this.code === 17 ||
      this.code === 32 ||
      this.code === 341 ||
      this.code === 613 ||
      (typeof this.code === 'number' && this.code >= 80000 && this.code <= 80014) ||
      (this.code === 368 && !this.isPermanentPolicyError);

    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Whether an upload failure must abort the WHOLE publish instead
 * of dropping one photo: auth (dead token), rate-limit (the page
 * is throttled — shrinking the post does not help and hides the
 * throttle), and permanent policy / account-level states
 * (checkpoint, missing permission or page role, developer-app
 * block, suspension, duplicate/standards rejections). Everything
 * else — a photo Facebook cannot fetch or decode, a network
 * failure, a 5xx that outlived its retries — is that photo's
 * failure alone and drops it.
 */
function isAbortError(err: FacebookMultiPhotoError): boolean {
  if (err.isAuthError || err.isRateLimit || err.isPermanentPolicyError) {
    return true;
  }
  // HTTP-level signals with no Graph code to classify: 401/403 is
  // an auth refusal, 429 is a throttle, 404 is a gone page. None
  // of them is one photo's fault.
  if (
    err.httpStatus === 401 ||
    err.httpStatus === 403 ||
    err.httpStatus === 404 ||
    err.httpStatus === 429
  ) {
    return true;
  }
  if (err.code === undefined) return false;
  // App-level failures hit every photo identically; dropping
  // photos one by one would only reach 0 survivors with a worse
  // error. Code 3 = the app lacks the capability; 190/2069032 =
  // wrong token type.
  if (err.code === 3) return true;
  if (err.code === 190 && err.errorSubcode === 2069032) return true;
  const evaluation = evaluateGraphApiError(err.code, err.errorSubcode, err.message);
  if (!evaluation) return false;
  // Any account/page state the classifier would flip (checkpoint,
  // missing access/permission, developer app, suspension,
  // invalid token, rate-limited) aborts; a content-level
  // evaluation (page stays `active`) drops the photo.
  return evaluation.pageStatus !== 'active' || evaluation.accountStatus !== 'active';
}

/**
 * Whether a failed upload attempt is worth retrying: HTTP
 * 429/5xx, a transient Graph error (rate-limit family, the 368
 * throttle), or the generic unknown/service errors (code 1/2)
 * Facebook returns for a media fetch that may succeed on a
 * second try. Permanent errors are never retried.
 */
function isRetryableUploadError(err: FacebookMultiPhotoError): boolean {
  if (err.httpStatus === 429) return true;
  if (
    err.httpStatus !== undefined &&
    err.httpStatus >= 500 &&
    err.httpStatus < 600
  ) {
    return true;
  }
  if (err.code === 1 || err.code === 2) return true;
  if (err.code === undefined) return false;
  return (
    evaluateGraphApiError(err.code, err.errorSubcode, err.message)
      ?.isTransient === true
  );
}

/** Rate-limit telemetry from Graph response headers (fb-client parity). */
function parseRateLimitHeaders(
  headers: Headers | null | undefined
): GraphRateLimitTelemetry | undefined {
  if (!headers) return undefined;
  let appUsageMaxPct: number | undefined;
  let bucUsageMaxPct: number | undefined;
  let estimatedTimeToRegainAccessMinutes: number | undefined;
  try {
    const appUsage = headers.get('x-app-usage');
    if (appUsage) {
      const parsed = JSON.parse(appUsage) as {
        call_count?: number;
        total_cputime?: number;
        total_time?: number;
      };
      appUsageMaxPct = Math.max(
        parsed.call_count || 0,
        parsed.total_cputime || 0,
        parsed.total_time || 0
      );
    }
  } catch {
    // Unparseable telemetry is dropped, never fatal.
  }
  try {
    const buc = headers.get('x-business-use-case-usage');
    if (buc) {
      const parsed = JSON.parse(buc) as Record<
        string,
        Array<{
          call_count?: number;
          total_cputime?: number;
          total_time?: number;
          estimated_time_to_regain_access?: number;
        }>
      >;
      let maxBuc = 0;
      let maxWait = 0;
      for (const entries of Object.values(parsed)) {
        if (!Array.isArray(entries)) continue;
        for (const entry of entries) {
          maxBuc = Math.max(
            maxBuc,
            entry.call_count || 0,
            entry.total_cputime || 0,
            entry.total_time || 0
          );
          if (
            entry.estimated_time_to_regain_access &&
            entry.estimated_time_to_regain_access > maxWait
          ) {
            maxWait = entry.estimated_time_to_regain_access;
          }
        }
      }
      bucUsageMaxPct = maxBuc;
      if (maxWait > 0) estimatedTimeToRegainAccessMinutes = maxWait;
    }
  } catch {
    // Unparseable telemetry is dropped, never fatal.
  }
  if (appUsageMaxPct === undefined && bucUsageMaxPct === undefined) {
    return undefined;
  }
  return {
    ...(appUsageMaxPct !== undefined ? { appUsageMaxPct } : {}),
    ...(bucUsageMaxPct !== undefined ? { bucUsageMaxPct } : {}),
    ...(estimatedTimeToRegainAccessMinutes !== undefined
      ? { estimatedTimeToRegainAccessMinutes }
      : {}),
  };
}

interface GraphCallResult {
  data: Record<string, unknown>;
  telemetry: GraphRateLimitTelemetry | undefined;
}

/**
 * One Graph call, parsed. Throws `FacebookMultiPhotoError` on a
 * non-OK response or an `error` body — with the raw body kept
 * (truncated) for the diagnostic, because a body-less HTTP error
 * must never be stored as bare `unknown`. A network failure
 * propagates as-is (the upload retry loop classifies it; the
 * feed call surfaces it to the caller's queue retry).
 */
async function graphCall(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  phase: string
): Promise<GraphCallResult> {
  const res = await fetchFn(url, init);
  let rawText = '';
  try {
    rawText = await res.text();
  } catch {
    rawText = '';
  }
  let data: Record<string, unknown> = {};
  if (rawText) {
    try {
      data = (JSON.parse(rawText) as Record<string, unknown>) ?? {};
    } catch {
      data = {};
    }
  }
  const telemetry = parseRateLimitHeaders(res.headers);
  const errorData = data.error as FacebookMultiPhotoErrorData | undefined;
  if (!res.ok || errorData) {
    throw new FacebookMultiPhotoError(
      errorData?.message ??
        `Facebook Graph API error: HTTP ${res.status} (${phase})`,
      errorData,
      {
        httpStatus: res.status,
        telemetry,
        phase,
        rawBody: rawText.slice(0, 500),
      }
    );
  }
  return { data, telemetry };
}

function authHeaders(accessToken: string): Record<string, string> {
  return { Authorization: `Bearer ${accessToken}` };
}

/**
 * Uploads one photo unpublished, retrying transient failures
 * (max 3 attempts, exponential backoff). Returns the photo id.
 * Throws the last failure when retries are exhausted, and throws
 * immediately on a permanent failure — the caller decides
 * drop-vs-abort via `isAbortError`.
 */
async function uploadUnpublishedPhoto(
  input: { pageId: string; accessToken: string; photo: CarouselPhotoInput },
  deps: { fetch: typeof fetch; baseUrl: string }
): Promise<string> {
  const url = `${deps.baseUrl}/${encodeURIComponent(input.pageId)}/photos`;
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      let init: RequestInit;
      if (input.photo.kind === 'bytes') {
        // Multipart `source`: a fresh FormData per attempt — a
        // consumed body cannot be replayed.
        const form = new FormData();
        form.append(
          'source',
          new Blob([input.photo.bytes as BlobPart], {
            type: input.photo.contentType,
          })
        );
        form.append('published', 'false');
        init = {
          method: 'POST',
          headers: authHeaders(input.accessToken),
          body: form,
        };
      } else {
        init = {
          method: 'POST',
          headers: {
            ...authHeaders(input.accessToken),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ url: input.photo.url, published: false }),
        };
      }
      const { data } = await graphCall(deps.fetch, url, init, 'carousel-photo-upload');
      if (!data.id) {
        throw new FacebookMultiPhotoError(
          'Invalid photo upload response from Facebook: missing id',
          undefined,
          { phase: 'carousel-photo-upload' }
        );
      }
      return String(data.id);
    } catch (err) {
      const isGraphError = err instanceof FacebookMultiPhotoError;
      // Network failures carry no Graph shape; they are retryable
      // (the upload is invisible until attached) and, once
      // retries are exhausted, that photo's failure alone.
      const retryable = isGraphError ? isRetryableUploadError(err) : true;
      if (!retryable || attempt >= UPLOAD_MAX_ATTEMPTS) throw err;
      await sleepMs(retryDelayMs(attempt));
    }
  }
}

/**
 * Publishes one multi-photo (carousel) feed post.
 *
 * Photos upload unpublished in input order; a photo that still
 * fails after retries is dropped and its index returned in
 * `failedPhotoIndexes` (input order is publish order — survivors
 * keep their relative order in `attached_media`). Auth,
 * rate-limit, and permanent-policy failures abort the whole
 * publish and throw. The feed post is single-attempt. 0
 * survivors throws the last photo failure loud, before any feed
 * call — never a silent empty post.
 */
export async function publishFacebookCarouselPost(
  input: {
    pageId: string;
    accessToken: string;
    caption: string;
    photos: CarouselPhotoInput[];
  },
  deps: { fetch: typeof fetch; baseUrl?: string }
): Promise<{
  postId: string;
  publishedPhotoCount: number;
  failedPhotoIndexes: number[];
}> {
  if (
    input.photos.length < CAROUSEL_MIN_PHOTOS ||
    input.photos.length > CAROUSEL_MAX_PHOTOS
  ) {
    throw new FacebookMultiPhotoError(
      `A carousel post needs ${CAROUSEL_MIN_PHOTOS}–${CAROUSEL_MAX_PHOTOS} photos; got ${input.photos.length}.`
    );
  }
  const baseUrl = trimTrailingSlashes(deps.baseUrl ?? FB_GRAPH_API_BASE_URL);

  const survivorIds: string[] = [];
  const failedPhotoIndexes: number[] = [];
  let lastPhotoError: unknown;
  for (let index = 0; index < input.photos.length; index += 1) {
    const photo = input.photos[index] as CarouselPhotoInput;
    try {
      const photoId = await uploadUnpublishedPhoto(
        { pageId: input.pageId, accessToken: input.accessToken, photo },
        { fetch: deps.fetch, baseUrl }
      );
      survivorIds.push(photoId);
    } catch (err) {
      // Abort-class failures (auth / rate-limit / permanent
      // policy) throw immediately: the remaining photos are not
      // attempted against a dead token or a throttled page.
      if (err instanceof FacebookMultiPhotoError && isAbortError(err)) {
        throw err;
      }
      failedPhotoIndexes.push(index);
      lastPhotoError = err;
    }
  }

  if (survivorIds.length === 0) {
    // Fail loud with the last photo's real error (Graph code and
    // all), so classification sees why nothing published.
    if (lastPhotoError instanceof Error) throw lastPhotoError;
    throw new FacebookMultiPhotoError(
      'Carousel publish failed: every photo upload failed.'
    );
  }

  // The commit point: single-attempt, never retried here.
  const feedUrl = `${baseUrl}/${encodeURIComponent(input.pageId)}/feed`;
  const { data } = await graphCall(
    deps.fetch,
    feedUrl,
    {
      method: 'POST',
      headers: {
        ...authHeaders(input.accessToken),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message: input.caption,
        attached_media: survivorIds.map((mediaFbid) => ({
          media_fbid: mediaFbid,
        })),
      }),
    },
    'carousel-feed-post'
  );
  if (!data.id) {
    throw new FacebookMultiPhotoError(
      'Invalid carousel feed response from Facebook: missing id',
      undefined,
      { phase: 'carousel-feed-post' }
    );
  }
  return {
    postId: String(data.id),
    publishedPhotoCount: survivorIds.length,
    failedPhotoIndexes,
  };
}

/**
 * Applies the AI-generated self-disclosure to an existing Page
 * post — `POST /{post-id}` with `is_ai_generated: true` on Graph
 * API v27.0 (the field exists only in v27, and only on edit:
 * the post must already exist). Retryable policy: this is a
 * non-creating edit, so replaying it cannot create a post, and
 * re-applying `true` is a no-op on Facebook. Transient failures
 * retry with backoff (max 3 attempts); a permanent failure
 * throws `FacebookMultiPhotoError` and the caller decides (the
 * worker publisher records it as published-with-warning).
 */
export async function setFacebookAiGeneratedLabel(
  input: { postId: string; accessToken: string },
  deps: { fetch: typeof fetch }
): Promise<void> {
  const url = `${FB_GRAPH_API_V27_BASE_URL}/${encodeURIComponent(input.postId)}`;
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      await graphCall(
        deps.fetch,
        url,
        {
          method: 'POST',
          headers: {
            ...authHeaders(input.accessToken),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ is_ai_generated: true }),
        },
        'ai-label'
      );
      return;
    } catch (err) {
      const retryable =
        err instanceof FacebookMultiPhotoError
          ? isRetryableUploadError(err)
          : true;
      if (!retryable || attempt >= UPLOAD_MAX_ATTEMPTS) throw err;
      await sleepMs(retryDelayMs(attempt));
    }
  }
}
