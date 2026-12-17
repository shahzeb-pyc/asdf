import { type NextRequest, NextResponse } from 'next/server';
import {
  ConfirmUploadRequestSchema,
  deriveDefaultCaptionFromFilename,
  type DatabaseClient,
} from '@fbuploadpro/contracts';
import { resolveTenantSession } from '@/lib/agent-auth';
import { getSupabaseAdminClient } from '@/lib/auth/clients';
import { logServerError, trackServerEvent } from '@/lib/server-analytics';
import { checkStorageQuota, type StorageQuotaState } from '@/lib/billing/storage-quota';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createDefaultMediaStorageVerifier,
  defaultConfirmQuotaState,
  fetchMediaItemsByIds,
  insertMediaItemsIgnoreConflicts,
  mediaRowToResponse,
  MediaDatabaseUnavailableError,
  UPLOAD_VERIFICATION_FAILED_MESSAGE,
  isOwnedMediaStorageKey,
  validateConfirmStorageKeys,
  type MediaInsertRow,
  type MediaItemRow,
  type MediaStorageVerifier,
  type UploadQuotaStateProvider,
} from '../upload-lib';

export {
  createDefaultMediaStorageVerifier,
  type MediaStorageVerifier,
  type StorageObjectMetadata,
} from '../upload-lib';

function uploadVerificationFailed(): NextResponse {
  // One plain-language message for every verification failure: it does
  // not reveal whether the problem was ownership, the file, or its size.
  return NextResponse.json(
    {
      error: 'INVALID_REQUEST',
      message: UPLOAD_VERIFICATION_FAILED_MESSAGE,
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
export type ConfirmQuotaStateProvider = UploadQuotaStateProvider;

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
  if (!isOwnedMediaStorageKey(session.userId, body.mediaId, body.storageKey)) {
    return uploadVerificationFailed();
  }

  let verifier: MediaStorageVerifier;
  let objectMetadata: Awaited<ReturnType<MediaStorageVerifier['verifyObject']>>;
  // Assigned inside the try below before verifyObject runs; every
  // path that reaches the quota verdict has passed that assignment
  // (the catch and the thumbnail-key refusal both return first).
  let quotaResultPromise!: Promise<
    | { state: StorageQuotaState | null; error?: undefined }
    | { state?: undefined; error: unknown }
  >;
  let verifiedUrl: string;
  let verifiedThumbnailKey: string | null;
  let verifiedThumbnailUrl: string | null;
  try {
    verifier = storageVerifier ?? createDefaultMediaStorageVerifier();

    const validatedKeys = validateConfirmStorageKeys(session.userId, body, verifier);
    if (!validatedKeys) {
      return uploadVerificationFailed();
    }
    verifiedThumbnailKey = validatedKeys.thumbnailKey;
    verifiedThumbnailUrl = validatedKeys.thumbnailUrl;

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
    const insertRow: MediaInsertRow = {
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
    };

    // Idempotent insert (spec 333, shared with batch confirm): a
    // re-confirm of an already-landed mediaId returns the existing
    // row instead of a 500. A row owned by someone else is never
    // revealed — that answers the generic failure.
    const insertedRows = await insertMediaItemsIgnoreConflicts(dbClient, [insertRow]);
    let insertedRow: MediaItemRow | undefined = insertedRows[0];
    const isNewRow = insertedRow !== undefined;
    if (!insertedRow) {
      const existingRows = await fetchMediaItemsByIds(dbClient, [body.mediaId]);
      insertedRow = existingRows[0];
      if (!insertedRow || insertedRow.user_id !== session.userId) {
        return NextResponse.json(
          { error: 'INTERNAL_ERROR', message: 'Failed to confirm media upload' },
          { status: 500 }
        );
      }
    }

    const responsePayload = mediaRowToResponse(insertedRow);

    // Muse activity: only for uploads that arrived with an agent
    // key, written server-side from the confirmed row — never from
    // a client claim. A failed activity write is logged loudly but
    // does not undo the upload itself (audit, not the upload). A
    // re-confirm writes no second activity row.
    if (agentKeyId && isNewRow) {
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
    if (isNewRow) {
      void trackServerEvent('media_uploaded', session.userId, {
        media_type: body.mediaType,
      });
    }

    return NextResponse.json(responsePayload, { status: 201 });
  } catch (err) {
    if (err instanceof MediaDatabaseUnavailableError) {
      return NextResponse.json({ error: 'Database service unavailable' }, { status: 500 });
    }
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
