import { type NextRequest, NextResponse } from 'next/server';
import {
  FolderPathsRequestSchema,
  type DatabaseClient,
} from '@fbuploadpro/contracts';
import { getMediaFolderPaths } from '@/lib/server/media';
import { tenantErrorResponse } from '@/lib/server/tenant-session';
import { resolveTenantSession } from '@/lib/agent-auth';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Folder ancestry chains (spec 351): breadcrumbs and "in <path>"
 * labels resolve here — one chain per asked folder — instead of
 * walking a whole-tree folders payload. Thin wrapper over
 * `getMediaFolderPaths`; exported seam for the API tests.
 */
export async function handleFolderPaths(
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
  } catch {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', message: 'Invalid JSON' },
      { status: 400 }
    );
  }

  const parsed = FolderPathsRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  try {
    const data = await getMediaFolderPaths({
      session,
      subdomain,
      folderIds: parsed.data.folderIds,
      dbClient,
    });
    return NextResponse.json(data);
  } catch (error) {
    return tenantErrorResponse(error);
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  return handleFolderPaths(request, subdomain);
}
