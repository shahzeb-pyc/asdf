import { evaluateGraphApiError } from '../domain/facebook-health.js';
import { isFacebookAccountRestricted } from '../domain/facebook-restriction.js';

// ==========================================
// Facebook multi-photo (carousel) publishing
// ==========================================
// Shared by Publish Now (spec 328) and Schedule (spec 323): one
// publish path for a post carrying several photos, so the two
// surfaces can never drift on upload order, retry policy, or
// partial-failure semantics.
//
// Mechanics (Facebook's documented multi-photo shape):
//   1. Each photo is uploaded UNPUBLISHED (`published: false`) to
//      `/{page-id}/photos`. These uploads are strictly pre-publish —
//      replaying one cannot create a visible post — so they follow
//      the worker's retryable policy (network failures, HTTP
//      429/5xx, and transient Graph errors retry with backoff;
//      permanent errors never retry). Uploads run in parallel.
//   2. ONE feed post to `/{page-id}/feed` carries the surviving
//      photo ids as `attached_media`, in the caller's shown order.
//      This call creates the visible post, so it is single-attempt:
//      a lost response is ambiguous and a blind retry could
//      double-post.
//
// Partial failure is a product decision, not an accident: photos
// that fail after retries are dropped and the post publishes with
// the survivors — even a single survivor, as a single-photo post.
// The caller is told exactly which indexes failed so it can warn
// ("Published with 7 of 10 photos"); nothing fails silently. The
// helper throws only when zero photos survive (no feed call is
// made) or when the feed post itself fails.

export const CAROUSEL_MIN_PHOTOS = 2;
export const CAROUSEL_MAX_PHOTOS = 10;

/**
 * One photo to attach. `bytes` is the multipart `source` upload
 * (Publish Now: the server fetches the stored bytes itself because
 * a fresh temporary object URL is not proven fetchable by
 * Facebook); `url` hands Facebook a URL to fetch (Schedule's
 * library media, which the worker already proves fetchable).
 */
export type CarouselPhotoInput =
  | { kind: 'bytes'; bytes: Uint8Array; contentType: string }
  | { kind: 'url'; url: string };

export interface FacebookMultiPhotoDeps {
  fetch: typeof fetch;
  /** Per-attempt timeout. Defaults to 60s (photo bytes can be large). */
  timeoutMs?: number;
  /** Upload/label attempts under the retryable policy. Defaults to 3. */
  maxAttempts?: number;
  /** Backoff sleep, injectable so tests never wait on real timers. */
  sleep?: (ms: number) => Promise<void>;
}

export interface PublishFacebookCarouselResult {
  postId: string;
  /** Photos that actually attached to the published post. */
  publishedPhotoCount: number;
  /** Input indexes that failed after retries, ascending. */
  failedPhotoIndexes: number[];
}

/**
 * Structured Graph failure, mirroring the fields Publish Now's
 * route already reads off thrown failures (code/subcode/step/
 * httpStatus/fbtraceId) so restricted-account detection and
 * diagnostics keep working unchanged. Never carries a token.
 */
export class FacebookMultiPhotoError extends Error {
  readonly code: number | undefined;
  readonly subcode: number | undefined;
  readonly step: 'photos' | 'feed' | 'ai-label';
  readonly httpStatus: number | undefined;
  readonly fbtraceId: string | undefined;

  constructor(params: {
    message: string;
    step: 'photos' | 'feed' | 'ai-label';
    code?: number | undefined;
    subcode?: number | undefined;
    httpStatus?: number | undefined;
    fbtraceId?: string | undefined;
  }) {
    super(params.message);
    this.name = 'FacebookMultiPhotoError';
    this.step = params.step;
    this.code = params.code;
    this.subcode = params.subcode;
    this.httpStatus = params.httpStatus;
    this.fbtraceId = params.fbtraceId;
  }
}

const GRAPH_BASE_URL = 'https://graph.facebook.com/v26.0';
// The AI-generated edit field exists only in Graph v27.0 (spec 293,
// mirroring the worker's setAiGenerated); publish calls stay on v26.
const GRAPH_V27_BASE_URL = 'https://graph.facebook.com/v27.0';
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 1000;
const RETRY_MAX_DELAY_MS = 8000;

interface GraphErrorBody {
  error?: {
    message?: string;
    code?: number;
    error_subcode?: number;
    fbtrace_id?: string;
  };
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelayMs(attempt: number): number {
  return Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
}

/**
 * Worker retry classification: HTTP 429/5xx, or a transient Graph
 * error per the canonical contracts classification (rate-limit
 * codes and 368, minus permanent policy subcodes — which includes
 * the account-restriction subcodes, so a restricted account is
 * never retried here either).
 */
function isRetryableResponse(status: number, data: GraphErrorBody): boolean {
  if (status === 429) return true;
  if (status >= 500 && status < 600) return true;
  const code = data.error?.code;
  if (typeof code === 'number') {
    return evaluateGraphApiError(code, data.error?.error_subcode)?.isTransient === true;
  }
  return false;
}

interface GraphCallResult {
  data: Record<string, unknown> & GraphErrorBody;
  status: number;
}

/**
 * One Graph POST under an explicit retry policy. `retryable` calls
 * are pre-publish or non-creating edits; `single-attempt` creates
 * the visible post and is never replayed. Throws
 * FacebookMultiPhotoError on failure; network failures under the
 * retryable policy retry, under single-attempt they surface at once.
 */
async function graphPost(params: {
  url: string;
  accessToken: string;
  /** Factory so a multipart body is rebuilt fresh per attempt. */
  body: BodyInit | (() => BodyInit);
  contentType?: string | undefined;
  step: 'photos' | 'feed' | 'ai-label';
  policy: 'retryable' | 'single-attempt';
  deps: FacebookMultiPhotoDeps;
  failureMessage: string;
}): Promise<Record<string, unknown>> {
  const timeoutMs = params.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxAttempts =
    params.policy === 'retryable'
      ? Math.max(1, params.deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)
      : 1;
  const sleep = params.deps.sleep ?? sleepDefault;
  let lastError: FacebookMultiPhotoError | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let result: GraphCallResult;
    try {
      const response = await params.deps.fetch(params.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          ...(params.contentType ? { 'Content-Type': params.contentType } : {}),
        },
        body: typeof params.body === 'function' ? params.body() : params.body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = (await response.json().catch(() => ({}))) as GraphCallResult['data'];
      result = { data, status: response.status };
      if (response.ok && !data.error) return data;
    } catch {
      // Network failure / timeout. Retryable calls replay safely;
      // a single-attempt publish must not (the post may have landed).
      lastError = new FacebookMultiPhotoError({
        message: params.failureMessage,
        step: params.step,
      });
      if (attempt < maxAttempts) {
        await sleep(retryDelayMs(attempt));
        continue;
      }
      throw lastError;
    }
    lastError = new FacebookMultiPhotoError({
      message: result.data.error?.message ?? params.failureMessage,
      step: params.step,
      code: result.data.error?.code,
      subcode: result.data.error?.error_subcode,
      httpStatus: result.status,
      fbtraceId: result.data.error?.fbtrace_id,
    });
    if (attempt < maxAttempts && isRetryableResponse(result.status, result.data)) {
      await sleep(retryDelayMs(attempt));
      continue;
    }
    throw lastError;
  }
  // Unreachable: the loop always returns or throws.
  throw lastError ?? new FacebookMultiPhotoError({ message: params.failureMessage, step: params.step });
}

/** Upload one photo unpublished; resolves its media id. */
async function uploadUnpublishedPhoto(params: {
  pageId: string;
  accessToken: string;
  photo: CarouselPhotoInput;
  deps: FacebookMultiPhotoDeps;
}): Promise<string> {
  const url = `${GRAPH_BASE_URL}/${encodeURIComponent(params.pageId)}/photos`;
  let body: BodyInit | (() => BodyInit);
  let contentType: string | undefined;
  if (params.photo.kind === 'bytes') {
    const { bytes, contentType: photoContentType } = params.photo;
    body = () => {
      const form = new FormData();
      form.append(
        'source',
        new Blob([bytes as BlobPart], { type: photoContentType }),
        'photo.jpg'
      );
      form.append('published', 'false');
      return form;
    };
  } else {
    body = JSON.stringify({ url: params.photo.url, published: false });
    contentType = 'application/json';
  }
  const data = await graphPost({
    url,
    accessToken: params.accessToken,
    body,
    contentType,
    step: 'photos',
    policy: 'retryable',
    deps: params.deps,
    failureMessage: 'A photo could not be uploaded to Facebook. Please try again.',
  });
  const mediaId = data.id;
  if (typeof mediaId !== 'string' || !mediaId) {
    throw new FacebookMultiPhotoError({
      message: 'A photo could not be uploaded to Facebook. Please try again.',
      step: 'photos',
    });
  }
  return mediaId;
}

/**
 * Publish one carousel (multi-photo) post to a Facebook Page.
 * See the module header for retry/partial semantics.
 */
export async function publishFacebookCarouselPost(
  input: {
    pageId: string;
    accessToken: string;
    caption: string;
    photos: CarouselPhotoInput[];
  },
  deps: FacebookMultiPhotoDeps
): Promise<PublishFacebookCarouselResult> {
  if (input.photos.length === 0) {
    throw new FacebookMultiPhotoError({
      message: 'A carousel post needs at least one photo.',
      step: 'photos',
    });
  }
  // Parallel uploads; Promise.allSettled keeps input order in the
  // settled array regardless of completion order, which is what
  // preserves shown order in attached_media below.
  const settled = await Promise.allSettled(
    input.photos.map((photo) =>
      uploadUnpublishedPhoto({
        pageId: input.pageId,
        accessToken: input.accessToken,
        photo,
        deps,
      })
    )
  );
  const survivorIds: string[] = [];
  const failedPhotoIndexes: number[] = [];
  const failures: FacebookMultiPhotoError[] = [];
  settled.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      survivorIds.push(result.value);
    } else {
      failedPhotoIndexes.push(index);
      failures.push(
        result.reason instanceof FacebookMultiPhotoError
          ? result.reason
          : new FacebookMultiPhotoError({
              message: 'A photo could not be uploaded to Facebook. Please try again.',
              step: 'photos',
            })
      );
    }
  });

  if (survivorIds.length === 0) {
    // No feed call. Surface a restriction failure preferentially so
    // callers never offer a retry that cannot succeed; otherwise
    // the first photo's failure.
    const restricted = failures.find((failure) =>
      isFacebookAccountRestricted(failure, { messageFallback: false })
    );
    throw restricted ?? failures[0];
  }

  const data = await graphPost({
    url: `${GRAPH_BASE_URL}/${encodeURIComponent(input.pageId)}/feed`,
    accessToken: input.accessToken,
    body: JSON.stringify({
      message: input.caption,
      attached_media: survivorIds.map((mediaFbid) => ({ media_fbid: mediaFbid })),
    }),
    contentType: 'application/json',
    step: 'feed',
    policy: 'single-attempt',
    deps,
    failureMessage: 'The post could not be completed. Please try again.',
  });
  const postId = data.id;
  if (typeof postId !== 'string' || !postId) {
    throw new FacebookMultiPhotoError({
      message: 'The post could not be completed. Please try again.',
      step: 'feed',
    });
  }
  return {
    postId,
    publishedPhotoCount: survivorIds.length,
    failedPhotoIndexes,
  };
}

/**
 * Apply the AI-generated self-disclosure to an existing Page post
 * (Graph v27 `is_ai_generated`, mirroring the worker's
 * setAiGenerated). Retryable: a non-creating edit whose replay is
 * a no-op, so it can never double-post. Throws on permanent
 * failure — the caller records a warning on the published post.
 * Usable for single image posts and carousels alike.
 */
export async function setFacebookAiGeneratedLabel(
  input: { postId: string; accessToken: string },
  deps: FacebookMultiPhotoDeps
): Promise<void> {
  await graphPost({
    url: `${GRAPH_V27_BASE_URL}/${encodeURIComponent(input.postId)}`,
    accessToken: input.accessToken,
    body: JSON.stringify({ is_ai_generated: true }),
    contentType: 'application/json',
    step: 'ai-label',
    policy: 'retryable',
    deps,
    failureMessage: 'The AI-generated label could not be applied.',
  });
}
