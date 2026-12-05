import { type NextRequest, NextResponse } from 'next/server';
import {
  type DatabaseClient,
  type Database,
} from '@fbuploadpro/contracts';
import {
  listFacebookAccounts,
  type AccountListFilters,
  type MappedAccount,
} from '@/lib/server/accounts';
import {
  tenantErrorResponse,
  verifySessionCookie,
} from '@/lib/server/tenant-session';
import { parsePaginationParams } from '@/lib/server/pagination';
import { enforceIpRateLimit } from '@/lib/request-body';
import { isAccountExpiredForList } from '@/components/accounts/accounts-helpers';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Thin transport wrapper (spec 286 slice 1): verifies the session
 * cookie, parses the query, and delegates the read to
 * `listFacebookAccounts`. Kept as the exported seam the API tests
 * call directly — the response is identical to before the move.
 * (The GET rate limit below is unchanged.)
 */
export async function handleListAccounts(
  request: NextRequest,
  subdomain: string,
  dbClient?: DatabaseClient | SupabaseClient<Database>
): Promise<NextResponse> {
  const session = await verifySessionCookie(request.cookies.toString());
  const url = new URL(request.url);
  const { page, limit } = parsePaginationParams(url.searchParams);
  try {
    const data = await listFacebookAccounts({
      session,
      subdomain,
      page,
      limit,
      status: url.searchParams.get('status') ?? 'all',
      search: url.searchParams.get('search') ?? '',
      dbClient,
    });
    return NextResponse.json(data);
  } catch (error) {
    return tenantErrorResponse(error);
  }
}

/**
 * Audit BG11 — the Supabase path's filter/sort, unified with the
 * SQL path and the shell model via isAccountExpiredForList:
 * 'active' means connected (active wire status AND a live or
 * absent token — the old code admitted active+past-token here);
 * 'expired' means the shared expired predicate (the old code
 * matched only the wire status, dropping active+past-token and
 * disconnected+past-token rows the counts still called expired);
 * 'expiring_soon' means active with a token 1–7 days out (the
 * old code admitted disconnected/error accounts with soon
 * tokens); sort is expired-first by the same predicate (the old
 * sort used the wire status only).
 */
export function filterAndSortAccounts(
  accounts: MappedAccount[],
  filters: AccountListFilters
): MappedAccount[] {
  const query = filters.search.trim().toLowerCase();
  return accounts
    .filter((account) => {
      const matchesSearch =
        query.length === 0 ||
        (account.displayName ?? '').toLowerCase().includes(query);
      let matchesStatus = true;
      if (filters.status === 'active')
        matchesStatus =
          account.status === 'active' &&
          !isAccountExpiredForList(account.status, account.tokenExpiresAt);
      else if (filters.status === 'expired')
        matchesStatus = isAccountExpiredForList(
          account.status,
          account.tokenExpiresAt
        );
      else if (filters.status === 'expiring_soon') {
        if (account.status !== 'active' || !account.tokenExpiresAt) {
          matchesStatus = false;
        } else {
          const days = Math.ceil(
            (new Date(account.tokenExpiresAt).getTime() - Date.now()) /
              (1000 * 60 * 60 * 24)
          );
          matchesStatus = days > 0 && days <= 7;
        }
      } else if (filters.status === 'error') {
        // Audit UX2: same complement as the SQL path — neither
        // expired nor connected (active with a live/absent token).
        const expired = isAccountExpiredForList(
          account.status,
          account.tokenExpiresAt
        );
        const connected = account.status === 'active' && !expired;
        matchesStatus = !expired && !connected;
      }
      return matchesSearch && matchesStatus;
    })
    .sort((a, b) => {
      const aExpired = isAccountExpiredForList(a.status, a.tokenExpiresAt)
        ? 1
        : 0;
      const bExpired = isAccountExpiredForList(b.status, b.tokenExpiresAt)
        ? 1
        : 0;
      if (aExpired !== bExpired) return bExpired - aExpired;
      return (
        new Date(String(b.createdAt)).getTime() -
        new Date(String(a.createdAt)).getTime()
      );
    });
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  // Audit S6: previously unthrottled; 60/min like the other list reads.
  const limited = await enforceIpRateLimit(request, 'tenant_accounts_list', 60);
  if (limited) return limited;
  return handleListAccounts(request, subdomain);
}
