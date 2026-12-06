import { type NextRequest, NextResponse } from 'next/server';
import { listThreadsAccounts } from '@/lib/server/accounts';
import { parsePaginationParams } from '@/lib/server/pagination';
import {
  tenantErrorResponse,
  verifySessionCookie,
} from '@/lib/server/tenant-session';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Re-exported for the expiry-propagation tests, which import it from
 * this route; the implementation lives in `lib/server/accounts.ts`
 * alongside the list read.
 */
export { syncExpiredStatus } from '@/lib/server/accounts';

/**
 * Thin transport wrapper (spec 286 slice 2): verifies the session
 * cookie, parses the query, and delegates the read to
 * `listThreadsAccounts`. Kept as the exported seam the API tests
 * call directly — the response is identical to before the move.
 *
 * Data source: the unified `social_accounts` table, platform='threads'
 * — the rows the Threads connect flow persists (see
 * lib/connect/persist.ts: upsert on
 * UNIQUE(workspace_id, platform, external_account_id)). Facebook
 * accounts are never read here: every query filters platform='threads'
 * and the workspace id resolved from the session.
 */
export async function handleListThreadsAccounts(
  request: NextRequest,
  subdomain: string,
  supabaseOverride?: SupabaseClient | null
): Promise<NextResponse> {
  const session = await verifySessionCookie(request.cookies.toString());
  const url = new URL(request.url);
  const { page, limit } = parsePaginationParams(url.searchParams);
  try {
    const data = await listThreadsAccounts({
      session,
      subdomain,
      page,
      limit,
      status: url.searchParams.get('status') ?? 'all',
      search: url.searchParams.get('search') ?? '',
      dbClient: supabaseOverride ?? undefined,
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
  return handleListThreadsAccounts(request, subdomain);
}
