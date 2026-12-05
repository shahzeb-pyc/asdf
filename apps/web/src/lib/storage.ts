import { z } from 'zod';
import {
  S3Client,
  PutObjectCommand,
  CopyObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type {
  CopyObjectParams,
  IStorageService,
  ListedObject,
  ListObjectsParams,
  PresignedUploadParams,
  PresignedUploadResult,
  PutObjectParams,
  PutObjectResult,
} from '@fbuploadpro/contracts';
// Test-only mock. Only used by the non-production fallback in getStorageService()
// below; never instantiated in production (a storage backend is always configured there).
import { getMockStorageProvider } from '../../tests/helpers/mock-storage';
import type { S3SignedFetchTransport } from './storage-signed-fetch';

/**
 * Backblaze B2 configuration (spec 259). The web app touches only the
 * media bucket (`fbuploadpro-media-prod`); the ADU buffer bucket is
 * downloader-side and never appears here.
 *
 * The application key must be a standard (non-master) scoped key: the
 * master key CANNOT authenticate the S3-Compatible API at all, so an
 * app running with the master key would fail auth on every call.
 * The region is the account's single B2 region (verified live:
 * `eu-central-003`); the S3 endpoint and the signing region must match
 * the bucket's region exactly or requests fail with signature errors.
 *
 * R2 is retired (spec 281): there is no R2 config, no R2 client and
 * no fallback anywhere in this module. The only R2-named variable
 * left is `R2_PUBLIC_URL` — the shared public base (§6.4 of the
 * spec), not a credential.
 */
export const B2ConfigSchema = z.object({
  applicationKeyId: z.string().min(1, 'B2_APPLICATION_KEY_ID is required'),
  applicationKey: z.string().min(1, 'B2_APPLICATION_KEY is required'),
  bucketName: z.string().min(1, 'B2_BUCKET_NAME is required'),
  region: z.string().min(1, 'B2_REGION is required'),
});

export type B2Config = z.infer<typeof B2ConfigSchema>;

export function getB2Config(): B2Config | null {
  const applicationKeyId = process.env.B2_APPLICATION_KEY_ID;
  const applicationKey = process.env.B2_APPLICATION_KEY;
  const bucketName = process.env.B2_BUCKET_NAME;
  const region = process.env.B2_REGION;

  if (!applicationKeyId || !applicationKey || !bucketName || !region) {
    return null;
  }

  const result = B2ConfigSchema.safeParse({
    applicationKeyId,
    applicationKey,
    bucketName,
    region,
  });

  return result.success ? result.data : null;
}

/** S3 endpoint for a B2 region: `https://s3.<region>.backblazeb2.com`. */
export function getB2Endpoint(region: string): string {
  return `https://s3.${region}.backblazeb2.com`;
}

/**
 * Explicit network bounds for the S3 client (spec 139). Without
 * these, the AWS SDK v3 defaults leave request/connection timeouts
 * disabled (a hung storage connection can stall a serverless invocation
 * indefinitely) and the retry count implicit. `requestHandler` is
 * passed as plain NodeHttpHandler options — the SDK instantiates the
 * handler from them — so no extra handler package is needed.
 *
 * The client is presigning-only (spec 273): every live S3 call the
 * provider makes goes through the signed-fetch transport, because
 * the SDK's live calls fail from the web worker.
 */
export const B2_MAX_ATTEMPTS = 3;
export const B2_REQUEST_TIMEOUT_MS = 15_000;
export const B2_CONNECTION_TIMEOUT_MS = 5_000;

/**
 * B2 S3 client (spec 259): real region (NOT `'auto'`), endpoint
 * `https://s3.<region>.backblazeb2.com`, scoped application key as the
 * S3 credentials. No `forcePathStyle` — B2 supports virtual-hosted
 * style. Presigned PUT URLs (the app's only presigned flow) are
 * supported by B2; presigned POST is not supported and is never used.
 */
export function createB2S3Client(config: B2Config): S3Client {
  return new S3Client({
    region: config.region,
    endpoint: getB2Endpoint(config.region),
    credentials: {
      accessKeyId: config.applicationKeyId,
      secretAccessKey: config.applicationKey,
    },
    maxAttempts: B2_MAX_ATTEMPTS,
    requestHandler: {
      connectionTimeout: B2_CONNECTION_TIMEOUT_MS,
      requestTimeout: B2_REQUEST_TIMEOUT_MS,
      throwOnRequestTimeout: true,
    },
  });
}

export function trimTrailingSlashes(str: string): string {
  let end = str.length;
  while (end > 0 && str.codePointAt(end - 1) === 47) {
    end--;
  }
  return str.slice(0, end);
}

/**
 * Percent-encode each path segment of a storage key, preserving `/`
 * separators (spec 257). Storage keys are raw strings — a Devanagari
 * or space-containing filename must reach Meta as a percent-encoded
 * URL or its fetcher cannot fetch the media — but encoding the
 * slashes would break the key. ASCII keys are byte-identical through
 * this.
 */
export function encodeStorageKey(key: string): string {
  return key
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/**
 * The shared public base for media URLs (`R2_PUBLIC_URL`, value
 * `https://media.vinsmokemedia.online`). The variable names the public
 * base, NOT the backend: the domain was repointed at B2 in phase 2f
 * (spec 281) while the keys stay identical, so no stored URL ever
 * changes. The name is historical (spec 279 C4 rename deferred) —
 * do not remove or rename it. Returns null when the variable is
 * absent or not a valid URL.
 */
export function getPublicBaseUrl(): string | null {
  const publicUrl = process.env.R2_PUBLIC_URL;
  if (!publicUrl) return null;
  const result = z.string().url().safeParse(publicUrl);
  return result.success ? result.data : null;
}

/** True for an S3 "object does not exist" failure (any spelling). */
export function isStorageNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const candidate = err as {
    name?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    candidate.$metadata?.httpStatusCode === 404 ||
    candidate.name === 'NotFound' ||
    candidate.name === 'NoSuchKey' ||
    candidate.Code === '404' ||
    candidate.Code === 'NoSuchKey'
  );
}

/**
 * The web app's storage service: the shared base interface plus
 * the server-side copy/list operations the media/posting
 * separation needs (post-owned copies, staged-upload sweep).
 *
 * Deliberately a WEB-ONLY extension, not a widening of the shared
 * `IStorageService`: the download-worker's own implementers
 * (R2 binding sink, test fakes) must not grow copy/list methods
 * they never use, and widening the shared interface broke their
 * typecheck. Only the separation code depends on this interface;
 * everything else keeps depending on the base.
 */
export interface IStorageServiceWithCopy extends IStorageService {
  copyObject(params: CopyObjectParams): Promise<void>;
  listObjects(params: ListObjectsParams): Promise<ListedObject[]>;
}

/** Minimal config for one S3-compatible backend: its bucket + the shared public base. */
export interface SingleBackendConfig {
  bucketName: string;
  publicUrl: string;
}

/**
 * One S3-compatible backend (one bucket behind one endpoint). The
 * client is presigning-only; live deletes go through the signed-fetch
 * transport (spec 273/281) because the SDK's live calls fail from
 * the web worker, and live put/list/copy are proven working on the
 * SDK under workerd (spec 279 B1 probe).
 */
export class S3StorageProvider implements IStorageServiceWithCopy {
  protected readonly client: S3Client;
  protected readonly bucketName: string;
  protected readonly publicUrl: string;
  private readonly transport: S3SignedFetchTransport | null;

  constructor(
    config: SingleBackendConfig,
    client: S3Client,
    transport?: S3SignedFetchTransport | null
  ) {
    this.bucketName = config.bucketName;
    this.publicUrl = config.publicUrl;
    this.client = client;
    this.transport = transport ?? null;
  }

  async getPresignedUploadUrl(params: PresignedUploadParams): Promise<PresignedUploadResult> {
    const expiresIn = params.expiresInSeconds ?? 900;
    const command = new PutObjectCommand({
      Bucket: this.bucketName,
      Key: params.key,
      ContentType: params.contentType,
    });

    const uploadUrl = await getSignedUrl(this.client, command, { expiresIn });
    return {
      uploadUrl,
      publicUrl: this.getPublicUrl(params.key),
      expiresInSeconds: expiresIn,
    };
  }

  async putObject(params: PutObjectParams): Promise<PutObjectResult> {
    const command = new PutObjectCommand({
      Bucket: this.bucketName,
      Key: params.key,
      Body: params.body,
      ContentType: params.contentType,
      ContentLength: params.body.byteLength,
    });
    await this.client.send(command);
    return {
      key: params.key,
      publicUrl: this.getPublicUrl(params.key),
      byteLength: params.body.byteLength,
    };
  }

  /**
   * Delete via the signed-fetch transport (spec 281 §7.2): the live
   * SDK delete is unreliable from this worker, and the transport's
   * 404-means-success rule makes retries idempotent. The transport
   * is built lazily here (dynamic import) on purpose: a static
   * import would cycle storage.ts <-> storage-signed-fetch.ts, and
   * that cycle hands the transport the partially-initialized real
   * module — which broke the mocked-backend tests (the transport
   * saw no backend at all). Throws when no transport can be built
   * — a provider without one cannot delete, and failing loud beats
   * silently keeping the object.
   */
  async deleteObject(key: string): Promise<void> {
    if (this.transport) {
      await this.transport.deleteObject(key);
      return;
    }
    const { createS3FetchTransport } = await import('./storage-signed-fetch');
    const fetched = createS3FetchTransport();
    if (!fetched) {
      throw new Error('Storage delete is not configured: no signed-fetch transport');
    }
    await fetched.transport.deleteObject(key);
  }

  /**
   * Server-side copy: the bytes never travel through the app
   * server. CopySource carries the bucket plus the key with each
   * path segment URL-encoded (slashes stay literal — encoding them
   * breaks the copy).
   */
  async copyObject(params: CopyObjectParams): Promise<void> {
    const encodedKey = encodeStorageKey(params.sourceKey);
    const command = new CopyObjectCommand({
      Bucket: this.bucketName,
      CopySource: `${this.bucketName}/${encodedKey}`,
      Key: params.destinationKey,
    });
    await this.client.send(command);
  }

  async listObjects(params: ListObjectsParams): Promise<ListedObject[]> {
    const command = new ListObjectsV2Command({
      Bucket: this.bucketName,
      Prefix: params.prefix,
      MaxKeys: params.maxKeys ?? 1000,
    });
    const result = await this.client.send(command);
    return (result.Contents ?? [])
      .filter((entry) => typeof entry.Key === 'string')
      .map((entry) => ({
        key: entry.Key as string,
        lastModified: entry.LastModified ?? null,
      }));
  }

  getPublicUrl(key: string): string {
    const trimmedBase = trimTrailingSlashes(this.publicUrl);
    const trimmedKey = key.replace(/^\/+/, '');
    return `${trimmedBase}/${encodeStorageKey(trimmedKey)}`;
  }
}

export class B2StorageProvider extends S3StorageProvider {
  constructor(
    config: B2Config,
    publicUrl: string,
    client?: S3Client,
    transport?: S3SignedFetchTransport
  ) {
    super(
      { bucketName: config.bucketName, publicUrl },
      client ?? createB2S3Client(config),
      // No eager transport build here: deleteObject builds it
      // lazily (see above) so this module never statically imports
      // storage-signed-fetch, which would cycle back here.
      transport
    );
  }
}

/**
 * Default cap on in-flight storage deletes in one request
 * (spec 281 §7.3). The Dec 3–5 bulk deletes fired ~1,800
 * simultaneous SDK deletes; the bound caps the burst without
 * serializing the whole operation. Per-request, not global.
 */
export const DELETE_CONCURRENCY = 10;

/** Per-key outcome of a bounded bulk delete. */
export interface BulkDeleteResult {
  succeeded: string[];
  failed: string[];
}

/**
 * Delete keys with bounded concurrency, collecting per-key outcomes
 * instead of failing fast: one flaky key must not lose the error
 * for the rest, and the caller decides per key whether its row may
 * be deleted (fail-safe deletes, spec 281 §7.4). Failures are
 * logged loudly here; the caller maps them to its 500 + failedKeys
 * response. The transport's 3 attempts are the retry budget —
 * routes do not add a second retry loop.
 */
export async function deleteStorageKeysBounded(
  storage: Pick<IStorageService, 'deleteObject'>,
  keys: string[],
  concurrency: number = DELETE_CONCURRENCY
): Promise<BulkDeleteResult> {
  const succeeded: string[] = [];
  const failed: string[] = [];
  const limit = Math.max(1, Math.floor(concurrency));
  for (let i = 0; i < keys.length; i += limit) {
    const chunk = keys.slice(i, i + limit);
    const results = await Promise.allSettled(chunk.map((key) => storage.deleteObject(key)));
    results.forEach((result, index) => {
      const key = chunk[index] as string;
      if (result.status === 'fulfilled') {
        succeeded.push(key);
      } else {
        failed.push(key);
        console.error(`Failed to delete storage key ${key}:`, result.reason);
      }
    });
  }
  return { succeeded, failed };
}

/**
 * The B2 backend's config, or null when B2 is not configured.
 * There is exactly one backend now (spec 281): callers that used
 * to branch on the backend kind now take the B2 path directly.
 *
 * Deliberately a CONFIG, not a built client: the multipart routes
 * build their S3 client from the config with the imported
 * `createB2S3Client` factory, and tests fake the client at that
 * factory seam. Building the client inside storage.ts would bypass
 * those fakes and hit the real network.
 */
export type WriteBackendConfig = { config: B2Config; publicUrl: string };

export function getWriteBackendConfig(): WriteBackendConfig | null {
  const b2Config = getB2Config();
  if (!b2Config) {
    return null;
  }
  const publicBase = getPublicBaseUrl();
  if (!publicBase) {
    // B2 without the shared public base is a misconfiguration, not
    // a reason to silently fall back: fail the lookup and let
    // getStorageService() throw in production.
    return null;
  }
  return { config: b2Config, publicUrl: publicBase };
}

/** Bucket + public base for the write-backend config. */
export function writeBackendBucket(backend: WriteBackendConfig): SingleBackendConfig {
  return { bucketName: backend.config.bucketName, publicUrl: backend.publicUrl };
}

/**
 * Backend selection (spec 281): B2 is the only backend. R2 is
 * retired — R2 vars set alongside B2 are ignored, never silently
 * fallen back to.
 * - B2 configured → B2 provider.
 * - Neither → production throws (naming the B2 vars); dev/test
 *   fall back to the mock as today.
 */
export function getStorageService(): IStorageServiceWithCopy {
  const b2Config = getB2Config();
  if (b2Config) {
    const publicBase = getPublicBaseUrl();
    if (!publicBase) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error(
          'Backblaze B2 storage is configured (B2_APPLICATION_KEY_ID, B2_APPLICATION_KEY, B2_BUCKET_NAME, B2_REGION) but the shared public base R2_PUBLIC_URL is missing in production'
        );
      }
    } else {
      return new B2StorageProvider(b2Config, publicBase);
    }
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'No storage backend is configured in production: Backblaze B2 storage credentials (B2_APPLICATION_KEY_ID, B2_APPLICATION_KEY, B2_BUCKET_NAME, B2_REGION) are strictly required'
    );
  }
  // Development/test fallback only. The mock lives in tests/helpers/ and is
  // never instantiated in production (a storage backend is always configured there).
  return getMockStorageProvider();
}
