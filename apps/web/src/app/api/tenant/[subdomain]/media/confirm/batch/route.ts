import { type NextRequest, NextResponse } from 'next/server';
import {
  BatchConfirmUploadRequestSchema,
  BatchConfirmUploadResponseSchema,
  deriveDefaultCaptionFromFilename,
  type BatchConfirmUploadItemResult,
  type ConfirmUploadRequest,
  type DatabaseClient,
} from '@fbuploadpro/contracts';
import { resolveTenantSession } from '@/lib/agent-auth';
import { getSupabaseAdminClient } from '@/lib/auth/clients';
import { logServerError, trackServerEvent } from '@/lib/server-analytics';
import { checkStorageQuota } from '@/lib/billing/storage-quota';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createDefaultMediaStorageVerifier,
  defaultConfirmQuotaState,
  fetchMediaItemsByIds,
  insertMediaItemsIgnoreConflicts,
  mapWithConcurrency,
  mediaRowToResponse,
  MediaDatabaseUnavailableError,
  UPLOAD_VERIFICATION_FAILED_MESSAGE,
  validateConfirmStorageKeys,
  type MediaInsertRow,
  type MediaItemRow,
  type MediaStorageVerifier,
  type UploadQuotaStateProvider,
} from '../../upload-lib';

/**
 * Batch confirm (spec 333): one auth + one quota check for up to
 * MAX_BATCH_UPLOAD_ITEMS files. Each item is verified against
 * storage exactly as single confirm does (ownership first, then a
 * bounded-parallel existence/size probe; stored size, content type
 * and URL come from storage, never the request), then all verified
 * rows land in one bulk insert.
 *
 * Idempotent: a mediaId already in the library returns its existing
 * row (`alreadyExisted: true`), inserts nothing, and is not charged
 * against quota again — re-confirming a whole batch is safe.
 *
 * Partial failure is explicit: results are per item, in request
 * order. Verification failures fail only their item. The quota gate
 * is whole-batch on the summed verified bytes of the NEW items —
 * the single route's semantics applied once — and refuses before
 * anything is inserted, so nothing ever lands over quota.
 */

type ItemOutcome =
  | { kind: 'existing'; row: MediaItemRow }
  | { kind: 'ready'; insertRow: MediaInsertRow; verifiedFileSize: number }
  | { kind: 'failed'; error: string; message: string };

const VERIFY_CONCURRENCY = 10;

export async function handleConfirmBatchUpload(
  request: NextRequest,
  subdomain: string,
  dbClient?: DatabaseClient | SupabaseClient,
  storageVerifier?: MediaStorageVerifier,
  quotaStateProvider?: UploadQuotaStateProvider
): Promise<NextResponse> {
  const resolved = await resolveTenantSession(request, subdomain, {
    allowAgentKey: true, dbClient,
  });
  if ('errorResponse' in resolved) return resolved.errorResponse;
  const session = resolved.session;
  const agentKeyId = resolved.agentKeyId;

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch (_e) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', message: 'Invalid JSON' },
      { status: 400 }
    );
  }

  const parsed = BatchConfirmUploadRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { items } = parsed.data;

  let verifier: MediaStorageVerifier;
  try {
    verifier = storageVerifier ?? createDefaultMediaStorageVerifier();
  } catch (err) {
    logServerError('[media/confirm/batch] Failed to confirm media uploads', err, {
      source: 'media-confirm-batch',
      subdomain,
    });
    return NextResponse.json(
      { error: 'INTERNAL_ERROR', message: 'Failed to confirm media uploads' },
      { status: 500 }
    );
  }

  // Existing rows first: idempotent re-confirms resolve without a
  // storage probe or a quota charge. A row owned by someone else is
  // never revealed — it fails with the same plain verification
  // message given for every other unverifiable item.
  let existingById: Map<string, MediaItemRow>;
  try {
    const existingRows = await fetchMediaItemsByIds(
      dbClient,
      items.map((item) => item.mediaId)
    );
    existingById = new Map(existingRows.map((row) => [row.id, row]));
  } catch (err) {
    if (err instanceof MediaDatabaseUnavailableError) {
      return NextResponse.json({ error: 'Database service unavailable' }, { status: 500 });
    }
    logServerError('[media/confirm/batch] Failed to read existing media rows', err, {
      source: 'media-confirm-batch',
      subdomain,
    });
    return NextResponse.json(
      { error: 'INTERNAL_ERROR', message: 'Failed to confirm media uploads' },
      { status: 500 }
    );
  }

  // Quota read runs alongside verification (spec 332 pattern); the
  // verdict is applied once verified sizes are known.
  const quotaResultPromise = (async () => {
    try {
      const state = await (quotaStateProvider ??
        ((userId: string) => defaultConfirmQuotaState(dbClient, userId)))(
        session.userId
      );
      return { state, error: undefined as unknown };
    } catch (error) {
      return { state: undefined, error };
    }
  })();

  const outcomes = await mapWithConcurrency(
    items,
    VERIFY_CONCURRENCY,
    async (item): Promise<ItemOutcome> => {
      const existing = existingById.get(item.mediaId);
      if (existing) {
        if (existing.user_id !== session.userId) {
          return {
            kind: 'failed',
            error: 'INVALID_REQUEST',
            message: UPLOAD_VERIFICATION_FAILED_MESSAGE,
          };
        }
        return { kind: 'existing', row: existing };
      }

      const validatedKeys = validateConfirmStorageKeys(session.userId, item, verifier);
      if (!validatedKeys) {
        return {
          kind: 'failed',
          error: 'INVALID_REQUEST',
          message: UPLOAD_VERIFICATION_FAILED_MESSAGE,
        };
      }

      let objectMetadata: Awaited<ReturnType<MediaStorageVerifier['verifyObject']>>;
      try {
        objectMetadata = await verifier.verifyObject(item.storageKey);
      } catch (err) {
        logServerError('[media/confirm/batch] Storage verification failed', err, {
          source: 'media-confirm-batch',
          subdomain,
        });
        return {
          kind: 'failed',
          error: 'INTERNAL_ERROR',
          message: 'Failed to confirm this upload. Please try again.',
        };
      }

      if (
        !objectMetadata ||
        !Number.isInteger(objectMetadata.contentLength) ||
        objectMetadata.contentLength <= 0
      ) {
        return {
          kind: 'failed',
          error: 'INVALID_REQUEST',
          message: UPLOAD_VERIFICATION_FAILED_MESSAGE,
        };
      }

      const verifiedFileSize = objectMetadata.contentLength;
      const verifiedMimeType = objectMetadata.contentType?.trim()
        ? objectMetadata.contentType.trim()
        : item.mimeType;

      return {
        kind: 'ready',
        verifiedFileSize,
        insertRow: buildInsertRow(session.userId, item, {
          verifiedFileSize,
          verifiedMimeType,
          verifiedUrl: verifier.getPublicUrl(item.storageKey),
          thumbnailKey: validatedKeys.thumbnailKey,
          thumbnailUrl: validatedKeys.thumbnailUrl,
        }),
      };
    }
  );

  // Quota gate on the summed VERIFIED bytes of new items only —
  // existing rows are already counted in usage. Whole-batch refusal
  // before any insert, identical semantics to single confirm.
  const readyOutcomes = outcomes.filter(
    (outcome): outcome is Extract<ItemOutcome, { kind: 'ready' }> => outcome.kind === 'ready'
  );
  const quotaResult = await quotaResultPromise;
  if (quotaResult.error && readyOutcomes.length > 0) {
    logServerError('[media/confirm/batch] Failed to check storage quota', quotaResult.error, {
      source: 'media-confirm-batch',
      subdomain,
    });
    return NextResponse.json(
      { error: 'INTERNAL_ERROR', message: 'Failed to confirm media uploads' },
      { status: 500 }
    );
  }
  if (quotaResult.state && session.role !== 'admin' && readyOutcomes.length > 0) {
    const incomingBytes = readyOutcomes.reduce(
      (sum, outcome) => sum + outcome.verifiedFileSize,
      0
    );
    const check = checkStorageQuota(quotaResult.state, incomingBytes);
    if (!check.allowed) {
      return NextResponse.json(
        { error: 'STORAGE_QUOTA_EXCEEDED', message: check.message },
        { status: check.noQuota ? 403 : 413 }
      );
    }
  }

  // One bulk insert, conflicts ignored. If the bulk insert fails
  // (e.g. one item's folder no longer exists), fall back to
  // per-item inserts so the good items still land and only the bad
  // one is reported failed.
  const insertedById = new Map<string, MediaItemRow>();
  const insertFailedIds = new Set<string>();
  // Rows recovered after the insert ignored them (concurrent
  // confirm): reported as alreadyExisted, no activity/analytics.
  const recoveredIds = new Set<string>();
  if (readyOutcomes.length > 0) {
    const insertRows = readyOutcomes.map((outcome) => outcome.insertRow);
    try {
      const inserted = await insertMediaItemsIgnoreConflicts(dbClient, insertRows);
      for (const row of inserted) insertedById.set(row.id, row);
    } catch (bulkErr) {
      if (bulkErr instanceof MediaDatabaseUnavailableError) {
        return NextResponse.json({ error: 'Database service unavailable' }, { status: 500 });
      }
      logServerError(
        '[media/confirm/batch] Bulk insert failed; retrying per item',
        bulkErr,
        { source: 'media-confirm-batch', subdomain }
      );
      for (const insertRow of insertRows) {
        try {
          const inserted = await insertMediaItemsIgnoreConflicts(dbClient, [insertRow]);
          for (const row of inserted) insertedById.set(row.id, row);
        } catch (itemErr) {
          logServerError('[media/confirm/batch] Item insert failed', itemErr, {
            source: 'media-confirm-batch',
            subdomain,
          });
          insertFailedIds.add(insertRow.id);
        }
      }
    }

    // Rows the insert ignored (a concurrent confirm landed them
    // first) are recovered so the caller still gets the stored row.
    const missingIds = insertRows
      .map((row) => row.id)
      .filter((id) => !insertedById.has(id) && !insertFailedIds.has(id));
    if (missingIds.length > 0) {
      try {
        const recovered = await fetchMediaItemsByIds(dbClient, missingIds);
        for (const row of recovered) {
          if (row.user_id === session.userId) {
            insertedById.set(row.id, row);
            recoveredIds.add(row.id);
          } else {
            insertFailedIds.add(row.id);
          }
        }
        for (const id of missingIds) {
          if (!insertedById.has(id)) insertFailedIds.add(id);
        }
      } catch (err) {
        logServerError('[media/confirm/batch] Failed to recover inserted rows', err, {
          source: 'media-confirm-batch',
          subdomain,
        });
        for (const id of missingIds) insertFailedIds.add(id);
      }
    }
  }

  const results: BatchConfirmUploadItemResult[] = items.map((item, index) => {
    const outcome = outcomes[index] as ItemOutcome;
    if (outcome.kind === 'failed') {
      return { ok: false, mediaId: item.mediaId, error: outcome.error, message: outcome.message };
    }
    if (outcome.kind === 'existing') {
      return {
        ok: true,
        mediaId: item.mediaId,
        alreadyExisted: true,
        item: mediaRowToResponse(outcome.row),
      };
    }
    const insertedRow = insertedById.get(item.mediaId);
    if (!insertedRow) {
      return {
        ok: false,
        mediaId: item.mediaId,
        error: 'INTERNAL_ERROR',
        message: 'Failed to confirm this upload. Please try again.',
      };
    }
    return {
      ok: true,
      mediaId: item.mediaId,
      alreadyExisted: recoveredIds.has(item.mediaId),
      item: mediaRowToResponse(insertedRow),
    };
  });

  // Agent activity + analytics for rows this request actually
  // inserted — never for idempotent re-confirms.
  const newlyInserted = items.filter(
    (item, index) =>
      (outcomes[index] as ItemOutcome).kind === 'ready' &&
      insertedById.has(item.mediaId) &&
      !recoveredIds.has(item.mediaId)
  );
  if (agentKeyId && newlyInserted.length > 0) {
    try {
      const activityClient = (
        dbClient && 'from' in dbClient ? dbClient : getSupabaseAdminClient()
      ) as SupabaseClient | null;
      if (activityClient) {
        const { error: activityError } = await activityClient
          .from('agent_activity')
          .insert(
            newlyInserted.map((item) => ({
              user_id: session.userId,
              agent_key_id: agentKeyId,
              media_id: item.mediaId,
              name: item.name,
              media_type: item.mediaType,
              folder_id: item.folderId ?? null,
            }))
          );
        if (activityError) {
          logServerError(
            '[media/confirm/batch] Failed to record agent activity',
            activityError,
            { source: 'media-confirm-batch', subdomain }
          );
        }
      }
    } catch (activityErr) {
      logServerError(
        '[media/confirm/batch] Failed to record agent activity',
        activityErr,
        { source: 'media-confirm-batch', subdomain }
      );
    }
  }
  for (const item of newlyInserted) {
    void trackServerEvent('media_uploaded', session.userId, {
      media_type: item.mediaType,
    });
  }

  const payload = BatchConfirmUploadResponseSchema.parse({ results });
  const anyFailed = results.some((result) => !result.ok);
  return NextResponse.json(payload, { status: anyFailed ? 207 : 201 });
}

function buildInsertRow(
  userId: string,
  item: ConfirmUploadRequest,
  verified: {
    verifiedFileSize: number;
    verifiedMimeType: string;
    verifiedUrl: string;
    thumbnailKey: string | null;
    thumbnailUrl: string | null;
  }
): MediaInsertRow {
  return {
    id: item.mediaId,
    user_id: userId,
    folder_id: item.folderId ?? null,
    name: item.name,
    file_size: verified.verifiedFileSize,
    mime_type: verified.verifiedMimeType,
    media_type: item.mediaType,
    storage_key: item.storageKey,
    url: verified.verifiedUrl,
    thumbnail_key: verified.thumbnailKey,
    thumbnail_url: verified.thumbnailUrl,
    duration_seconds: item.durationSeconds ?? null,
    aspect_ratio: item.aspectRatio,
    caption_text:
      item.captionText !== undefined
        ? item.captionText
        : deriveDefaultCaptionFromFilename(item.name),
    width: item.width ?? null,
    height: item.height ?? null,
  };
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  return handleConfirmBatchUpload(request, subdomain);
}
