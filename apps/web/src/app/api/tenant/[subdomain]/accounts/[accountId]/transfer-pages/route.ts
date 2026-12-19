import { type NextRequest, NextResponse } from 'next/server';
import {
  TransferAccountPagesRequestSchema,
  TransferAccountPagesResponseSchema,
  type DatabaseClient,
} from '@fbuploadpro/contracts';
import type { SupabaseClient } from '@supabase/supabase-js';
import { enforceIpRateLimit } from '@/lib/request-body';
import { transferAccountPages } from '@/lib/server/transfer-pages';
import {
  authorizeTransferRoute,
  readTransferBody,
  transferErrorResponse,
} from '@/lib/server/transfer-pages-route';

/**
 * Transfer every page on an account to another connected account in
 * the same workspace (spec 350). Partial success is honest: each
 * page reports its own reason, one page's refusal never rolls back
 * another, and each page moves atomically across its sections.
 */
export async function handleTransferAccountPages(
  request: NextRequest,
  subdomain: string,
  accountId: string,
  dbClient?: DatabaseClient | SupabaseClient
): Promise<NextResponse> {
  const auth = await authorizeTransferRoute(request, subdomain, dbClient);
  if (!auth.ok) return auth.errorResponse;

  const body = await readTransferBody(request, (value) =>
    TransferAccountPagesRequestSchema.safeParse(value)
  );
  if (!body.ok) return body.errorResponse;

  try {
    const { target, results } = await transferAccountPages(auth.ctx, {
      sourceAccountId: accountId,
      targetAccountId: body.data.targetAccountId,
      idempotencyKey: body.data.idempotencyKey,
    });
    const transferredCount = results.filter(
      (result) =>
        result.reason === 'transferred' ||
        result.reason === 'already_on_target'
    ).length;
    return NextResponse.json(
      TransferAccountPagesResponseSchema.parse({
        success: transferredCount === results.length,
        sourceAccountId: accountId,
        targetAccountId: target.id,
        targetAccountName: target.displayName,
        transferredCount,
        totalCount: results.length,
        results,
      })
    );
  } catch (err) {
    return transferErrorResponse(err, 'bulk transfer', auth.ctx.workspaceId);
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string; accountId: string }> }
): Promise<NextResponse> {
  const { subdomain, accountId } = await context.params;
  const limited = await enforceIpRateLimit(
    request,
    'tenant_account_transfer_pages',
    10,
    { scope: `ws:${subdomain}` }
  );
  if (limited) return limited;
  return handleTransferAccountPages(request, subdomain, accountId);
}
