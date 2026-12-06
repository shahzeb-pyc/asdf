import { type NextRequest, NextResponse } from 'next/server';
import {
  ListQueueItemsQuerySchema,
  type DatabaseClient,
  type Database,
} from '@fbuploadpro/contracts';
import { listQueueItems } from '@/lib/server/queue';
import {
  tenantErrorResponse,
  verifySessionCookie,
} from '@/lib/server/tenant-session';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Queue list for the Facebook Page section, on the unified
 * `queue_items` table (Phase 7). The wire shape is unchanged.
 *
 * History: this route family used to also CREATE items (POST here +
 * the bulk route beside it). Create moved to the unified destination
 * enqueue (spec 119 enabling backend PR 756; composer retarget PR 759),
 * and no product caller posted here anymore — the POST handler and
 * the bulk route were deleted with the legacy schema drop rather
 * than repointed, so the atomic slot-claim RPC they depended on
 * could go with its table. Item actions (PATCH/DELETE/publish-now)
 * live in the [itemId] routes and ARE repointed — the page section
 * still drives them.
 *
 * Thin transport wrapper (spec 286 slice 1 Part 2): verifies the
 * session cookie, parses the query, and delegates the read to
 * `listQueueItems`. Kept as the exported seam the API tests call
 * directly — the response is identical to before the move.
 */
export async function handleListQueueItems(
  request: NextRequest,
  subdomain: string,
  dbClient?: DatabaseClient | SupabaseClient<Database>
): Promise<NextResponse> {
  const session = await verifySessionCookie(request.cookies.toString());

  // 3. Query string validation stays here: the INVALID_QUERY body
  // carries the zod `details`, which the data function cannot
  // reproduce through the ApiError ladder — the validated query is
  // passed down instead.
  const url = new URL(request.url);
  const parsedQuery = ListQueueItemsQuerySchema.safeParse({
    pageId: url.searchParams.get('pageId') || undefined,
    status: url.searchParams.get('status') || undefined,
    limit: url.searchParams.get('limit') || undefined,
    offset: url.searchParams.get('offset') || undefined,
  });

  if (!parsedQuery.success) {
    return NextResponse.json(
      { error: 'INVALID_QUERY', details: parsedQuery.error.issues },
      { status: 400 }
    );
  }

  try {
    const data = await listQueueItems({
      session,
      subdomain,
      pageId: parsedQuery.data.pageId,
      status: parsedQuery.data.status,
      limit: parsedQuery.data.limit,
      offset: parsedQuery.data.offset,
      dbClient,
    });
    return NextResponse.json(data);
  } catch (error) {
    return tenantErrorResponse(error);
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  return handleListQueueItems(request, subdomain);
}
