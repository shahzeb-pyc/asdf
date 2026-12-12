import { type NextRequest, NextResponse } from 'next/server';
import {
  type DatabaseClient,
  type Database,
} from '@fbuploadpro/contracts';
import { listFacebookPages } from '@/lib/server/pages';
import {
  tenantErrorResponse,
  verifySessionCookie,
} from '@/lib/server/tenant-session';
import { parsePaginationParams } from '@/lib/server/pagination';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Thin transport wrapper (spec 286 slice 1): verifies the session
 * cookie, parses the query, and delegates the read to
 * `listFacebookPages`. Kept as the exported seam the API tests call
 * directly — the response is identical to before the move.
 */
export async function handleListPages(
  request: NextRequest,
  subdomain: string,
  dbClient?: DatabaseClient | SupabaseClient<Database>
): Promise<NextResponse> {
  const session = await verifySessionCookie(request.cookies.toString());
  const url = new URL(request.url);
  const { page, limit } = parsePaginationParams(url.searchParams);
  try {
    const data = await listFacebookPages({
      session,
      subdomain,
      page,
      limit,
      search: url.searchParams.get('search') ?? '',
      status: url.searchParams.get('status') ?? 'all',
      account: url.searchParams.get('account') ?? 'all',
      statusDetail: url.searchParams.get('statusDetail') ?? undefined,
      // Spec 321: hub sort slug; unknown values fail closed to the
      // default inside listFacebookPages.
      sort: url.searchParams.get('sort') ?? undefined,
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
  return handleListPages(request, subdomain);
}
