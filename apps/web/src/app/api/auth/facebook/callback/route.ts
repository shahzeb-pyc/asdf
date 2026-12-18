import { type NextRequest, NextResponse } from 'next/server';
import {
  buildSubdomainOAuthRedirectUri,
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
import { resolveWorkspaceFacebookCredentials } from '@/lib/server/byoc-resolver';
import { REQUIRED_FACEBOOK_SCOPES_BYOC } from '@/lib/facebook-permissions';
import {
  completeFacebookOAuthConnect,
  getCallbackEnvConfig,
  isBridgeState,
  resolveOAuthErrorTarget,
  // Re-exported for existing importers (callback route tests import
  // refreshConnectedPageTokens from this route).
  refreshConnectedPageTokens,
  buildMagicConnectUrl,
} from '@/lib/server/facebook-oauth-callback';

export { refreshConnectedPageTokens, buildMagicConnectUrl };

export async function handleFacebookCallback(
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

  // Bridge states carry a `fbuploadpro:` or `sajidaliai:` prefix and
  // belong at the central callback (spec 313) — the Vinsmoke
  // forwarder redirects them there. A prefixed state arriving here
  // is a routing mistake, rejected loudly instead of failing the
  // signature check silently.
  if (isBridgeState(state)) {
    console.warn(
      '[FacebookOAuth] Bridge state received at the per-subdomain callback — rejecting; bridge states belong at /api/auth/facebook/vinsmoke-callback.'
    );
    const target = new URL('/accounts', request.url);
    target.searchParams.set('error', 'invalid_oauth_state');
    return NextResponse.redirect(target);
  }

  // 1. Verify signed OAuth state
  let statePayload: OAuthStatePayload;
  try {
    statePayload = await verifyOAuthState(state, sessionSecret);
  } catch (_e) {
    // Audit BG13: an expired-but-signed magic state routes to the
    // magic error page, not to the tenant accounts page whose login
    // gate would drop the user at /login with the error lost. Spec
    // 340: an expired reference-link state gets its own reason — the
    // link still works and must not be regenerated (regeneration
    // revokes it). A tampered state peeks to null and keeps the tenant
    // fallback — magic cannot be proven from it.
    const peeked = await peekOAuthStatePayload(state, sessionSecret);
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

  // CSRF validation for direct OAuth flows (Spec Issue 8)
  if (!statePayload.isMagic) {
    // Audit BG14: a session lost mid-flow must keep a return
    // path. The old code sent every session failure to the
    // tenant accounts page, which itself requires a session — so
    // the user bounced to /login with the error lost and no way
    // back. Expiry-like failures (missing, unverifiable, or
    // inactive session) now go to /login directly with
    // next=<tenant accounts path> and reason=session-expired:
    // the login page shows the session-expired notice and
    // returns the user to accounts after sign-in, where they can
    // click Connect again. A session_mismatch keeps the
    // accounts error banner: a session exists there, so the
    // banner renders (the specific mismatch detail is only lost
    // for the login-bound cases, where the accounts page cannot
    // render at all).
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
      // The magic flow has no session by design (the magic token
      // is its credential, and magic links stay reusable per
      // owner decision on BL3), so it is deliberately untouched.
      const { validateSessionActive } = await import('@/lib/auth/session');
      if (!(await validateSessionActive(session))) {
        return sessionLossRedirect();
      }
    } catch {
      return sessionLossRedirect();
    }
  }

  // Resolve the Facebook app for this workspace: its own BYOC app
  // when configured, otherwise the global Vinsmoke app (spec 313).
  // The exchange uses whichever app resolved here — and the scope
  // gate follows the app that issued the code, which on this
  // (unprefixed-state) route is always the BYOC seven.
  // The resolver is total by construction (it returns !ok instead
  // of throwing), but a throw here keeps the original contract:
  // internal_oauth_error, never an uncaught 500.
  const db = dbClient ?? null;
  let byocResult: Awaited<ReturnType<typeof resolveWorkspaceFacebookCredentials>>;
  try {
    byocResult = await resolveWorkspaceFacebookCredentials(
      db,
      tenantSubdomain,
      userId
    );
  } catch (err) {
    console.warn('[FacebookOAuth] Callback exchange error:', err instanceof Error ? err.message : String(err));
    if (statePayload?.isMagic) {
      const magicErrorUrl = buildMagicConnectUrl(
        '/connect/facebook/error',
        request.url,
        rootDomain,
        appUrl
      );
      magicErrorUrl.searchParams.set('reason', 'internal_oauth_error');
      return NextResponse.redirect(magicErrorUrl);
    }
    destinationUrl.searchParams.set('error', 'internal_oauth_error');
    return NextResponse.redirect(destinationUrl);
  }

  if (!byocResult.ok) {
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

  const {
    fbAppId: effectiveAppId,
    decryptedAppSecret: effectiveAppSecret,
    workspaceId,
  } = byocResult;

  // Audit N6: the fallback argument is a bare app URL, not the
  // full redirect URI — passing redirectUri here made the local
  // branch append /api/auth/facebook/callback a second time.
  const effectiveRedirectUri =
    statePayload.redirectUri ||
    buildSubdomainOAuthRedirectUri(
      tenantSubdomain,
      request.url,
      rootDomain,
      appUrl
    );

  return completeFacebookOAuthConnect({
    request,
    db,
    statePayload,
    destinationUrl,
    code,
    workspaceId,
    appId: effectiveAppId,
    appSecret: effectiveAppSecret,
    redirectUri: effectiveRedirectUri,
    requiredScopes: REQUIRED_FACEBOOK_SCOPES_BYOC,
    env,
  });
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  // Audit S6: previously unthrottled OAuth callback; 20/min like initiate.
  // Over the limit the caller gets the standard JSON 429, not a redirect.
  const limited = await enforceIpRateLimit(request, 'auth_facebook_callback', 20);
  if (limited) return limited;
  return await handleFacebookCallback(request);
}
