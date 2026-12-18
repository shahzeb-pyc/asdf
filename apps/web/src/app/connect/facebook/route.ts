import { type NextRequest, NextResponse } from 'next/server';
import {
  buildSubdomainOAuthRedirectUri,
  getSessionSecret,
  signOAuthState,
  verifyMagicLinkToken,
  type Database,
  type DatabaseClient,
} from '@fbuploadpro/contracts';
import { getSupabaseAdminClient } from '@/lib/auth/clients';
import { getRequestBrandRoot } from '@/lib/brand';
import {
  REQUIRED_FACEBOOK_SCOPES,
  REQUIRED_FACEBOOK_SCOPES_BYOC,
} from '@/lib/facebook-permissions';
import { logServerError } from '@/lib/server-analytics';
import {
  isConnectLinkCodeShape,
  lookupConnectLinkCode,
} from '@/lib/server/connect-link-codes';
import {
  VINSMOKE_FACEBOOK_CALLBACK_URL,
  getBridgeStatePrefix,
} from '@/lib/server/facebook-oauth-callback';
import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveWorkspaceFacebookCredentials } from '@/lib/server/byoc-resolver';

const NORMAL_LINK_STATE_WINDOW_SECONDS = 600;
const REFERENCE_LINK_STATE_WINDOW_SECONDS = 3600;

/**
 * What admitted this connect, whichever link form carried it:
 * a stored short code (spec 326) or a legacy signed token still in
 * its 15-minute window (transition fallback).
 */
interface AdmittedConnect {
  tenantSubdomain: string;
  userId: string;
  /** Unix seconds; null for a non-expiring reference link. */
  expiresAtSeconds: number | null;
  expectedFbAccountId?: string | undefined;
  expectedDisplayName?: string | undefined;
  externalReference?: string | undefined;
}

function errorRedirect(request: NextRequest, reason: string): NextResponse {
  const errorUrl = new URL('/connect/facebook/error', request.url);
  errorUrl.searchParams.set('reason', reason);
  return NextResponse.redirect(errorUrl);
}

export async function handleConnectFacebook(
  request: NextRequest,
  dbClient?: DatabaseClient | SupabaseClient<Database>
): Promise<NextResponse> {
  const sessionSecret = getSessionSecret();
  const rootDomain = getRequestBrandRoot(request);
  const appUrlFallback =
    process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';

  const token = request.nextUrl.searchParams.get('token');
  if (!token) {
    return errorRedirect(request, 'missing_token');
  }

  // 1. Admit the link. Short codes (spec 326) are looked up by hash;
  // a known code that is revoked or expired lands on the same error
  // page an expired token always did. An unknown value falls back to
  // the legacy signed-token verification so links minted before this
  // change keep working through their 15-minute window. A database
  // failure during lookup fails loud (internal error page, logged) —
  // it is never treated as an unknown code, and never falls back to
  // a guessed workspace.
  const client = dbClient || getSupabaseAdminClient();
  let admitted: AdmittedConnect | null = null;

  if (isConnectLinkCodeShape(token)) {
    let lookup;
    try {
      lookup = await lookupConnectLinkCode(client, token, 'facebook');
    } catch (err) {
      logServerError('[ConnectFacebook] Connect link code lookup failed', err, {
        source: 'connect-facebook',
      });
      return errorRedirect(request, 'internal_oauth_error');
    }
    if (lookup.status === 'found') {
      const row = lookup.row;
      const nowSeconds = Math.floor(Date.now() / 1000);
      const expired =
        row.expires_at !== null &&
        Math.floor(Date.parse(row.expires_at) / 1000) < nowSeconds;
      if (row.revoked_at !== null || expired) {
        return errorRedirect(request, 'expired_or_invalid');
      }
      admitted = {
        tenantSubdomain: row.tenant_subdomain,
        userId: row.user_id,
        expiresAtSeconds: row.expires_at
          ? Math.floor(Date.parse(row.expires_at) / 1000)
          : null,
        expectedFbAccountId: row.expected_fb_account_id ?? undefined,
        expectedDisplayName: row.expected_display_name ?? undefined,
        externalReference: row.external_reference ?? undefined,
      };
    }
  }

  if (!admitted) {
    try {
      const payload = await verifyMagicLinkToken(token, sessionSecret);
      admitted = {
        tenantSubdomain: payload.tenantSubdomain,
        userId: payload.userId,
        expiresAtSeconds: payload.exp,
        expectedFbAccountId: payload.expectedFbAccountId,
        expectedDisplayName: payload.expectedDisplayName,
      };
    } catch (_e) {
      return errorRedirect(request, 'expired_or_invalid');
    }
  }

  // 2. Resolve the Facebook app: the workspace's own BYOC app when
  // configured, otherwise the global Vinsmoke app (spec 313) — the
  // same resolver the direct initiator uses.
  const byocResult = await resolveWorkspaceFacebookCredentials(
    client,
    admitted.tenantSubdomain,
    admitted.userId
  );

  if (!byocResult.ok) {
    return errorRedirect(request, 'app_not_configured');
  }

  const effectiveAppId = byocResult.fbAppId;
  // Spec 313: global flows authorise against Vinsmoke's callback
  // and carry the `fbuploadpro:` state prefix; BYOC flows keep the
  // per-subdomain redirect and the bare state. Scopes follow the app.
  const isGlobal = byocResult.source === 'global';
  const redirectUri = isGlobal
    ? VINSMOKE_FACEBOOK_CALLBACK_URL
    : buildSubdomainOAuthRedirectUri(
        admitted.tenantSubdomain,
        request.url,
        rootDomain,
        appUrlFallback
      );

  // 3. Generate signed OAuth state flagged with isMagic: true.
  // Audit BG12 — window composition rule: a normal link window bounds
  // the flow end-to-end. Its OAuth state never outlives the link that
  // admitted it, so a user who enters at minute 14 does NOT get a fresh
  // 10 minutes (no ~25-minute composition). A reference link itself
  // never expires (spec 326); spec 340 gives the state minted when it
  // is opened 60 minutes so slow Facebook login/checkpoint steps do
  // not strand the user. Direct flows keep their own 10-minute state
  // (see /api/auth/facebook).
  const now = Math.floor(Date.now() / 1000);
  const nonce = crypto.randomUUID().replaceAll('-', '');
  const signedState = await signOAuthState(
    {
      tenantSubdomain: admitted.tenantSubdomain,
      userId: admitted.userId,
      nonce,
      iat: now,
      exp:
        admitted.expiresAtSeconds === null
          ? now + REFERENCE_LINK_STATE_WINDOW_SECONDS
          : Math.min(
              now + NORMAL_LINK_STATE_WINDOW_SECONDS,
              admitted.expiresAtSeconds
            ),
      isMagic: true,
      redirectUri,
      ...(admitted.expectedFbAccountId
        ? { expectedFbAccountId: admitted.expectedFbAccountId }
        : {}),
      ...(admitted.expectedDisplayName
        ? { expectedDisplayName: admitted.expectedDisplayName }
        : {}),
      ...(admitted.externalReference
        ? { externalReference: admitted.externalReference }
        : {}),
    },
    sessionSecret
  );
  const state = isGlobal
    ? `${getBridgeStatePrefix(request)}${signedState}`
    : signedState;

  // 4. Construct Facebook OAuth Dialog URL (Graph API v26.0).
  // The scope string comes from the canonical required list so the
  // dialog and the callback check can never drift apart — global
  // eight for the bridge, BYOC seven for a workspace's own app.
  const scopes = (
    isGlobal ? REQUIRED_FACEBOOK_SCOPES : REQUIRED_FACEBOOK_SCOPES_BYOC
  ).join(',');
  const oauthUrl = new URL('https://www.facebook.com/v26.0/dialog/oauth');
  oauthUrl.searchParams.set('client_id', effectiveAppId);
  oauthUrl.searchParams.set('redirect_uri', redirectUri);
  oauthUrl.searchParams.set('state', state);
  oauthUrl.searchParams.set('scope', scopes);
  oauthUrl.searchParams.set('response_type', 'code');

  return NextResponse.redirect(oauthUrl.toString());
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  return handleConnectFacebook(request);
}
