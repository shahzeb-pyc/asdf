/**
 * Shared guard chain for the transfer-pages routes (spec 350):
 * session auth, live-session validation, tenant isolation, workspace
 * resolution — the same chain neighbouring account/page routes run,
 * kept in one place so the single and bulk routes cannot drift.
 */
import { type NextRequest, NextResponse } from 'next/server';
import {
  canAccessTenant,
  getSessionSecret,
  verifySessionToken,
  type DatabaseClient,
  type SessionPayload,
} from '@fbuploadpro/contracts';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  bodyTooLargeResponse,
  readJsonBody,
} from '@/lib/request-body';
import { logServerError } from '@/lib/server-analytics';
import { resolveWorkspaceIdFromSession } from '@/lib/server/workspace-resolver';
import {
  TransferHttpError,
  type TransferContext,
} from '@/lib/server/transfer-pages';

export type TransferRouteAuth =
  | { ok: true; session: SessionPayload; ctx: TransferContext }
  | { ok: false; errorResponse: NextResponse };

export async function authorizeTransferRoute(
  request: NextRequest,
  subdomain: string,
  dbClient?: DatabaseClient | SupabaseClient
): Promise<TransferRouteAuth> {
  const sessionCookie = request.cookies.get('fbup_session')?.value;
  if (!sessionCookie) {
    return {
      ok: false,
      errorResponse: NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      ),
    };
  }
  let session: SessionPayload;
  try {
    session = await verifySessionToken(sessionCookie, getSessionSecret());
  } catch {
    return {
      ok: false,
      errorResponse: NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      ),
    };
  }
  const { validateSessionActive } = await import('@/lib/auth/session');
  if (!(await validateSessionActive(session))) {
    return {
      ok: false,
      errorResponse: NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      ),
    };
  }
  const access = canAccessTenant(session, subdomain);
  if (!access.allowed) {
    return {
      ok: false,
      errorResponse: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    };
  }
  const workspaceId = await resolveWorkspaceIdFromSession(
    session,
    subdomain,
    dbClient
  );
  if (!workspaceId) {
    return {
      ok: false,
      errorResponse: NextResponse.json(
        { error: 'Workspace not found' },
        { status: 404 }
      ),
    };
  }
  return {
    ok: true,
    session,
    ctx: {
      client: dbClient,
      workspaceId,
      actorUserId: session.userId,
      actorRole: session.role,
    },
  };
}

/** Reads + validates the JSON body, or returns the error response. */
export async function readTransferBody<T>(
  request: NextRequest,
  parse: (value: unknown) => { success: true; data: T } | { success: false }
): Promise<{ ok: true; data: T } | { ok: false; errorResponse: NextResponse }> {
  const body = await readJsonBody(request);
  if (!body.ok) {
    return {
      ok: false,
      errorResponse:
        body.reason === 'too-large'
          ? bodyTooLargeResponse()
          : NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }),
    };
  }
  const parsed = parse(body.value);
  if (!parsed.success) {
    return {
      ok: false,
      errorResponse: NextResponse.json(
        {
          error: 'INVALID_TRANSFER_REQUEST',
          message:
            'Pick an account to transfer to, then try again.',
        },
        { status: 400 }
      ),
    };
  }
  return { ok: true, data: parsed.data };
}

/** Maps service failures to responses; unexpected errors fail loud. */
export function transferErrorResponse(
  err: unknown,
  source: string,
  workspaceId?: string
): NextResponse {
  if (err instanceof TransferHttpError) {
    return NextResponse.json(
      { error: err.code, message: err.message },
      { status: err.status }
    );
  }
  logServerError(`[transfer-pages] ${source} failed`, err, {
    source: 'transfer-pages',
    ...(workspaceId ? { workspaceId } : {}),
  });
  return NextResponse.json(
    {
      error: 'TRANSFER_FAILED',
      message: 'The transfer could not be completed. Please try again.',
    },
    { status: 500 }
  );
}
