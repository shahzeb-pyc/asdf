import { Sha256 } from '@aws-crypto/sha256-js';
import { SignatureV4 } from '@smithy/signature-v4';
import { HttpRequest } from '@smithy/protocol-http';
import {
  encodeStorageKey,
  getB2Endpoint,
  getWriteBackendConfig,
  writeBackendBucket,
  type WriteBackendConfig,
} from './storage';

/**
 * Signed-fetch S3 transport (spec 273).
 *
 * The AWS SDK's live calls (HeadObject, Create/List/Complete/Abort
 * multipart) fail from the web worker: the SDK cannot parse B2's
 * response there (`Unknown: UnknownError` through
 * `S3RestXmlProtocol.deserializeResponse`, captured 4 times in the
 * worker log 2026-12-02), while the identical SDK call succeeds
 * from a normal server. The signing itself is proven in the worker
 * — presigned upload URLs mint fine — and plain `fetch` to B2 is
 * proven too (the media gateway). So this transport keeps the
 * standard SigV4 signing (the same signer the presigner uses
 * internally) and executes the request with the platform `fetch`
 * instead of the SDK's Node HTTP handler.
 *
 * Only the upload and delete paths use this transport (confirm
 * verification, the multipart live calls, and object deletes).
 * Presigning stays on the SDK (it works), and every other live S3
 * use is untouched by this change.
 *
 * Confirm verification is a GET with `Range: bytes=0-0` (spec 285),
 * not a HEAD: a SigV4-signed HEAD returns 403 from B2 when sent from
 * inside the web worker (1,379 failures Dec 2–5, zero successes),
 * while the identical HEAD returns 200 from Node and the transport's
 * GET calls succeed live from the worker. The total size comes from
 * the `Content-Range` header, so only one byte crosses the wire.
 *
 * The Range header is sent UNSIGNED (spec 287): workerd's fetch drops
 * a signed Range on the wire, so B2 answers 400 "header 'range' is
 * listed in signed headers, but is not present" (10/10 confirm
 * failures on the spec-285 build, zero successes). Only host and
 * content-type are proven to survive workerd `fetch` as signed
 * headers — any future header must go through `unsignedHeaders`
 * unless proven signed-safe live.
 */

/** One S3-compatible endpoint: its URL, signing region and credentials. */
export interface S3FetchEndpoint {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/** A resolved backend for signed fetch: endpoint + bucket + public base. */
export interface ResolvedS3FetchBackend {
  endpoint: S3FetchEndpoint;
  bucketName: string;
  publicUrl: string;
}

/**
 * Resolve the B2 backend into a signed-fetch endpoint. Path-style
 * URL: B2 `https://s3.<region>.backblazeb2.com/<bucket>/<key>`.
 * Returns null when B2 is not configured.
 */
export function resolveS3FetchBackend(
  backend?: WriteBackendConfig
): ResolvedS3FetchBackend | null {
  const resolved = backend ?? getWriteBackendConfig();
  if (!resolved) {
    return null;
  }
  const { bucketName, publicUrl } = writeBackendBucket(resolved);
  return {
    endpoint: {
      endpoint: getB2Endpoint(resolved.config.region),
      region: resolved.config.region,
      accessKeyId: resolved.config.applicationKeyId,
      secretAccessKey: resolved.config.applicationKey,
    },
    bucketName,
    publicUrl,
  };
}

/** A part of a multipart upload, as ListParts reports it. */
export interface S3MultipartPart {
  partNumber: number;
  etag: string;
  size?: number | undefined;
}

/** Object metadata as HeadObject reports it. */
export interface S3ObjectMetadata {
  contentLength: number;
  contentType?: string | undefined;
}

/** Object bytes as GetObject reports them. */
export interface S3ObjectBytes {
  body: Uint8Array;
  contentType?: string | undefined;
}

/**
 * An S3 error surfaced from a signed-fetch call. `name` is the S3
 * error code when the response carried one (so `NoSuchUpload`
 * stays recognisable at the call sites), otherwise `S3FetchError`.
 * `status` is the HTTP status B2/R2 answered with.
 */
export class S3FetchError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(status: number, code: string | undefined, message: string) {
    super(message);
    this.name = code ?? 'S3FetchError';
    this.status = status;
    this.code = code;
  }
}

/** Retry discipline (spec 271, gateway retry fix): up to 2 retries. */
export const S3_FETCH_MAX_ATTEMPTS = 3;
/** First backoff 100 ms, doubling, capped at 2 s. */
const S3_FETCH_BACKOFF_BASE_MS = 100;
const S3_FETCH_BACKOFF_MAX_MS = 2000;
/** Per-attempt request timeout, matching the SDK bounds. */
const S3_FETCH_REQUEST_TIMEOUT_MS = 15_000;
/** Range header for object verification (spec 285): one byte only. */
const VERIFY_OBJECT_RANGE = 'bytes=0-0';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Backoff for an attempt: Retry-After (seconds, capped) wins over exponential. */
function backoffDelayMs(response: Response | null, attempt: number): number {
  const retryAfter = response?.headers.get('retry-after');
  if (retryAfter !== null && retryAfter !== undefined) {
    // Strict parse: Number('2abc') is NaN and falls back to backoff,
    // unlike parseInt which would silently accept it as 2.
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, S3_FETCH_BACKOFF_MAX_MS);
    }
  }
  return Math.min(
    S3_FETCH_BACKOFF_BASE_MS * 2 ** (attempt - 1),
    S3_FETCH_BACKOFF_MAX_MS
  );
}

/** Extract the text of the first `<Tag>...</Tag>` in an S3 XML body. */
function extractXmlTag(xml: string, tag: string): string | null {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  return match ? match[1] : null;
}

/** Extract the inner XML of every `<Tag>...</Tag>` block, in order. */
function extractXmlBlocks(xml: string, tag: string): string[] {
  const blocks: string[] = [];
  const pattern = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml)) !== null) {
    blocks.push(match[1]);
  }
  return blocks;
}

/**
 * Escape element TEXT for the complete-multipart body. Only `&`, `<`
 * and `>` need escaping in text nodes — ETags are quoted (`"aaa111"`)
 * and quotes stay literal there, exactly as the SDK's serializer
 * sends them, so B2 receives the same wire format as before.
 */
function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/** Parse a ListParts response body into its parts. */
function parseListPartsXml(xml: string): { parts: S3MultipartPart[]; truncated: boolean } {
  const truncated = extractXmlTag(xml, 'IsTruncated') === 'true';
  const parts: S3MultipartPart[] = [];
  for (const block of extractXmlBlocks(xml, 'Part')) {
    const partNumber = extractXmlTag(block, 'PartNumber');
    const etag = extractXmlTag(block, 'ETag');
    if (partNumber === null || etag === null) {
      continue;
    }
    const parsedNumber = Number(partNumber);
    if (!Number.isInteger(parsedNumber)) {
      continue;
    }
    const size = extractXmlTag(block, 'Size');
    parts.push({
      partNumber: parsedNumber,
      etag,
      size: size === null ? undefined : Number(size),
    });
  }
  return { parts, truncated };
}

/** Build the CompleteMultipartUpload request body from the listed parts. */
function buildCompleteMultipartUploadXml(parts: S3MultipartPart[]): string {
  const inner = parts
    .map(
      (part) =>
        `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${escapeXml(part.etag)}</ETag></Part>`
    )
    .join('');
  return `<CompleteMultipartUpload>${inner}</CompleteMultipartUpload>`;
}

/** Turn a non-2xx response into the S3 error it carries (or a status-only one). */
async function toS3FetchError(response: Response, operation: string): Promise<S3FetchError> {
  let code: string | undefined;
  try {
    const body = await response.text();
    code = extractXmlTag(body, 'Code') ?? undefined;
  } catch {
    code = undefined;
  }
  return new S3FetchError(
    response.status,
    code,
    code
      ? `S3 ${operation} failed: ${code} (HTTP ${response.status})`
      : `S3 ${operation} failed (HTTP ${response.status})`
  );
}

/**
 * SigV4-signed `fetch` calls against one S3-compatible backend.
 * The bucket is bound at construction; every call resolves to a
 * path-style URL on that backend's endpoint. `fetchImpl` defaults
 * to the platform fetch and exists so tests can inject a fake —
 * production always uses the platform fetch.
 */
export class S3SignedFetchTransport {
  private readonly signer: SignatureV4;
  private readonly endpoint: S3FetchEndpoint;
  private readonly bucketName: string;
  private readonly fetchImpl: typeof fetch;

  constructor(
    endpoint: S3FetchEndpoint,
    bucketName: string,
    fetchImpl: typeof fetch = globalThis.fetch
  ) {
    this.endpoint = endpoint;
    this.bucketName = bucketName;
    this.fetchImpl = fetchImpl;
    this.signer = new SignatureV4({
      credentials: {
        accessKeyId: endpoint.accessKeyId,
        secretAccessKey: endpoint.secretAccessKey,
      },
      region: endpoint.region,
      service: 's3',
      // The signer takes the hash constructor as a required option
      // with no default; the pure-JS Sha256 is the same one the SDK
      // uses in this runtime.
      sha256: Sha256,
    });
  }

  /** Path-style URL for a key on this backend's endpoint. */
  private urlFor(key: string, query?: Record<string, string>): URL {
    const url = new URL(`${this.endpoint.endpoint}/${this.bucketName}/${encodeStorageKey(key)}`);
    if (query) {
      for (const [name, value] of Object.entries(query)) {
        url.searchParams.set(name, value);
      }
    }
    return url;
  }

  /**
   * Sign one request and send it with the platform fetch, retrying
   * 429 and any 5xx (and fetch throws) up to 2 retries with
   * backoff, honouring Retry-After capped at 2 s. Other statuses
   * return as-is for the caller to interpret (404 is not retried).
   * Throws the last fetch error when retries are exhausted.
   */
  private async sendSigned(
    method: string,
    key: string,
    options?: {
      query?: Record<string, string>;
      body?: string;
      contentType?: string;
      /**
       * Extra headers, signed like content-type. Only host/content-type
       * are proven to survive workerd `fetch` as signed headers — any
       * other header must go through `unsignedHeaders` (spec 287).
       */
      headers?: Record<string, string>;
      /**
       * Headers sent with the request but NOT signed (spec 287).
       * workerd's fetch drops some signed headers on the wire: a
       * signed `Range` never reaches B2, which then answers 400
       * "header 'range' is listed in signed headers, but is not
       * present". Unsigned headers are merged into the fetch call
       * after signing, so they never appear in `SignedHeaders`.
       */
      unsignedHeaders?: Record<string, string>;
    }
  ): Promise<Response> {
    const url = this.urlFor(key, options?.query);
    const headers: Record<string, string> = { host: url.hostname };
    if (options?.contentType) {
      headers['content-type'] = options.contentType;
    }
    for (const [name, value] of Object.entries(options?.headers ?? {})) {
      headers[name.toLowerCase()] = value;
    }
    // Unsigned headers are merged into the fetch call after signing:
    // they ride the wire but never appear in SignedHeaders (spec 287).
    const unsignedHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(options?.unsignedHeaders ?? {})) {
      unsignedHeaders[name.toLowerCase()] = value;
    }
    // The signer escapes the path itself (uriEscapePath): hand it the
    // RAW path, exactly as the SDK serializers do. Passing the
    // already-encoded pathname would double-encode (%20 -> %2520)
    // and the signature would not verify. The fetch URL above stays
    // percent-encoded, as the wire requires.
    const rawPath = `/${this.bucketName}/${key}`;
    const signed = await this.signer.sign(
      new HttpRequest({
        method,
        protocol: 'https:',
        hostname: url.hostname,
        path: rawPath,
        query: Object.fromEntries(url.searchParams.entries()),
        headers,
        body: options?.body,
      })
    );
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= S3_FETCH_MAX_ATTEMPTS; attempt += 1) {
      try {
        const response = await this.fetchImpl(url.toString(), {
          method: signed.method,
          headers: {
            ...(signed.headers as Record<string, string>),
            ...unsignedHeaders,
          },
          body: signed.body,
          signal: AbortSignal.timeout(S3_FETCH_REQUEST_TIMEOUT_MS),
        });
        if (response.status === 429 || response.status >= 500) {
          if (attempt < S3_FETCH_MAX_ATTEMPTS) {
            await sleep(backoffDelayMs(response, attempt));
            continue;
          }
        }
        return response;
      } catch (err) {
        lastError = err;
        if (attempt < S3_FETCH_MAX_ATTEMPTS) {
          await sleep(backoffDelayMs(null, attempt));
          continue;
        }
        throw err;
      }
    }
    // Unreachable: the loop either returns or throws.
    throw lastError;
  }

  /**
   * Verify an object exists via a ranged GET (spec 285). Returns null
   * when the object does not exist (404); any other failure throws
   * after retries. The total size comes from `Content-Range`
   * (`bytes 0-0/<total>`) on a 206, or from `Content-Length` on a 200
   * when the backend ignores Range — the body is never buffered: a
   * 206 body is one byte, a 200 body is cancelled. The Content-Length
   * / Content-Type come from the response headers, never from the
   * caller.
   *
   * Range is sent UNSIGNED (spec 287): workerd's fetch drops a signed
   * Range on the wire and B2 answers 400.
   */
  async verifyObject(key: string): Promise<S3ObjectMetadata | null> {
    const response = await this.sendSigned('GET', key, {
      unsignedHeaders: { range: VERIFY_OBJECT_RANGE },
    });
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw await toS3FetchError(response, 'VerifyObject');
    }
    let contentLength: number;
    if (response.status === 206) {
      // One byte only — read it to release the connection.
      await response.arrayBuffer();
      const contentRange = response.headers.get('content-range');
      const total = contentRange === null ? null : /^bytes \d+-\d+\/(\d+)$/.exec(contentRange)?.[1];
      contentLength = total === null || total === undefined ? NaN : Number(total);
    } else {
      // Range ignored: the total is the Content-Length, and the full
      // body must not be read — cancel it instead.
      await response.body?.cancel();
      contentLength = Number(response.headers.get('content-length'));
    }
    if (!Number.isInteger(contentLength) || contentLength < 0) {
      throw new S3FetchError(
        response.status,
        undefined,
        `S3 VerifyObject failed: missing object size for key ${key}`
      );
    }
    return {
      contentLength,
      contentType: response.headers.get('content-type') ?? undefined,
    };
  }

  /**
   * HeadObject via fetch. Returns null when the object does not
   * exist (404); any other failure throws after retries. The
   * Content-Length / Content-Type come from the response headers,
   * never from the caller.
   *
   * Known-broken live in the web worker (spec 285): B2 answers a
   * signed HEAD with 403 from this runtime, so the confirm path no
   * longer uses it. Kept only for the billing screenshot
   * verification, its one remaining caller — new callers must use
   * `verifyObject` instead.
   */
  async headObject(key: string): Promise<S3ObjectMetadata | null> {
    const response = await this.sendSigned('HEAD', key);
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw await toS3FetchError(response, 'HeadObject');
    }
    const contentLength = Number(response.headers.get('content-length'));
    if (!Number.isInteger(contentLength) || contentLength < 0) {
      throw new S3FetchError(
        response.status,
        undefined,
        `S3 HeadObject failed: missing Content-Length for key ${key}`
      );
    }
    return {
      contentLength,
      contentType: response.headers.get('content-type') ?? undefined,
    };
  }

  /**
   * GetObject via fetch. Returns null when the object does not exist
   * (404); any other failure throws after retries. The body is read
   * fully into memory — the callers of this method serve objects
   * capped at 10 MB at upload (billing screenshots), so this never
   * buffers a large object.
   */
  async getObject(key: string): Promise<S3ObjectBytes | null> {
    const response = await this.sendSigned('GET', key);
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw await toS3FetchError(response, 'GetObject');
    }
    const buffer = await response.arrayBuffer();
    return {
      body: new Uint8Array(buffer),
      contentType: response.headers.get('content-type') ?? undefined,
    };
  }

  /**
   * Ranged GetObject via fetch (spec 337 text preview): reads at
   * most `maxBytes` from the start of the object, so a 500 MB text
   * file is never buffered whole. Returns null on 404; any other
   * failure throws after retries. `totalBytes` comes from the
   * Content-Range total on a 206, or Content-Length when the
   * backend ignores Range (200) — in that case the body stream is
   * read only up to the cap and then cancelled. Range is sent
   * UNSIGNED (spec 287), exactly like verifyObject.
   */
  async getObjectRange(
    key: string,
    maxBytes: number
  ): Promise<{ body: Uint8Array; totalBytes: number | null } | null> {
    const response = await this.sendSigned('GET', key, {
      unsignedHeaders: { range: `bytes=0-${maxBytes - 1}` },
    });
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw await toS3FetchError(response, 'GetObjectRange');
    }
    let totalBytes: number | null = null;
    if (response.status === 206) {
      const contentRange = response.headers.get('content-range');
      const total =
        contentRange === null
          ? null
          : /^bytes \d+-\d+\/(\d+)$/.exec(contentRange)?.[1];
      totalBytes = total === null || total === undefined ? null : Number(total);
    } else {
      const length = Number(response.headers.get('content-length'));
      totalBytes = Number.isInteger(length) && length >= 0 ? length : null;
    }
    if (!response.body) {
      return { body: new Uint8Array(0), totalBytes };
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        received += value.byteLength;
        if (received >= maxBytes) {
          await reader.cancel();
          break;
        }
      }
    }
    const body = new Uint8Array(Math.min(received, maxBytes));
    let offset = 0;
    for (const chunk of chunks) {
      if (offset >= body.byteLength) break;
      const slice = chunk.subarray(0, body.byteLength - offset);
      body.set(slice, offset);
      offset += slice.byteLength;
    }
    return { body, totalBytes };
  }

  /**
   * CreateMultipartUpload via fetch. Returns the upload id, or null
   * when a 200 arrived without one (the caller turns that into its
   * own loud failure, as the SDK path did).
   */
  async createMultipartUpload(key: string, contentType: string): Promise<string | null> {
    const response = await this.sendSigned('POST', key, {
      query: { uploads: '' },
      contentType,
    });
    if (!response.ok) {
      throw await toS3FetchError(response, 'CreateMultipartUpload');
    }
    const uploadId = extractXmlTag(await response.text(), 'UploadId');
    return uploadId && uploadId.length > 0 ? uploadId : null;
  }

  /**
   * ListParts via fetch. Returns the listed parts (PartNumber +
   * ETag required, Size when present). Throws when the listing is
   * truncated: the 500 MB cap bounds real uploads far below the
   * 1,000-part page, so a truncated page means the listing cannot
   * be trusted to assemble the file.
   */
  async listParts(key: string, uploadId: string): Promise<S3MultipartPart[]> {
    const response = await this.sendSigned('GET', key, {
      query: { uploadId, 'max-parts': '1000' },
    });
    if (!response.ok) {
      throw await toS3FetchError(response, 'ListParts');
    }
    const { parts, truncated } = parseListPartsXml(await response.text());
    if (truncated) {
      throw new S3FetchError(
        response.status,
        undefined,
        `S3 ListParts failed: truncated listing for key ${key}`
      );
    }
    return parts;
  }

  /** CompleteMultipartUpload via fetch (parts in PartNumber order). */
  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: S3MultipartPart[]
  ): Promise<void> {
    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    const response = await this.sendSigned('POST', key, {
      query: { uploadId },
      body: buildCompleteMultipartUploadXml(sorted),
      contentType: 'application/xml',
    });
    if (!response.ok) {
      throw await toS3FetchError(response, 'CompleteMultipartUpload');
    }
  }

  /** AbortMultipartUpload via fetch. Any failure throws (callers decide if it is best-effort). */
  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    const response = await this.sendSigned('DELETE', key, { query: { uploadId } });
    if (!response.ok) {
      throw await toS3FetchError(response, 'AbortMultipartUpload');
    }
  }

  /**
   * DeleteObject via fetch (spec 281 §7.1). 404 resolves — S3
   * deletes are idempotent, so a missing object is already in the
   * desired end state. Any other non-2xx after retries throws via
   * toS3FetchError, same as the other operations. Retries follow
   * sendSigned's policy (429 + any 5xx + fetch throws, up to 2
   * retries, Retry-After honoured capped at 2 s).
   */
  async deleteObject(key: string): Promise<void> {
    const response = await this.sendSigned('DELETE', key);
    if (response.status === 404) {
      return;
    }
    if (!response.ok) {
      throw await toS3FetchError(response, 'DeleteObject');
    }
  }
}

/**
 * Build a signed-fetch transport for the B2 backend, or null when
 * B2 is not configured. `backend` lets a caller that already
 * resolved the backend (the multipart routes) reuse it instead of
 * resolving twice; `fetchImpl` exists so tests can inject a fake
 * fetch.
 */
export function createS3FetchTransport(
  backend?: WriteBackendConfig,
  fetchImpl?: typeof fetch
): { transport: S3SignedFetchTransport; bucketName: string; publicUrl: string } | null {
  const resolved = resolveS3FetchBackend(backend);
  if (!resolved) {
    return null;
  }
  return {
    transport: new S3SignedFetchTransport(
      resolved.endpoint,
      resolved.bucketName,
      fetchImpl ?? globalThis.fetch
    ),
    bucketName: resolved.bucketName,
    publicUrl: resolved.publicUrl,
  };
}
