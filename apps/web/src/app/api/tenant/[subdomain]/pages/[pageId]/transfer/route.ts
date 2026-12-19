import { type NextRequest, NextResponse } from 'next/server';
import {
  TransferPageRequestSchema,
  TransferPageResponseSchema,
  type DatabaseClient,
} from '@fbuploadpro/contracts';
import type { SupabaseClient } from '@supabase/supabase-js';
import { enforceIpRateLimit } from '@/lib/request-body';
import { transferSinglePage } from '@/lib/server/transfer-pages';
import {
  authorizeTransferRoute,
  readTransferBody,
  transferErrorResponse,
} from '@/lib/server/transfer-pages-route';

/**
 * Transfer one page (all section copies) to another connected
 * account in the same workspace (spec 350). The pageId is any one
 * section copy's destination id; every copy of the page moves.
 * Per-page refusals (conflict, not on target, publishing, cap) are
 * a 200 with the reason named — the dialog renders them; only
 * auth/tenant/not-found/Graph failures are HTTP errors.
 */
export async function handleTransferPage(
  request: NextRequest,
  subdomain: string,
  pageId: string,
  dbClient?: DatabaseClient | SupabaseClient
): Promise<NextResponse> {
  const auth = await authorizeTransferRoute(request, subdomain, dbClient);
  if (!auth.ok) return auth.errorResponse;

  const body = await readTransferBody(request, (value) =>
    TransferPageRequestSchema.safeParse(value)
  );
  if (!body.ok) return body.errorResponse;

  try {
    const { target, result } = await transferSinglePage(auth.ctx, {
      destinationId: pageId,
      targetAccountId: body.data.targetAccountId,
      idempotencyKey: body.data.idempotencyKey,
    });
    return NextResponse.json(
      TransferPageResponseSchema.parse({
        success:
          result.reason === 'transferred' ||
          result.reason === 'already_on_target',
        result,
        targetAccountId: target.id,
        targetAccountName: target.displayName,
      })
    );
  } catch (err) {
    return transferErrorResponse(err, 'single transfer', auth.ctx.workspaceId);
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string; pageId: string }> }
): Promise<NextResponse> {
  const { subdomain, pageId } = await context.params;
  const limited = await enforceIpRateLimit(
    request,
    'tenant_page_transfer',
    20,
    { scope: `ws:${subdomain}` }
  );
  if (limited) return limited;
  return handleTransferPage(request, subdomain, pageId);
}
