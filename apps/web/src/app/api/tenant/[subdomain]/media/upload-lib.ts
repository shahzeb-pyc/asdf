import { randomUUID } from 'node:crypto';
import {
  UploadUrlResponseSchema,
  MediaItemResponseSchema,
  type ConfirmUploadRequest,
  type DatabaseClient,
  type DatabaseMediaItemRow,
  type IStorageService,
  type MediaItemResponse,
  type UploadUrlRequest,
  type UploadUrlResponse,
} from '@fbuploadpro/contracts';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAdminClient } from '@/lib/auth/clients';
import {
  getStorageQuotaState,
  type StorageQuotaState,
} from '@/lib/billing/storage-quota';
import { encodeStorageKey, getStorageService, trimTrailingSlashes } from '../../../../../lib/storage';
import { createS3FetchTransport } from '@/lib/storage-signed-fetch';

/**
 * Shared media-upload internals (spec 333): the single mint/confirm
 * routes and the batch mint/confirm routes run the exact same key
 * minting, storage verification, quota reads, and row inserts from
 * here, so batch can never drift from single-endpoint semantics.
 */

/** Media row as the handlers consume it (spec 137 §3.7): the contracts
 * row minus workspace_id (not projected by these selects), plus the
 * width/height columns the contracts type does not model yet. */
export type MediaItemRow = Omit<DatabaseMediaItemRow, 'workspace_id'> & {
  width: number | null;
  height: number | null;
};

/**
 * Quota-state provider seam: production resolves the admin client and
 * enforces the plan's storage quota; tests inject a fake. When no
 * client resolves (test harnesses without a database), the check is
 * skipped — in production the admin client is always configured, so
 * the skip is unreachable there.
 */
export type UploadQuotaStateProvider = (userId: string) => Promise<StorageQuotaState | null>;

export async function defaultUploadQuotaState(
  userId: string
): Promise<StorageQuotaState | null> {
  const client = getSupabaseAdminClient();
  if (!client) return null;
  return getStorageQuotaState(client, userId);
}

export async function defaultConfirmQuotaState(
  dbClient: DatabaseClient | SupabaseClient | undefined,
  userId: string
): Promise<StorageQuotaState | null> {
  if (dbClient && 'from' in dbClient && typeof dbClient.from === 'function') {
    return getStorageQuotaState(dbClient as SupabaseClient, userId);
  }
  if (dbClient && 'query' in dbClient && typeof dbClient.query === 'function') {
    return getStorageQuotaState(dbClient as DatabaseClient, userId);
  }
  const admin = getSupabaseAdminClient();
  if (!admin) return null;
  return getStorageQuotaState(admin, userId);
}

/**
 * Mint the media + thumbnail object keys for one upload and presign
 * both PUTs. Purpose selects the key prefix; 'library' is the
 * historical default. 'post-staging' mints composer staged keys —
 * bytes that belong to a post, never to the library (the confirm
 * route only accepts the library prefix, so a staging key can never
 * be confirmed into it).
 */
export async function mintUploadUrls(
  storage: IStorageService,
  userId: string,
  body: UploadUrlRequest
): Promise<UploadUrlResponse> {
  const normalizedFileName = body.fileName.normalize('NFKC');
  let sanitizedFileName = normalizedFileName
    .replaceAll(/[/\\]/g, '_')
    .replace(/[^\p{L}\p{N}._-]/gu, '_')
    .replace(/^_+/, '');

  if (!sanitizedFileName || sanitizedFileName === '.' || sanitizedFileName.startsWith('.')) {
    const ext = body.mimeType.startsWith('image/')
      ? '.jpg'
      : body.mimeType === 'text/plain'
        ? '.txt'
        : '.mp4';
    sanitizedFileName = `upload_${Date.now()}${ext}`;
  }

  const mediaId = randomUUID();
  const mediaKey =
    body.purpose === 'post-staging'
      ? `users/${userId}/post-staging/${mediaId}/${sanitizedFileName}`
      : `users/${userId}/media/${mediaId}/${sanitizedFileName}`;
  const thumbnailExt = body.thumbnailMimeType === 'image/jpeg' ? 'jpeg' : 'webp';
  const thumbnailKey =
    body.purpose === 'post-staging'
      ? `users/${userId}/post-staging/${mediaId}/thumbnail.${thumbnailExt}`
      : `users/${userId}/thumbnails/${mediaId}.${thumbnailExt}`;

  const expiresInSeconds = 900;
  const [mediaResult, thumbnailResult] = await Promise.all([
    storage.getPresignedUploadUrl({
      key: mediaKey,
      contentType: body.mimeType,
      expiresInSeconds,
    }),
    storage.getPresignedUploadUrl({
      key: thumbnailKey,
      contentType: body.thumbnailMimeType,
      expiresInSeconds,
    }),
  ]);

  return UploadUrlResponseSchema.parse({
    mediaId,
    mediaKey,
    mediaUploadUrl: mediaResult.uploadUrl,
    thumbnailKey,
    thumbnailUploadUrl: thumbnailResult.uploadUrl,
    publicMediaUrl: mediaResult.publicUrl,
    publicThumbnailUrl: thumbnailResult.publicUrl,
    expiresInSeconds,
  });
}

/**
 * Server-side view of an object already uploaded to storage (spec 139).
 *
 * The shared storage service (`IStorageService`) has no head-object
 * operation, so confirmation verifies existence through this narrow
 * interface instead: the production implementation below issues a
 * signed-fetch ranged GET against the ACTIVE WRITE backend (spec 259:
 * B2 when configured, else R2) — the AWS SDK's live HeadObject fails
 * from this worker (spec 273), and the signed-fetch HEAD fails too
 * (B2 answers 403 from this worker, spec 285), so verification is a
 * GET with `Range: bytes=0-0` over plain `fetch` with SigV4 signing,
 * and tests inject a fake verifier or stub `fetch`. Only the metadata
 * the confirm step is allowed to trust is exposed.
 */
export interface StorageObjectMetadata {
  contentLength: number;
  contentType?: string | undefined;
}

export interface MediaStorageVerifier {
  /** Resolves to the object's metadata, or `null` when it does not exist. */
  verifyObject(key: string): Promise<StorageObjectMetadata | null>;
  /** Derives the stored public URL for a key, exactly as upload-url does. */
  getPublicUrl(key: string): string;
}

export function createDefaultMediaStorageVerifier(): MediaStorageVerifier {
  const resolved = createS3FetchTransport();
  if (resolved) {
    const { transport, publicUrl } = resolved;
    // Public URL construction matches the storage providers exactly
    // (same helper, same per-segment key encoding).
    return {
      verifyObject(key: string) {
        return transport.verifyObject(key);
      },
      getPublicUrl: (key: string) =>
        `${trimTrailingSlashes(publicUrl)}/${encodeStorageKey(key.replace(/^\/+/, ''))}`,
    };
  }

  // No storage backend configured: outside production this resolves to the shared
  // mock storage provider, whose uploaded-object registry is the record
  // of what was actually uploaded. In production getStorageService()
  // throws, which the caller turns into a generic failure — an upload
  // is never confirmed without verification.
  const storage = getStorageService();
  return {
    verifyObject(key: string) {
      const uploadedObjects = (
        storage as unknown as {
          uploadedObjects?: Map<string, { contentType: string; byteLength: number }>;
        }
      ).uploadedObjects;
      const entry = uploadedObjects?.get(key);
      if (!entry) {
        return Promise.resolve(null);
      }
      return Promise.resolve({
        contentLength: entry.byteLength,
        contentType: entry.contentType,
      });
    },
    getPublicUrl: (key: string) => storage.getPublicUrl(key),
  };
}

export const UPLOAD_VERIFICATION_FAILED_MESSAGE =
  'We could not verify this upload. Please try uploading the file again.';

/**
 * Ownership validation for a confirm item's storage keys, run before
 * any storage probe so a key that belongs to someone else is never
 * even probed. The media key must be the one upload-url minted for
 * this user and this media item; the thumbnail key (best-effort, not
 * head-checked) must sit under the same user's thumbnails prefix for
 * this item, and its stored URL is derived from the key, never taken
 * from the request. Returns null when either key is not the caller's.
 */
export function isOwnedMediaStorageKey(
  userId: string,
  mediaId: string,
  storageKey: string
): boolean {
  const expectedMediaKeyPrefix = `users/${userId}/media/${mediaId}/`;
  if (!storageKey.startsWith(expectedMediaKeyPrefix)) {
    return false;
  }
  const uploadedFileName = storageKey.slice(expectedMediaKeyPrefix.length);
  return (
    uploadedFileName.length > 0 &&
    !uploadedFileName.includes('/') &&
    !uploadedFileName.includes('\\')
  );
}

export function validateConfirmStorageKeys(
  userId: string,
  body: ConfirmUploadRequest,
  verifier: MediaStorageVerifier
): { thumbnailKey: string | null; thumbnailUrl: string | null } | null {
  if (!isOwnedMediaStorageKey(userId, body.mediaId, body.storageKey)) {
    return null;
  }

  if (body.thumbnailKey) {
    const expectedThumbnailKeyPrefix = `users/${userId}/thumbnails/${body.mediaId}.`;
    if (!body.thumbnailKey.startsWith(expectedThumbnailKeyPrefix)) {
      return null;
    }
    return {
      thumbnailKey: body.thumbnailKey,
      thumbnailUrl: verifier.getPublicUrl(body.thumbnailKey),
    };
  }

  return { thumbnailKey: null, thumbnailUrl: null };
}

export function mediaRowToResponse(row: MediaItemRow): MediaItemResponse {
  return MediaItemResponseSchema.parse({
    id: row.id,
    userId: row.user_id,
    folderId: row.folder_id ?? null,
    name: row.name,
    fileSize: Number(row.file_size),
    mimeType: row.mime_type,
    mediaType: row.media_type,
    storageKey: row.storage_key,
    url: row.url,
    thumbnailKey: row.thumbnail_key ?? null,
    thumbnailUrl: row.thumbnail_url ?? null,
    durationSeconds:
      row.duration_seconds !== null && row.duration_seconds !== undefined
        ? Number(row.duration_seconds)
        : null,
    aspectRatio: row.aspect_ratio ?? 'unknown',
    captionText: row.caption_text ?? null,
    width: row.width !== null && row.width !== undefined ? Number(row.width) : null,
    height: row.height !== null && row.height !== undefined ? Number(row.height) : null,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  });
}

/** One media_items row to insert, column-named exactly as stored. */
export interface MediaInsertRow {
  id: string;
  user_id: string;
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
  width: number | null;
  height: number | null;
}

const MEDIA_INSERT_COLUMNS = [
  'id',
  'user_id',
  'folder_id',
  'name',
  'file_size',
  'mime_type',
  'media_type',
  'storage_key',
  'url',
  'thumbnail_key',
  'thumbnail_url',
  'duration_seconds',
  'aspect_ratio',
  'caption_text',
  'width',
  'height',
] as const;

export class MediaDatabaseUnavailableError extends Error {
  constructor() {
    super('Database service unavailable');
    this.name = 'MediaDatabaseUnavailableError';
  }
}

type SqlDbClient = DatabaseClient & {
  query: <T>(sql: string, params?: unknown[]) => Promise<T[]>;
  withTransaction?: (
    callback: (tx: {
      query: (sql: string, params?: unknown[]) => Promise<{ rows: MediaItemRow[]; rowCount?: number }>;
    }) => Promise<MediaItemRow[]>
  ) => Promise<MediaItemRow[]>;
};

function asSqlClient(
  dbClient: DatabaseClient | SupabaseClient | undefined
): SqlDbClient | null {
  if (!dbClient) return null;
  const record = dbClient as unknown as Record<string, unknown>;
  if (
    (typeof record.query === 'function') ||
    (typeof record.withTransaction === 'function')
  ) {
    return dbClient as SqlDbClient;
  }
  return null;
}

function resolveSupabaseClient(
  dbClient: DatabaseClient | SupabaseClient | undefined
): SupabaseClient | null {
  return (dbClient && 'from' in dbClient ? dbClient : getSupabaseAdminClient()) as SupabaseClient | null;
}

/** Fetch existing media rows by id (any owner — callers check user_id). */
export async function fetchMediaItemsByIds(
  dbClient: DatabaseClient | SupabaseClient | undefined,
  ids: string[]
): Promise<MediaItemRow[]> {
  if (ids.length === 0) return [];
  const sql = asSqlClient(dbClient);
  if (sql) {
    return sql.query<MediaItemRow>(
      'SELECT * FROM media_items WHERE id = ANY($1::uuid[])',
      [ids]
    );
  }
  const supabase = resolveSupabaseClient(dbClient);
  if (!supabase) throw new MediaDatabaseUnavailableError();
  const { data, error } = await supabase.from('media_items').select().in('id', ids);
  if (error) throw error;
  return (data ?? []) as MediaItemRow[];
}

/**
 * Bulk-insert media rows, ignoring ids that already exist
 * (`ON CONFLICT (id) DO NOTHING`) so a re-confirm is idempotent
 * instead of a 500 (spec 333). Returns only the rows this call
 * actually inserted; callers fetch any missing ids to recover the
 * pre-existing rows. Throws on a real insert failure.
 */
export async function insertMediaItemsIgnoreConflicts(
  dbClient: DatabaseClient | SupabaseClient | undefined,
  rows: MediaInsertRow[]
): Promise<MediaItemRow[]> {
  if (rows.length === 0) return [];
  const sql = asSqlClient(dbClient);
  if (sql) {
    const executeInsert = async (tx: {
      query: (sql: string, params?: unknown[]) => Promise<{ rows: MediaItemRow[]; rowCount?: number }>;
    }): Promise<MediaItemRow[]> => {
      const valuesSql = rows
        .map((_, rowIndex) => {
          const base = rowIndex * MEDIA_INSERT_COLUMNS.length;
          const placeholders = MEDIA_INSERT_COLUMNS.map((_, colIndex) => `$${base + colIndex + 1}`);
          return `(${placeholders.join(', ')}, now(), now())`;
        })
        .join(', ');
      const params = rows.flatMap((row) =>
        MEDIA_INSERT_COLUMNS.map((column) => row[column])
      );
      const insertRes = await tx.query(
        `INSERT INTO media_items (
           ${MEDIA_INSERT_COLUMNS.join(', ')}, created_at, updated_at
         ) VALUES ${valuesSql}
         ON CONFLICT (id) DO NOTHING
         RETURNING *`,
        params
      );
      return insertRes.rows;
    };

    if (typeof sql.withTransaction === 'function') {
      return sql.withTransaction(executeInsert);
    }
    return executeInsert({
      query: async (querySql, params) => {
        const resultRows = await sql.query<MediaItemRow>(querySql, params);
        return { rows: resultRows, rowCount: resultRows.length };
      },
    });
  }

  const supabase = resolveSupabaseClient(dbClient);
  if (!supabase) throw new MediaDatabaseUnavailableError();
  const { data, error } = await supabase
    .from('media_items')
    .upsert(rows, { onConflict: 'id', ignoreDuplicates: true })
    .select();
  if (error) throw error;
  return (data ?? []) as MediaItemRow[];
}

/** Run `fn` over items with at most `limit` in flight, preserving order. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await fn(items[index] as T, index);
    }
  });
  await Promise.all(workers);
  return results;
}
