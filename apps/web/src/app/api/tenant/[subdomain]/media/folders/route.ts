import { type NextRequest, NextResponse } from 'next/server';
import {
  CreateFolderRequestSchema,
  FolderChildrenQuerySchema,
  FolderResponseSchema,
  type DatabaseClient,
} from '@fbuploadpro/contracts';
import { listMediaFolderChildren } from '@/lib/server/media';
import { tenantErrorResponse } from '@/lib/server/tenant-session';
import { isLegacyClient, getRouteSupabase } from '@/lib/route-auth';
import { resolveTenantSession } from '@/lib/agent-auth';
import { logServerError } from '@/lib/server-analytics';
import {
  MEDIA_STORAGE_READ_ONLY_CODE,
  MEDIA_STORAGE_READ_ONLY_MESSAGE,
  isMediaStorageReadOnly,
} from '@/lib/billing/storage-quota';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Thin transport wrapper (spec 286 slice 4 Part 2): resolves the
 * tenant session (cookie or agent key, as before) and delegates the
 * read to `listMediaFolderChildren`. Spec 351: children-only —
 * `?parentId=<uuid>` lists that folder's children, no parentId
 * lists the root level. The whole-tree response is deleted.
 * Kept as the exported seam the API tests call directly.
 */
export async function handleListFolders(
  request: NextRequest,
  subdomain: string,
  dbClient?: DatabaseClient | SupabaseClient
): Promise<NextResponse> {
  const resolved = await resolveTenantSession(request, subdomain, {
    allowAgentKey: true, dbClient,
  });
  if ('errorResponse' in resolved) return resolved.errorResponse;
  const session = resolved.session;

  const parsedQuery = FolderChildrenQuerySchema.safeParse({
    parentId: request.nextUrl.searchParams.get('parentId') ?? undefined,
  });
  if (!parsedQuery.success) {
    return NextResponse.json(
      { error: 'INVALID_QUERY', details: parsedQuery.error.flatten() },
      { status: 400 }
    );
  }

  try {
    const data = await listMediaFolderChildren({
      session,
      subdomain,
      parentId: parsedQuery.data.parentId ?? null,
      dbClient,
    });
    return NextResponse.json(data);
  } catch (error) {
    return tenantErrorResponse(error);
  }
}

export async function handleCreateFolder(
  request: NextRequest,
  subdomain: string,
  dbClient?: DatabaseClient | SupabaseClient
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

  const parsed = CreateFolderRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  // Read-only library (storage over the plan limit): no new folders.
  // Delete stays allowed as the way back under the limit.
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
    // error mapping (e.g. a duplicate-name 23505 must still surface
    // as FOLDER_NAME_ALREADY_EXISTS, not a generic 500): the handler's
    // own DB calls surface any real outage, and these organization
    // writes consume no storage — the storage-consuming upload paths
    // keep their own fail-closed gates.
    logServerError('[media] storage read-only check failed', err, { source: 'media' });
  }

  const parentId = parsed.data.parentId ?? null;

  if (isLegacyClient(dbClient)) {
    try {
      if (parentId !== null) {
        const parentRows = (await dbClient.query(
          `SELECT id FROM media_folders WHERE id = $1 AND user_id = $2`,
          [parentId, session.userId]
        )) as Record<string, unknown>[];

        if (!parentRows || parentRows.length === 0) {
          return NextResponse.json(
            {
              error: 'PARENT_FOLDER_NOT_FOUND',
              message: 'Parent folder not found',
            },
            { status: 404 }
          );
        }
      }

      const rows = (await dbClient.query(
        `INSERT INTO media_folders (user_id, parent_id, name, created_at, updated_at)
         VALUES ($1, $2, $3, now(), now())
         RETURNING id, user_id, parent_id, name, created_at, updated_at`,
        [session.userId, parentId, parsed.data.name]
      )) as Record<string, unknown>[];

      const row = rows[0];
      const responsePayload = FolderResponseSchema.parse({
        id: row.id,
        userId: row.user_id,
        parentId: row.parent_id ?? parentId,
        name: row.name,
        itemCount: 0,
        subfolderCount: 0,
        createdAt: new Date(row.created_at as string).toISOString(),
        updatedAt: new Date(row.updated_at as string).toISOString(),
      });

      return NextResponse.json(responsePayload, { status: 201 });
    } catch (err: unknown) {
      if (
        err !== null &&
        typeof err === 'object' &&
        'code' in err &&
        err.code === '23505'
      ) {
        return NextResponse.json(
          {
            error: 'FOLDER_NAME_ALREADY_EXISTS',
            message: 'A folder with this name already exists in this location',
          },
          { status: 409 }
        );
      }
      logServerError('[media/folders] Failed to create folder', err, {
        source: 'media-folders',
        subdomain,
      });
      return NextResponse.json(
        { error: 'INTERNAL_ERROR', message: 'Failed to create folder' },
        { status: 500 }
      );
    }
  }

  const supabase = getRouteSupabase(dbClient);
  if (!supabase) {
    return NextResponse.json({ error: 'Database service unavailable' }, { status: 500 });
  }

  try {
    if (parentId !== null) {
      const { data: parentFolder } = await supabase
        .from('media_folders')
        .select('id')
        .eq('id', parentId)
        .eq('user_id', session.userId)
        .maybeSingle();

      if (!parentFolder) {
        return NextResponse.json(
          {
            error: 'PARENT_FOLDER_NOT_FOUND',
            message: 'Parent folder not found',
          },
          { status: 404 }
        );
      }
    }

    const { data: insertedFolder, error: insertErr } = await supabase
      .from('media_folders')
      .insert({
        user_id: session.userId,
        parent_id: parentId,
        name: parsed.data.name,
      })
      .select('id, user_id, parent_id, name, created_at, updated_at')
      .single();

    if (insertErr) {
      if (insertErr.code === '23505') {
        return NextResponse.json(
          {
            error: 'FOLDER_NAME_ALREADY_EXISTS',
            message: 'A folder with this name already exists in this location',
          },
          { status: 409 }
        );
      }
      logServerError('[media/folders] Folder insert failed', insertErr, {
        source: 'media-folders',
        subdomain,
      });
      return NextResponse.json(
        { error: 'INTERNAL_ERROR', message: 'Failed to create folder' },
        { status: 500 }
      );
    }

    const responsePayload = FolderResponseSchema.parse({
      id: insertedFolder.id,
      userId: insertedFolder.user_id,
      parentId: insertedFolder.parent_id ?? parentId,
      name: insertedFolder.name,
      itemCount: 0,
      subfolderCount: 0,
      createdAt: new Date(insertedFolder.created_at).toISOString(),
      updatedAt: new Date(insertedFolder.updated_at).toISOString(),
    });

    return NextResponse.json(responsePayload, { status: 201 });
  } catch (err) {
    logServerError('Failed to create folder in Supabase:', err, {
      source: 'media-folders',
      subdomain,
    });
    return NextResponse.json(
      { error: 'INTERNAL_ERROR', message: 'Failed to create folder' },
      { status: 500 }
    );
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  return handleListFolders(request, subdomain);
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  return handleCreateFolder(request, subdomain);
}
