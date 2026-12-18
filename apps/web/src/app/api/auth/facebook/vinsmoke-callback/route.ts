import { type NextRequest, NextResponse } from 'next/server';
import {
  buildTenantUrl,
  peekOAuthStatePayload,
  verifyOAuthState,
  verifySessionToken,
  type DatabaseClient,
  type Database,
  type OAuthStatePayload,
} from '@fbuploadpro/contracts';
import type { SupabaseClient } from '@supabase/supabase-js';
import { enforceIpRateLimit } from '@/lib/request-body';
import { logServerError } from '@/lib/server-analytics';
import { resolveGlobalFacebookAppCredentials } from '@/lib/server/byoc-resolver';
import { resolveTenantWorkspaceId } from '@/lib/server/workspace-resolver';
import { REQUIRED_FACEBOOK_SCOPES } from '@/lib/facebook-permissions';
import {
  VINSMOKE_FACEBOOK_CALLBACK_URL,
  completeFacebookOAuthConnect,
  getCallbackEnvConfig,
  resolveOAuthErrorTarget,
  stripBridgeStatePrefix,
  buildMagicConnectUrl,
} from '@/lib/server/facebook-oauth-callback';

/**
 * Central callback for the global-app bridge (spec 313).
 *
 * Flow: the user authorises on Facebook against the Vinsmoke Media
 * app (redirect_uri = Vinsmoke's callback). Facebook redirects to
 * Vinsmoke with `code` + `state`; Vinsmoke forwards both, unchanged
 * and with no page shown, to this route. This route strips the
 * bridge state prefix (`fbuploadpro:` or `sajidaliai:` — the
 * forwarder routes by marker to the matching app host), verifies
 * the signature, exchanges the code with the global app secret
 * from env, and runs the shared post-token completion (profile,
 * scope gate on the global eight, encrypt + upsert, page-token
 * refresh, post-connect redirect).
 *
 * This route accepts ONLY bridge states. A state without the prefix
 * is rejected — it belongs at the per-subdomain callback. The
 * redirect URI used for the exchange is the Vinsmoke callback URI
 * taken from the signed state and required to equal the constant;
 * it is never rebuilt from a subdomain here. The front half
 * (error routing, state verification, session check) mirrors the
 * per-subdomain callback exactly, so the two routes fail the same
 * way for the same failure.
 */
export async function handleVinsmokeCallback(
  request: NextRequest,
  dbClient?: DatabaseClient | SupabaseClient<Database> | null
): Promise<NextResponse> {
  const env = getCallbackEnvConfig(request);
  const { sessionSecret, appUrl, rootDomain } = env;

  const searchParams = request.nextUrl.searchParams;
  const code = searchParams.get('code');
  const state = searchParams.get('state');
  const error = searchParams.get('error');
  const errorDescription = searchParams.get('error_description');

  // Handle upstream OAuth cancellation or error
  if (error) {
    const target = await resolveOAuthErrorTarget(
      request.url,
      state,
      sessionSecret,
      rootDomain,
      appUrl,
      error,
      errorDescription
    );
    return NextResponse.redirect(target);
  }

  if (!code || !state) {
    const target = new URL('/accounts', request.url);
    target.searchParams.set('error', 'missing_code_or_state');
    return NextResponse.redirect(target);
  }

  // Bridge-only route: the state must carry the prefix. Without it
  // this is not a bridge callback at all — reject loudly rather
  // than treating it as a BYOC state.
  const innerState = stripBridgeStatePrefix(state);
  if (!innerState) {
    console.warn(
      '[FacebookOAuth] Non-bridge state received at the Vinsmoke central callback — rejecting.'
    );
    const target = new URL('/accounts', request.url);
    target.searchParams.set('error', 'invalid_oauth_state');
    return NextResponse.redirect(target);
  }

  // 1. Verify signed OAuth state
  let statePayload: OAuthStatePayload;
  try {
    statePayload = await verifyOAuthState(innerState, sessionSecret);
  } catch (_e) {
    // Audit BG13, same as the per-subdomain callback: an
    // expired-but-signed magic state routes to the magic error page,
    // not to the tenant accounts page whose login gate would drop the
    // user at /login with the error lost. Spec 340: an expired
    // reference-link state gets its own reason — the link still works
    // and must not be regenerated (regeneration revokes it). A
    // tampered state peeks to null and keeps the tenant fallback —
    // magic cannot be proven from it.
    const peeked = await peekOAuthStatePayload(innerState, sessionSecret);
    if (peeked?.isMagic) {
      const magicErrorUrl = buildMagicConnectUrl(
        '/connect/facebook/error',
        request.url,
        rootDomain,
        appUrl
      );
      const stateExpired =
        peeked.exp < Math.floor(Date.now() / 1000);
      magicErrorUrl.searchParams.set(
        'reason',
        stateExpired && peeked.externalReference
          ? 'state_expired'
          : 'expired_or_invalid'
      );
      return NextResponse.redirect(magicErrorUrl);
    }
    const target = new URL('/accounts', request.url);
    target.searchParams.set('error', 'invalid_oauth_state');
    return NextResponse.redirect(target);
  }

  const { tenantSubdomain, userId } = statePayload;
  const destinationUrl = buildTenantUrl(
    tenantSubdomain,
    '/accounts',
    request.url,
    rootDomain
  );

  // CSRF validation for direct OAuth flows (Spec Issue 8) — same as
  // the per-subdomain callback: expiry-like failures go to /login
  // with next=<tenant accounts path> and reason=session-expired
  // (Audit BG14); only a userId mismatch keeps the accounts error
  // banner (session_mismatch).
  if (!statePayload.isMagic) {
    const sessionLossRedirect = () => {
      const loginUrl = new URL('/login', request.url);
      loginUrl.searchParams.set(
        'next',
        `/tenant/${tenantSubdomain}/accounts`
      );
      loginUrl.searchParams.set('reason', 'session-expired');
      return NextResponse.redirect(loginUrl);
    };
    const sessionCookie = request.cookies.get('fbup_session')?.value;
    if (!sessionCookie) {
      return sessionLossRedirect();
    }
    try {
      const session = await verifySessionToken(sessionCookie, sessionSecret);
      if (session.userId !== userId) {
        destinationUrl.searchParams.set('error', 'session_mismatch');
        return NextResponse.redirect(destinationUrl);
      }
      // Audit S1: live session validation on the DIRECT flow only.
      const { validateSessionActive } = await import('@/lib/auth/session');
      if (!(await validateSessionActive(session))) {
        return sessionLossRedirect();
      }
    } catch {
      return sessionLossRedirect();
    }
  }

  // Global credentials only, from env — never a BYOC row. The
  // bridge flow was authorised against the Vinsmoke app, so only
  // its secret can exchange the code.
  const db = dbClient ?? null;
  const global = resolveGlobalFacebookAppCredentials();
  if (!global) {
    logServerError(
      '[FacebookOAuth] Global Facebook app credentials are not configured (FACEBOOK_APP_ID / FACEBOOK_APP_SECRET missing)',
      undefined,
      { source: 'facebook-oauth-callback' }
    );
    if (statePayload.isMagic) {
      const magicErrorUrl = buildMagicConnectUrl(
        '/connect/facebook/error',
        request.url,
        rootDomain,
        appUrl
      );
      magicErrorUrl.searchParams.set('reason', 'credentials_required');
      return NextResponse.redirect(magicErrorUrl);
    }
    destinationUrl.searchParams.set('error', 'credentials_required');
    return NextResponse.redirect(destinationUrl);
  }

  // The redirect URI the code was issued for must be the Vinsmoke
  // callback, as signed in the state. Anything else means our own
  // initiator signed a different URI — fail loud instead of sending
  // Meta a URI the code was not issued for.
  if (statePayload.redirectUri !== VINSMOKE_FACEBOOK_CALLBACK_URL) {
    logServerError(
      `[FacebookOAuth] Bridge state redirect URI mismatch: expected ${VINSMOKE_FACEBOOK_CALLBACK_URL}, got ${statePayload.redirectUri ?? '(missing)'}`,
      undefined,
      { source: 'facebook-oauth-callback' }
    );
    const target = new URL('/accounts', request.url);
    target.searchParams.set('error', 'invalid_oauth_state');
    return NextResponse.redirect(target);
  }

  // The state carries no workspace id, so resolve it from the
  // tenant subdomain + user, exactly as the BYOC resolver does for
  // the per-subdomain callback. A workspace that cannot be resolved
  // (deleted mid-flight, DB outage) fails the same way the
  // per-subdomain callback fails a resolver miss: credentials_required.
  const workspaceId = await resolveTenantWorkspaceId(db, tenantSubdomain, userId);
  if (!workspaceId) {
    logServerError(
      `[FacebookOAuth] Bridge callback could not resolve workspace for tenant ${tenantSubdomain}`,
      undefined,
      { source: 'facebook-oauth-callback' }
    );
    if (statePayload.isMagic) {
      const magicErrorUrl = buildMagicConnectUrl(
        '/connect/facebook/error',
        request.url,
        rootDomain,
        appUrl
      );
      magicErrorUrl.searchParams.set('reason', 'credentials_required');
      return NextResponse.redirect(magicErrorUrl);
    }
    destinationUrl.searchParams.set('error', 'credentials_required');
    return NextResponse.redirect(destinationUrl);
  }

  return completeFacebookOAuthConnect({
    request,
    db,
    statePayload,
    destinationUrl,
    code,
    workspaceId,
    appId: global.appId,
    appSecret: global.appSecret,
    redirectUri: VINSMOKE_FACEBOOK_CALLBACK_URL,
    requiredScopes: REQUIRED_FACEBOOK_SCOPES,
    env,
  });
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  // Same throttle as the per-subdomain callback (Audit S6): 20/min;
  // over the limit the caller gets the standard JSON 429, not a redirect.
  const limited = await enforceIpRateLimit(request, 'auth_facebook_vinsmoke_callback', 20);
  if (limited) return limited;
  return await handleVinsmokeCallback(request);
}
