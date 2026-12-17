import { type NextRequest, NextResponse } from 'next/server';
import {
  type DatabaseMediaItemRow,
  ConfirmUploadRequestSchema,
  deriveDefaultCaptionFromFilename,
  MediaItemResponseSchema,
  type DatabaseClient,
} from '@fbuploadpro/contracts';
import { resolveTenantSession } from '@/lib/agent-auth';
import { getSupabaseAdminClient } from '@/lib/auth/clients';
import { logServerError, trackServerEvent } from '@/lib/server-analytics';
import {
  checkStorageQuota,
  getStorageQuotaState,
  type StorageQuotaState,
} from '@/lib/billing/storage-quota';
import { encodeStorageKey, getStorageService, trimTrailingSlashes } from '../../../../../../lib/storage';
import { createS3FetchTransport } from '@/lib/storage-signed-fetch';
import type { SupabaseClient } from '@supabase/supabase-js';

/** Media row as the handlers consume it (spec 137 §3.7): the contracts
 * row minus workspace_id (not projected by these selects), plus the
 * width/height columns the contracts type does not model yet. */
type MediaItemRow = Omit<DatabaseMediaItemRow, 'workspace_id'> & {
  width: number | null;
  height: number | null;
};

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

function uploadVerificationFailed(): NextResponse {
  // One plain-language message for every verification failure: it does
  // not reveal whether the problem was ownership, the file, or its size.
  return NextResponse.json(
    {
      error: 'INVALID_REQUEST',
      message: 'We could not verify this upload. Please try uploading the file again.',
    },
    { status: 400 }
  );
}

/**
 * Quota-state provider seam, mirroring the storage verifier: tests
 * inject a fake; production resolves a client from the injected
 * database client or the admin client. When no client resolves
 * (test harnesses without a database), the check is skipped — in
 * production a client always resolves, so the skip is unreachable
 * there.
 */
export type ConfirmQuotaStateProvider = (userId: string) => Promise<StorageQuotaState | null>;

async function defaultConfirmQuotaState(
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

export async function handleConfirmUpload(
  request: NextRequest,
  subdomain: string,
  dbClient?: DatabaseClient | SupabaseClient,
  storageVerifier?: MediaStorageVerifier,
  quotaStateProvider?: ConfirmQuotaStateProvider
): Promise<NextResponse> {
  const resolved = await resolveTenantSession(request, subdomain, {
    allowAgentKey: true, dbClient,
  });
  if ('errorResponse' in resolved) return resolved.errorResponse;
  const session = resolved.session;
  const agentKeyId = resolved.agentKeyId;

  // 3. Request payload validation
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch (_e) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', message: 'Invalid JSON' },
      { status: 400 }
    );
  }

  const parsed = ConfirmUploadRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const body = parsed.data;

  const resolvedCaptionText =
    body.captionText !== undefined
      ? body.captionText
      : deriveDefaultCaptionFromFilename(body.name);

  // 4. Verify the upload against storage before anything is saved
  // (spec 139). The client-supplied storage key, URL and file size are
  // never trusted: the key must be the one upload-url minted for this
  // user and this media item, the object must actually exist, and the
  // stored size, content type and URL all come from storage itself.
  //
  // The ownership check runs before the existence check so a key that
  // belongs to someone else is never even probed in storage.
  const expectedMediaKeyPrefix = `users/${session.userId}/media/${body.mediaId}/`;
  if (!body.storageKey.startsWith(expectedMediaKeyPrefix)) {
    return uploadVerificationFailed();
  }
  const uploadedFileName = body.storageKey.slice(expectedMediaKeyPrefix.length);
  if (
    uploadedFileName.length === 0 ||
    uploadedFileName.includes('/') ||
    uploadedFileName.includes('\\')
  ) {
    return uploadVerificationFailed();
  }

  let verifier: MediaStorageVerifier;
  let objectMetadata: StorageObjectMetadata | null;
  // Assigned inside the try below before verifyObject runs; every
  // path that reaches the quota verdict has passed that assignment
  // (the catch and the thumbnail-key refusal both return first).
  let quotaResultPromise!: Promise<
    | { state: StorageQuotaState | null; error?: undefined }
    | { state?: undefined; error: unknown }
  >;
  let verifiedUrl: string;
  let verifiedThumbnailKey: string | null = null;
  let verifiedThumbnailUrl: string | null = null;
  try {
    verifier = storageVerifier ?? createDefaultMediaStorageVerifier();

    if (body.thumbnailKey) {
      // Thumbnails are minted by upload-url under the same user's
      // thumbnails prefix for this media item; the stored thumbnail URL
      // is derived from that key, never taken from the request. (The
      // thumbnail itself stays best-effort, so it is not head-checked —
      // only the main media object is.)
      const expectedThumbnailKeyPrefix = `users/${session.userId}/thumbnails/${body.mediaId}.`;
      if (!body.thumbnailKey.startsWith(expectedThumbnailKeyPrefix)) {
        return uploadVerificationFailed();
      }
      verifiedThumbnailKey = body.thumbnailKey;
      verifiedThumbnailUrl = verifier.getPublicUrl(body.thumbnailKey);
    }

    // Spec 332: the quota read is independent of storage
    // verification, so it runs alongside verifyObject instead of
    // after it. The result is wrapped so a quota failure cannot
    // become an unhandled rejection while verification is in
    // flight, and error precedence is unchanged: an unverifiable
    // upload still answers 400 before quota is consulted.
    quotaResultPromise = (async (): Promise<
      | { state: StorageQuotaState | null; error?: undefined }
      | { state?: undefined; error: unknown }
    > => {
      try {
        const state = await (quotaStateProvider ??
          ((userId: string) => defaultConfirmQuotaState(dbClient, userId)))(
          session.userId
        );
        return { state };
      } catch (error) {
        return { error };
      }
    })();

    objectMetadata = await verifier.verifyObject(body.storageKey);
    verifiedUrl = verifier.getPublicUrl(body.storageKey);
  } catch (err) {
    logServerError('[media/confirm] Failed to confirm media upload', err, {
      source: 'media-confirm',
      subdomain,
    });
    return NextResponse.json(
      { error: 'INTERNAL_ERROR', message: 'Failed to confirm media upload' },
      { status: 500 }
    );
  }

  if (
    !objectMetadata ||
    !Number.isInteger(objectMetadata.contentLength) ||
    objectMetadata.contentLength <= 0
  ) {
    return uploadVerificationFailed();
  }

  const verifiedFileSize = objectMetadata.contentLength;
  const verifiedMimeType = objectMetadata.contentType?.trim()
    ? objectMetadata.contentType.trim()
    : body.mimeType;

  // Storage quota gate on VERIFIED bytes — the real enforcement.
  // Upload start only saw the client-declared size, which a caller
  // can understate; nothing lands here over quota. No active period
  // → quota 0 → refused. Usage sums live rows only, so deleting a
  // file frees its quota immediately. The read itself started
  // alongside verifyObject above (spec 332); only the verdict is
  // applied here, after the verified size is known.
  const quotaResult = await quotaResultPromise;
  if (quotaResult.error) {
    logServerError('[media/confirm] Failed to check storage quota', quotaResult.error, {
      source: 'media-confirm',
      subdomain,
    });
    return NextResponse.json(
      { error: 'INTERNAL_ERROR', message: 'Failed to confirm media upload' },
      { status: 500 }
    );
  }
  if (quotaResult.state && session.role !== 'admin') {
    const check = checkStorageQuota(quotaResult.state, verifiedFileSize);
    if (!check.allowed) {
      return NextResponse.json(
        { error: 'STORAGE_QUOTA_EXCEEDED', message: check.message },
        { status: check.noQuota ? 403 : 413 }
      );
    }
  }

  try {
    let insertedRow: MediaItemRow;

    if (
      dbClient &&
      (('query' in dbClient && typeof (dbClient as unknown as Record<string, unknown>).query === 'function') ||
        ('withTransaction' in dbClient && typeof (dbClient as unknown as Record<string, unknown>).withTransaction === 'function'))
    ) {
      const executeInsert = async (tx: {
        query: (sql: string, params?: unknown[]) => Promise<{ rows: MediaItemRow[]; rowCount?: number }>;
      }) => {
        const insertRes = await tx.query(
          `INSERT INTO media_items (
             id, user_id, folder_id, name, file_size, mime_type, media_type,
             storage_key, url, thumbnail_key, thumbnail_url, duration_seconds,
             aspect_ratio, caption_text, width, height, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7,
             $8, $9, $10, $11, $12,
             $13, $14, $15, $16, now(), now()
           )
           RETURNING *`,
          [
            body.mediaId,
            session.userId,
            body.folderId ?? null,
            body.name,
            verifiedFileSize,
            verifiedMimeType,
            body.mediaType,
            body.storageKey,
            verifiedUrl,
            verifiedThumbnailKey,
            verifiedThumbnailUrl,
            body.durationSeconds ?? null,
            body.aspectRatio ?? 'unknown',
            resolvedCaptionText,
            body.width ?? null,
            body.height ?? null,
          ]
        );

        return insertRes.rows[0];
      };

      if (typeof dbClient.withTransaction === 'function') {
        insertedRow = await dbClient.withTransaction(executeInsert);
      } else {
        insertedRow = await executeInsert({
          query: async (sql, params) => {
            const rows = await dbClient.query<MediaItemRow>(sql, params);
            return { rows, rowCount: rows.length };
          },
        });
      }
    } else {
      const supabase = (dbClient && 'from' in dbClient ? dbClient : getSupabaseAdminClient()) as SupabaseClient | null;
      if (!supabase) {
        return NextResponse.json({ error: 'Database service unavailable' }, { status: 500 });
      }

      const { data, error } = await supabase
        .from('media_items')
        .insert({
          id: body.mediaId,
          user_id: session.userId,
          folder_id: body.folderId ?? null,
          name: body.name,
          file_size: verifiedFileSize,
          mime_type: verifiedMimeType,
          media_type: body.mediaType,
          storage_key: body.storageKey,
          url: verifiedUrl,
          thumbnail_key: verifiedThumbnailKey,
          thumbnail_url: verifiedThumbnailUrl,
          duration_seconds: body.durationSeconds ?? null,
          aspect_ratio: body.aspectRatio ?? 'unknown',
          caption_text: resolvedCaptionText,
          width: body.width ?? null,
          height: body.height ?? null,
        })
        .select()
        .single();

      if (error || !data) {
        return NextResponse.json(
          { error: 'INTERNAL_ERROR', message: 'Failed to confirm media upload' },
          { status: 500 }
        );
      }

      insertedRow = data;
    }

    const responsePayload = MediaItemResponseSchema.parse({
      id: insertedRow.id,
      userId: insertedRow.user_id,
      folderId: insertedRow.folder_id ?? null,
      name: insertedRow.name,
      fileSize: Number(insertedRow.file_size),
      mimeType: insertedRow.mime_type,
      mediaType: insertedRow.media_type,
      storageKey: insertedRow.storage_key,
      url: insertedRow.url,
      thumbnailKey: insertedRow.thumbnail_key ?? null,
      thumbnailUrl: insertedRow.thumbnail_url ?? null,
      durationSeconds:
        insertedRow.duration_seconds !== null && insertedRow.duration_seconds !== undefined
          ? Number(insertedRow.duration_seconds)
          : null,
      aspectRatio: insertedRow.aspect_ratio ?? 'unknown',
      captionText: insertedRow.caption_text ?? null,
      width:
        insertedRow.width !== null && insertedRow.width !== undefined
          ? Number(insertedRow.width)
          : null,
      height:
        insertedRow.height !== null && insertedRow.height !== undefined
          ? Number(insertedRow.height)
          : null,
      createdAt: new Date(insertedRow.created_at).toISOString(),
      updatedAt: new Date(insertedRow.updated_at).toISOString(),
    });

    // Muse activity: only for uploads that arrived with an agent
    // key, written server-side from the confirmed row — never from
    // a client claim. A failed activity write is logged loudly but
    // does not undo the upload itself (audit, not the upload).
    if (agentKeyId) {
      try {
        const activityClient = (
          dbClient && 'from' in dbClient ? dbClient : getSupabaseAdminClient()
        ) as SupabaseClient | null;
        if (activityClient) {
          const { error: activityError } = await activityClient
            .from('agent_activity')
            .insert({
              user_id: session.userId,
              agent_key_id: agentKeyId,
              media_id: insertedRow.id,
              name: body.name,
              media_type: body.mediaType,
              folder_id: body.folderId ?? null,
            });
          if (activityError) {
            logServerError(
              '[media/confirm] Failed to record agent activity',
              activityError,
              { source: 'media-confirm', subdomain }
            );
          }
        }
      } catch (activityErr) {
        logServerError(
          '[media/confirm] Failed to record agent activity',
          activityErr,
          { source: 'media-confirm', subdomain }
        );
      }
    }

    // Analytics: the media row landed. Fire-and-forget — never blocks
    // the response.
    void trackServerEvent('media_uploaded', session.userId, {
      media_type: body.mediaType,
    });

    return NextResponse.json(responsePayload, { status: 201 });
  } catch (err) {
    logServerError('[media/confirm] Failed to confirm media upload', err, {
      source: 'media-confirm',
      subdomain,
    });
    return NextResponse.json(
      { error: 'INTERNAL_ERROR', message: 'Failed to confirm media upload' },
      { status: 500 }
    );
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  return handleConfirmUpload(request, subdomain);
}
