/**
 * Shared guard chain for Facebook magic-link generation (spec 326):
 * session auth, live-session validation, tenant isolation, the
 * production app-URL fail-loud check, and the Facebook-app pre-check.
 * The single-link route and the bulk reference-link route run the
 * exact same chain from here so the two can never drift apart.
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
import { getSupabaseAdminClient } from '@/lib/auth/clients';
import { getRequestBrandAppUrl } from '@/lib/brand';
import { resolveWorkspaceFacebookCredentials } from '@/lib/server/byoc-resolver';

export type MagicLinkGenerationAuth =
  | {
      ok: true;
      session: SessionPayload;
      /** Brand app host the generated link is built on (spec 208). */
      appUrl: string;
      /** Workspace the link connects into (from the app pre-check). */
      workspaceId: string;
      client: DatabaseClient | SupabaseClient;
    }
  | { ok: false; errorResponse: NextResponse };

export async function authorizeMagicLinkGeneration(
  request: NextRequest,
  subdomain: string,
  dbClient?: DatabaseClient | SupabaseClient
): Promise<MagicLinkGenerationAuth> {
  const sessionSecret = getSessionSecret();

  // 1. Session auth guard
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
    session = await verifySessionToken(sessionCookie, sessionSecret);
  } catch (_e) {
    return {
      ok: false,
      errorResponse: NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      ),
    };
  }

  // Audit S1: live session validation — a suspended user or a
  // session issued before a password change must not reach the
  // tenant check or any mutation below.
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

  // 2. Tenant isolation check
  const access = canAccessTenant(session, subdomain);
  if (!access.allowed) {
    return {
      ok: false,
      errorResponse: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    };
  }

  // P1-7: the app URL must never fall back to localhost outside
  // development — a link minted against localhost silently breaks
  // connect in production. Fail loud (500, no URL, no code minted)
  // when the variable is unset in production; development keeps the
  // localhost fallback. This check runs after auth and the tenant
  // check (so unauthenticated callers learn nothing about
  // configuration) but before the app pre-check and any code
  // minting: a missing deployment URL is the more fundamental
  // misconfiguration and must surface first.
  const configuredAppUrl = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (!configuredAppUrl && process.env.NODE_ENV === 'production') {
    return {
      ok: false,
      errorResponse: NextResponse.json(
        {
          error: 'APP_URL_NOT_CONFIGURED',
          message:
            'The app URL is not configured; magic links cannot be generated.',
        },
        { status: 500 }
      ),
    };
  }
  // Spec 208: the magic URL is built on the brand's app host, not
  // the deployment-wide NEXT_PUBLIC_APP_URL — on the white label
  // that value is our app host, so a link built from it would run
  // the whole connect on fbuploadpro.com. (The P1-7 fail-loud
  // check above stays: it guards the deployment's app URL for
  // our brand, and the helper falls back to it there.)
  const appUrl = getRequestBrandAppUrl(request);

  // 3. Pre-check that a Facebook app is available for this workspace —
  // its own BYOC app when configured, otherwise the global app
  // (spec 313). The error code stays BYOC_NOT_CONFIGURED (API
  // contract); the message no longer demands BYOC. The resolver also
  // yields the workspace id the code row is stored against.
  const client = dbClient || getSupabaseAdminClient();
  if (!client) {
    return {
      ok: false,
      errorResponse: NextResponse.json(
        {
          error: 'BYOC_NOT_CONFIGURED',
          message:
            'No Facebook app is available for this workspace. Add your App ID and Secret in Settings → Facebook, then try again.',
        },
        { status: 422 }
      ),
    };
  }
  const byoc = await resolveWorkspaceFacebookCredentials(
    client,
    subdomain,
    session.userId,
    undefined,
    session
  );
  if (!byoc.ok) {
    return {
      ok: false,
      errorResponse: NextResponse.json(
        {
          error: 'BYOC_NOT_CONFIGURED',
          message:
            'No Facebook app is available for this workspace. Add your App ID and Secret in Settings → Facebook, then try again.',
        },
        { status: 422 }
      ),
    };
  }

  return { ok: true, session, appUrl, workspaceId: byoc.workspaceId, client };
}
