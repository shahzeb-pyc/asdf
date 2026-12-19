import { type NextRequest, NextResponse } from 'next/server';
import type { DatabaseClient } from '@fbuploadpro/contracts';
import { getMediaFolderImpact } from '@/lib/server/media';
import { tenantErrorResponse } from '@/lib/server/tenant-session';
import { resolveTenantSession } from '@/lib/agent-auth';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Subtree impact for the delete-folder confirmation (spec 351):
 * exact recursive subfolder + media counts, fetched when the
 * dialog opens. Thin wrapper over `getMediaFolderImpact`;
 * exported seam for the API tests.
 */
export async function handleFolderImpact(
  request: NextRequest,
  subdomain: string,
  folderId: string,
  dbClient?: DatabaseClient | SupabaseClient
): Promise<NextResponse> {
  const resolved = await resolveTenantSession(request, subdomain, {
    allowAgentKey: true, dbClient,
  });
  if ('errorResponse' in resolved) return resolved.errorResponse;
  const session = resolved.session;

  try {
    const data = await getMediaFolderImpact({
      session,
      subdomain,
      folderId,
      dbClient,
    });
    return NextResponse.json(data);
  } catch (error) {
    return tenantErrorResponse(error);
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string; folderId: string }> }
): Promise<NextResponse> {
  const { subdomain, folderId } = await context.params;
  return handleFolderImpact(request, subdomain, folderId);
}
