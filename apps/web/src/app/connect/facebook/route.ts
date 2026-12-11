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
import {
  VINSMOKE_FACEBOOK_CALLBACK_URL,
  getBridgeStatePrefix,
} from '@/lib/server/facebook-oauth-callback';
import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveWorkspaceFacebookCredentials } from '@/lib/server/byoc-resolver';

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
    const errorUrl = new URL('/connect/facebook/error', request.url);
    errorUrl.searchParams.set('reason', 'missing_token');
    return NextResponse.redirect(errorUrl);
  }

  // 1. Verify 15-minute magic token
  let payload;
  try {
    payload = await verifyMagicLinkToken(token, sessionSecret);
  } catch (_e) {
    const errorUrl = new URL('/connect/facebook/error', request.url);
    errorUrl.searchParams.set('reason', 'expired_or_invalid');
    return NextResponse.redirect(errorUrl);
  }

  // 2. Resolve the Facebook app: the workspace's own BYOC app when
  // configured, otherwise the global Vinsmoke app (spec 313) — the
  // same resolver the direct initiator uses.
  const client = dbClient || getSupabaseAdminClient();
  const byocResult = await resolveWorkspaceFacebookCredentials(
    client,
    payload.tenantSubdomain,
    payload.userId
  );

  if (!byocResult.ok) {
    const errorUrl = new URL('/connect/facebook/error', request.url);
    errorUrl.searchParams.set('reason', 'app_not_configured');
    return NextResponse.redirect(errorUrl);
  }

  const effectiveAppId = byocResult.fbAppId;
  // Spec 313: global flows authorise against Vinsmoke's callback
  // and carry the `fbuploadpro:` state prefix; BYOC flows keep the
  // per-subdomain redirect and the bare state. Scopes follow the app.
  const isGlobal = byocResult.source === 'global';
  const redirectUri = isGlobal
    ? VINSMOKE_FACEBOOK_CALLBACK_URL
    : buildSubdomainOAuthRedirectUri(
        payload.tenantSubdomain,
        request.url,
        rootDomain,
        appUrlFallback
      );

  // 3. Generate signed OAuth state flagged with isMagic: true.
  // Audit BG12 — window composition rule: the magic window
  // bounds the flow end-to-end. The OAuth state for a magic
  // flow never outlives the magic token that admitted it, so a
  // user who enters at minute 14 does NOT get a fresh 10
  // minutes (no ~25-minute composition). Direct flows keep
  // their own 10-minute state (see /api/auth/facebook).
  const now = Math.floor(Date.now() / 1000);
  const nonce = crypto.randomUUID().replaceAll('-', '');
  const signedState = await signOAuthState(
    {
      tenantSubdomain: payload.tenantSubdomain,
      userId: payload.userId,
      nonce,
      iat: now,
      exp: Math.min(now + 600, payload.exp),
      isMagic: true,
      redirectUri,
      ...(payload.expectedFbAccountId
        ? { expectedFbAccountId: payload.expectedFbAccountId }
        : {}),
      ...(payload.expectedDisplayName
        ? { expectedDisplayName: payload.expectedDisplayName }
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
