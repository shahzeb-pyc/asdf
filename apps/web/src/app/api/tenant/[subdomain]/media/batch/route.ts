import { type NextRequest, NextResponse } from 'next/server';
import {
  BatchMediaRequestSchema,
  BatchMediaResponseSchema,
  type IStorageService,
  type DatabaseClient,
  type StorageDeleteFailure,
} from '@fbuploadpro/contracts';
import { isLegacyClient, getRouteSupabase } from '@/lib/route-auth';
import { resolveTenantSession } from '@/lib/agent-auth';
import { logServerError } from '@/lib/server-analytics';
import {
  MEDIA_STORAGE_READ_ONLY_CODE,
  MEDIA_STORAGE_READ_ONLY_MESSAGE,
  isMediaStorageReadOnly,
} from '@/lib/billing/storage-quota';
import { getStorageService, deleteStorageKeysBounded } from '../../../../../../lib/storage';
import type { SupabaseClient } from '@supabase/supabase-js';

type MediaRowForDelete = {
  id: string;
  storage_key: string | null;
  thumbnail_key: string | null;
};

function toMediaRows(rows: Record<string, unknown>[]): MediaRowForDelete[] {
  return rows.map((row) => ({
    id: String(row.id),
    storage_key: typeof row.storage_key === 'string' ? row.storage_key : null,
    thumbnail_key: typeof row.thumbnail_key === 'string' ? row.thumbnail_key : null,
  }));
}

/**
 * Items whose EVERY storage key deleted: only these rows may be
 * removed (fail-safe delete, spec 281 §7.4). An item whose
 * thumbnail delete failed keeps its row even though its media
 * object deleted.
 */
function deletableItemIds(items: MediaRowForDelete[], succeededKeys: string[]): string[] {
  const ok = new Set(succeededKeys);
  return items
    .filter((item) => {
      const keys = [item.storage_key, item.thumbnail_key].filter(
        (k): k is string => Boolean(k)
      );
      return keys.every((key) => ok.has(key));
    })
    .map((item) => item.id);
}

/** 500 body for a partial/failed storage delete (contracts first). */
function storageDeleteFailure(failedKeys: string[], affectedCount: number): NextResponse {
  const body: StorageDeleteFailure = {
    error: 'STORAGE_DELETE_FAILED',
    message: `Could not delete ${failedKeys.length} storage object${failedKeys.length === 1 ? '' : 's'}; the affected media rows were kept. Please try again.`,
    failedKeys,
    affectedCount,
  };
  return NextResponse.json(body, { status: 500 });
}

export async function handleBatchMedia(
  request: NextRequest,
  subdomain: string,
  dbClient?: DatabaseClient | SupabaseClient,
  storageService?: IStorageService
): Promise<NextResponse> {
  const resolved = await resolveTenantSession(request, subdomain, {
    allowAgentKey: true, dbClient,
  });
  if ('errorResponse' in resolved) return resolved.errorResponse;
  const session = resolved.session;

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch (_e) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', message: 'Invalid JSON' },
      { status: 400 }
    );
  }

  const parsed = BatchMediaRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const payload = parsed.data;

  // Read-only library (storage over the plan limit): move and caption
  // writes are blocked. Delete is the way back under the limit and is
  // deliberately exempt — it runs through the same branches below.
  if (payload.action !== 'delete') {
    try {
      const quotaClient = isLegacyClient(dbClient) ? dbClient : getRouteSupabase(dbClient);
      if (await isMediaStorageReadOnly(quotaClient, session.userId, session.role === 'admin')) {
        return NextResponse.json(
          { error: MEDIA_STORAGE_READ_ONLY_CODE, message: MEDIA_STORAGE_READ_ONLY_MESSAGE },
          { status: 409 }
        );
      }
    } catch (err) {
      // Gate failure is logged loudly but never masks the handler's own
      // error mapping: the handler's own DB calls surface any real
      // outage, and these organization writes consume no storage — the
      // storage-consuming upload paths keep their own fail-closed gates.
      logServerError('[media] storage read-only check failed', err, { source: 'media' });
    }
  }

  if (isLegacyClient(dbClient)) {
    if (payload.action === 'move') {
      if (payload.folderId !== null) {
        const folderRows = (await dbClient.query(
          `SELECT id FROM media_folders WHERE id = $1 AND user_id = $2`,
          [payload.folderId, session.userId]
        )) as Record<string, unknown>[];

        if (!folderRows || folderRows.length === 0) {
          return NextResponse.json(
            { error: 'FOLDER_NOT_FOUND', message: 'Target folder not found' },
            { status: 404 }
          );
        }
      }

      const updatedRows = ((await dbClient.query(
        `UPDATE media_items
         SET folder_id = $1, updated_at = now()
         WHERE user_id = $2 AND id = ANY($3::uuid[])
         RETURNING id`,
        [payload.folderId, session.userId, payload.mediaIds]
      )) as Record<string, unknown>[]) ?? [];

      const response = BatchMediaResponseSchema.parse({
        success: true,
        action: 'move',
        affectedCount: updatedRows.length,
      });

      return NextResponse.json(response);
    }

    if (payload.action === 'caption') {
      const updatedRows = ((await dbClient.query(
        `UPDATE media_items
         SET caption_text = $1, updated_at = now()
         WHERE user_id = $2 AND id = ANY($3::uuid[])
         RETURNING id`,
        [payload.captionText, session.userId, payload.mediaIds]
      )) as Record<string, unknown>[]) ?? [];

      const response = BatchMediaResponseSchema.parse({
        success: true,
        action: 'caption',
        affectedCount: updatedRows.length,
      });

      return NextResponse.json(response);
    }

    // payload.action === 'delete'
    const storage = storageService ?? getStorageService();
    const mediaRows = ((await dbClient.query(
      `SELECT id, storage_key, thumbnail_key
       FROM media_items
       WHERE user_id = $1 AND id = ANY($2::uuid[])`,
      [session.userId, payload.mediaIds]
    )) as Record<string, unknown>[]) ?? [];

    // Fail-safe delete (spec 281 §7.4): storage keys are deleted
    // FIRST with bounded concurrency; only the items whose keys
    // ALL deleted lose their rows. Any failure keeps the affected
    // rows and answers 500 with the failed keys, so a retry (the
    // transport treats 404 as success) resumes exactly where the
    // failure left off. The old code swallowed storage errors and
    // deleted every row anyway — that is the Dec 3–5 bug.
    const items = toMediaRows(mediaRows);
    const keysToDelete = items
      .flatMap((item) => [item.storage_key, item.thumbnail_key])
      .filter((k): k is string => Boolean(k));

    const { succeeded, failed } = await deleteStorageKeysBounded(storage, keysToDelete);
    const deletableIds = deletableItemIds(items, succeeded);
    if (failed.length > 0) {
      if (deletableIds.length > 0) {
        await dbClient.query(
          `DELETE FROM media_items WHERE user_id = $1 AND id = ANY($2::uuid[])`,
          [session.userId, deletableIds]
        );
      }
      return storageDeleteFailure(failed, deletableIds.length);
    }

    await dbClient.query(
      `DELETE FROM media_items WHERE user_id = $1 AND id = ANY($2::uuid[])`,
      [session.userId, items.map((item) => item.id)]
    );

    const response = BatchMediaResponseSchema.parse({
      success: true,
      action: 'delete',
      affectedCount: mediaRows.length,
    });

    return NextResponse.json(response);
  }

  const supabase = getRouteSupabase(dbClient);
  if (!supabase) {
    return NextResponse.json({ error: 'Database service unavailable' }, { status: 500 });
  }

  if (payload.action === 'move') {
    if (payload.folderId !== null) {
      const { data: folder } = await supabase
        .from('media_folders')
        .select('id')
        .eq('id', payload.folderId)
        .eq('user_id', session.userId)
        .maybeSingle();

      if (!folder) {
        return NextResponse.json(
          { error: 'FOLDER_NOT_FOUND', message: 'Target folder not found' },
          { status: 404 }
        );
      }
    }

    const { data: updatedRows, error: updateErr } = await supabase
      .from('media_items')
      .update({
        folder_id: payload.folderId,
        updated_at: new Date().toISOString(),
      })
      .eq('user_id', session.userId)
      .in('id', payload.mediaIds)
      .select('id');

    if (updateErr) {
      return NextResponse.json(
        { error: 'INTERNAL_ERROR', message: 'Failed to batch move media' },
        { status: 500 }
      );
    }

    const response = BatchMediaResponseSchema.parse({
      success: true,
      action: 'move',
      affectedCount: updatedRows?.length ?? 0,
    });

    return NextResponse.json(response);
  }

  if (payload.action === 'caption') {
    const { data: updatedRows, error: updateErr } = await supabase
      .from('media_items')
      .update({
        caption_text: payload.captionText,
        updated_at: new Date().toISOString(),
      })
      .eq('user_id', session.userId)
      .in('id', payload.mediaIds)
      .select('id');

    if (updateErr) {
      return NextResponse.json(
        { error: 'INTERNAL_ERROR', message: 'Failed to batch caption media' },
        { status: 500 }
      );
    }

    const response = BatchMediaResponseSchema.parse({
      success: true,
      action: 'caption',
      affectedCount: updatedRows?.length ?? 0,
    });

    return NextResponse.json(response);
  }

  // payload.action === 'delete'
  const storage = storageService ?? getStorageService();
  const { data: mediaRows, error: fetchErr } = await supabase
    .from('media_items')
    .select('id, storage_key, thumbnail_key')
    .eq('user_id', session.userId)
    .in('id', payload.mediaIds);

  if (fetchErr) {
    return NextResponse.json(
      { error: 'INTERNAL_ERROR', message: 'Failed to fetch media for deletion' },
      { status: 500 }
    );
  }

  const items = toMediaRows(
    (mediaRows ?? []) as unknown as Record<string, unknown>[]
  );
  const keysToDelete = items
    .flatMap((item) => [item.storage_key, item.thumbnail_key])
    .filter((k): k is string => Boolean(k));

  // Fail-safe delete (spec 281 §7.4): see the legacy path above —
  // storage first, rows only for fully-deleted items, 500 +
  // failedKeys on any failure.
  const { succeeded, failed } = await deleteStorageKeysBounded(storage, keysToDelete);
  const deletableIds = deletableItemIds(items, succeeded);
  if (failed.length > 0) {
    if (deletableIds.length > 0) {
      const { error: partialDeleteErr } = await supabase
        .from('media_items')
        .delete()
        .eq('user_id', session.userId)
        .in('id', deletableIds);
      if (partialDeleteErr) {
        return NextResponse.json(
          { error: 'INTERNAL_ERROR', message: 'Failed to delete media items' },
          { status: 500 }
        );
      }
    }
    return storageDeleteFailure(failed, deletableIds.length);
  }

  const { error: deleteErr } = await supabase
    .from('media_items')
    .delete()
    .eq('user_id', session.userId)
    .in('id', items.map((item) => item.id));

  if (deleteErr) {
    return NextResponse.json(
      { error: 'INTERNAL_ERROR', message: 'Failed to delete media items' },
      { status: 500 }
    );
  }

  const response = BatchMediaResponseSchema.parse({
    success: true,
    action: 'delete',
    affectedCount: items.length,
  });

  return NextResponse.json(response);
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  return handleBatchMedia(request, subdomain);
}
