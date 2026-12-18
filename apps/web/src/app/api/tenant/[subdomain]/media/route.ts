import { type NextRequest, NextResponse } from 'next/server';
import {
  MediaListQuerySchema,
  type DatabaseClient,
  type Database,
} from '@fbuploadpro/contracts';
import { resolveTenantSession } from '@/lib/agent-auth';
import { listMediaItems } from '@/lib/server/media';
import { tenantErrorResponse } from '@/lib/server/tenant-session';
import type { SupabaseClient } from '@supabase/supabase-js';

// Re-exported from the data-function module (moved there with the
// list read in spec 286 slice 4 Part 3); kept here so the existing
// `media-list-filter` test import keeps working.
export { sanitizePostgrestSearchPattern } from '@/lib/server/media';

/**
 * Thin transport wrapper (spec 286 slice 4 Part 4): resolves the
 * tenant session (cookie or agent key, as before), validates the
 * list query (the INVALID_QUERY body with zod details stays in the
 * route — the data function cannot reproduce it through the ApiError
 * ladder), and delegates the read to `listMediaItems`. Kept as the
 * exported seam the API tests call directly — the response is
 * identical to before the move: the Supabase failure body was
 * already `{ error: <db message> }`, and the no-client body
 * `{ error: 'Database service unavailable' }`, both of which the
 * ApiError ladder reproduces exactly (see `lib/server/media.ts`).
 */
export async function handleListMedia(
  request: NextRequest,
  subdomain: string,
  dbClient?: DatabaseClient | SupabaseClient<Database>
): Promise<NextResponse> {
  const resolved = await resolveTenantSession(request, subdomain, {
    allowAgentKey: true, dbClient,
  });
  if ('errorResponse' in resolved) return resolved.errorResponse;
  const session = resolved.session;

  const { searchParams } = new URL(request.url);
  const parsedQuery = MediaListQuerySchema.safeParse({
    folderId: searchParams.get('folderId') || undefined,
    mediaType: searchParams.get('mediaType') || undefined,
    excludeMediaType: searchParams.get('excludeMediaType') || undefined,
    aspectRatio: searchParams.get('aspectRatio') || undefined,
    captionStatus: searchParams.get('captionStatus') || undefined,
    search: searchParams.get('search') || undefined,
    sortBy: searchParams.get('sortBy') || undefined,
    sortOrder: searchParams.get('sortOrder') || undefined,
    limit: searchParams.get('limit') || undefined,
    offset: searchParams.get('offset') || undefined,
    cursor: searchParams.get('cursor') || undefined,
    postFormat: searchParams.get('postFormat') || undefined,
  });

  if (!parsedQuery.success) {
    return NextResponse.json(
      { error: 'INVALID_QUERY', details: parsedQuery.error.flatten() },
      { status: 400 }
    );
  }

  try {
    const payload = await listMediaItems({
      session,
      subdomain,
      ...parsedQuery.data,
      dbClient,
    });
    return NextResponse.json(payload);
  } catch (err) {
    return tenantErrorResponse(err);
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  return handleListMedia(request, subdomain);
}
