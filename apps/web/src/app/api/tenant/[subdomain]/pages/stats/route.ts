import { type NextRequest, NextResponse } from 'next/server';

import {
  type DatabaseClient,
  type Database,
} from '@fbuploadpro/contracts';
import { ScheduleHubStatsResponseSchema } from '@/lib/api/schemas/pages';
import { getScheduleHubStats } from '@/lib/server/pages';
import {
  tenantErrorResponse,
  verifySessionCookie,
} from '@/lib/server/tenant-session';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Spec 321: Schedule hub stats (the ADU hub's `adu_hub_stats`
 * pattern, over `destinations` instead of `adu_configs`).
 *
 * Thin transport wrapper: verifies the session cookie and delegates
 * the read to `getScheduleHubStats`. Kept as the exported seam the
 * API tests call directly. The four numbers are GLOBAL (spec 296
 * rule) — the caller never sends search/status arguments — so the
 * stats can never drift with the list filters. A missing RPC (the
 * migration not applied yet) answers zeros with
 * `migrationMissing: true`, the ADU migration-missing path; any
 * other failure fails loud through tenantErrorResponse.
 */
export async function handleScheduleHubStats(
  request: NextRequest,
  subdomain: string,
  dbClient?: DatabaseClient | SupabaseClient<Database>
): Promise<NextResponse> {
  const session = await verifySessionCookie(request.cookies.toString());
  try {
    const result = await getScheduleHubStats({
      session,
      subdomain,
      dbClient,
    });
    return NextResponse.json(
      ScheduleHubStatsResponseSchema.parse(result)
    );
  } catch (error) {
    return tenantErrorResponse(error);
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  return handleScheduleHubStats(request, subdomain);
}
