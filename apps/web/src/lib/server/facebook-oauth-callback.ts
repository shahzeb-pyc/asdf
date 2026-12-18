import { type NextRequest, NextResponse } from 'next/server';
import {
  buildTenantUrl,
  encryptToken,
  facebookAvatarFromPicture,
  fetchAllFacebookPages,
  FacebookTokenExchangeResponseSchema,
  type FacebookUserProfileResponse,
  FacebookUserProfileResponseSchema,
  getSessionSecret,
  getTokenEncryptionKey,
  type OAuthStatePayload,
  peekOAuthStatePayload,
  verifyOAuthState,
  type DatabaseClient,
  type Database,
} from '@fbuploadpro/contracts';
import { getSupabaseAdminClient } from '@/lib/auth/clients';
import {
  getRequestBrandAppUrl,
  getRequestBrandFromHost,
  getRequestBrandRoot,
} from '@/lib/brand';
import { logServerError, trackServerEvent } from '@/lib/server-analytics';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  GRAPH_API_TIMEOUT_MS,
  fetchWithTimeout,
} from '@/lib/http/fetch-with-timeout';
import { buildMagicConnectUrl as buildAppHostConnectUrl } from '@/lib/connect/magic-url';
import {
  findMissingScopes,
  parseFacebookPermissions,
  type RequiredFacebookScope,
} from '@/lib/facebook-permissions';
import { stampExternalReference } from '@/lib/server/connect-link-codes';

/**
 * Shared Facebook OAuth callback machinery (spec 313).
 *
 * Moved verbatim from `app/api/auth/facebook/callback/route.ts` so the
 * per-subdomain callback and the Vinsmoke-bridge central callback
 * (`app/api/auth/facebook/vinsmoke-callback/route.ts`) run the same
 * post-token steps from one implementation: code exchange, long-lived
 * token, profile, scope gate, encrypt + upsert, page-token refresh,
 * post-connect redirect. The two routes differ only in their front
 * halves (state shape, credential source, redirect URI, scope set).
 */

// ---------------------------------------------------------------------------
// Bridge (global-app) constants
// ---------------------------------------------------------------------------

/**
 * Plaintext prefix prepended to the signed OAuth state on the global
 * bridge flow so Vinsmoke can recognise it — and recognise WHICH
 * app host the flow started on, so its forwarder can route the
 * callback to the right host. The prefix is NOT part of the
 * signature — Vinsmoke reads it without the session secret — and
 * the central callback strips it before verifying the HMAC.
 * A state carrying one is a bridge state; one without it is a BYOC
 * state. The prefix is also how a callback knows which scope set
 * the flow was authorised with, without a schema change.
 *
 * The marker is picked from the request host/brand (spec 313
 * white-label addition): `fbuploadpro:` for FBUploadPro hosts,
 * `sajidaliai:` for white-label hosts. The two strings are named
 * constants; the SELECTION is always by request — never hardcoded
 * at a call site, never from user input.
 */
export const BRIDGE_STATE_PREFIX = 'fbuploadpro:';
export const NEXTRISE_BRIDGE_STATE_PREFIX = 'sajidaliai:';
export const BRIDGE_STATE_PREFIXES = [
  BRIDGE_STATE_PREFIX,
  NEXTRISE_BRIDGE_STATE_PREFIX,
] as const;

/** Bridge state marker for a request, derived from its host/brand. */
export function getBridgeStatePrefix(
  request: { headers: { get(name: string): string | null } } | undefined | null
): string {
  return getRequestBrandFromHost(request?.headers.get('host') ?? null) ===
    'nextrise'
    ? NEXTRISE_BRIDGE_STATE_PREFIX
    : BRIDGE_STATE_PREFIX;
}

/** True when the state carries any bridge marker. */
export function isBridgeState(state: string | null | undefined): boolean {
  if (!state) return false;
  return BRIDGE_STATE_PREFIXES.some((prefix) => state.startsWith(prefix));
}

/** Vinsmoke Media's Facebook OAuth callback (registered in the Meta app). */
export const VINSMOKE_FACEBOOK_CALLBACK_URL =
  'https://app.vinsmokemedia.online/integrations/social/facebook';

/** The signed state inside a bridge-prefixed state, else null. */
export function stripBridgeStatePrefix(
  state: string | null | undefined
): string | null {
  if (!state) return null;
  for (const prefix of BRIDGE_STATE_PREFIXES) {
    if (state.startsWith(prefix)) {
      return state.slice(prefix.length);
    }
  }
  return null;
}

/**
 * Facebook-only wrapper over the shared app-host magic-URL helper
 * (`lib/connect/magic-url.ts`): same signature and same
 * host-derivation rule as before this refactor — the Threads magic
 * flow reuses the shared helper with its own pathnames. Magic-link
 * connect pages live on the app host only
 * (`app.<root>/connect/facebook/{success,error}`) — there is no
 * tenant-subdomain copy of them.
 */
export function buildMagicConnectUrl(
  pathname: '/connect/facebook/success' | '/connect/facebook/error',
  requestUrl: string,
  rootDomain: string,
  appUrl: string
): URL {
  return buildAppHostConnectUrl(pathname, requestUrl, rootDomain, appUrl);
}

async function resolveOAuthErrorTarget(
  requestUrl: string,
  state: string | null,
  sessionSecret: string,
  rootDomain: string,
  appUrl: string,
  error: string,
  errorDescription: string | null
): Promise<URL> {
  let target = new URL('/accounts', requestUrl);
  if (state) {
    // Bridge states carry the `fbuploadpro:` prefix outside the
    // signature — strip it before verifying, so a bridge
    // authorisation denied at Facebook still routes to the right
    // error page instead of the tenant fallback.
    const verifiableState = stripBridgeStatePrefix(state) ?? state;
    try {
      const statePayload = await verifyOAuthState(verifiableState, sessionSecret);
      if (statePayload.isMagic) {
        const magicErrorUrl = buildMagicConnectUrl(
          '/connect/facebook/error',
          requestUrl,
          rootDomain,
          appUrl
        );
        const isCancelled =
          error === 'access_denied' || error === 'user_cancelled';
        magicErrorUrl.searchParams.set(
          'reason',
          isCancelled ? 'cancelled' : 'oauth_failed'
        );
        return magicErrorUrl;
      }
      target = buildTenantUrl(
        statePayload.tenantSubdomain,
        '/accounts',
        requestUrl,
        rootDomain
      );
    } catch (err) {
      // Fallback to /accounts if state cannot be verified — logged
      // (spec 139 B3), not silent. Audit BG13: before falling
      // back, peek the signed (possibly expired) state for the
      // explicit magic signal — an expired magic state still
      // routes to the magic error page instead of the tenant
      // accounts page whose login gate would swallow the error.
      // A tampered state peeks to null and keeps the fallback:
      // with no signal, magic cannot be proven.
      logServerError('[FacebookOAuth] Callback state verification failed', err, {
        source: 'facebook-oauth-callback',
      });
      const peeked = await peekOAuthStatePayload(verifiableState, sessionSecret);
      if (peeked?.isMagic) {
        const magicErrorUrl = buildMagicConnectUrl(
          '/connect/facebook/error',
          requestUrl,
          rootDomain,
          appUrl
        );
        const isCancelled =
          error === 'access_denied' || error === 'user_cancelled';
        magicErrorUrl.searchParams.set(
          'reason',
          isCancelled ? 'cancelled' : 'oauth_failed'
        );
        return magicErrorUrl;
      }
    }
  }
  target.searchParams.set('error', error);
  if (errorDescription) {
    target.searchParams.set('error_description', errorDescription);
  }
  return target;
}

function buildOAuthStepErrorRedirect(
  requestUrl: string,
  destinationUrl: URL,
  isMagic: boolean | undefined,
  errorCode: string,
  rootDomain?: string,
  appUrl?: string
): NextResponse {
  if (isMagic) {
    const magicErrorUrl = buildMagicConnectUrl(
      '/connect/facebook/error',
      requestUrl,
      rootDomain ?? '',
      appUrl ?? ''
    );
    magicErrorUrl.searchParams.set('reason', 'oauth_failed');
    return NextResponse.redirect(magicErrorUrl);
  }
  destinationUrl.searchParams.set('error', errorCode);
  return NextResponse.redirect(destinationUrl);
}

/**
 * Scope-rejection redirect: an account that declined any requested
 * permission is saved nowhere. Direct flows land on Accounts with the
 * missing scopes carried in the `missing` param (the Accounts banner
 * names them in plain language); magic flows land on the app-host
 * error page with the same reason and param. The caller must return
 * this redirect without touching the database.
 */
function buildScopeRejectionRedirect(
  requestUrl: string,
  destinationUrl: URL,
  isMagic: boolean | undefined,
  missing: readonly string[],
  rootDomain?: string,
  appUrl?: string
): NextResponse {
  const missingParam = missing.join(',');
  if (isMagic) {
    const magicErrorUrl = buildMagicConnectUrl(
      '/connect/facebook/error',
      requestUrl,
      rootDomain ?? '',
      appUrl ?? ''
    );
    magicErrorUrl.searchParams.set('reason', 'scope_rejected');
    magicErrorUrl.searchParams.set('missing', missingParam);
    return NextResponse.redirect(magicErrorUrl);
  }
  destinationUrl.searchParams.set('error', 'scope_rejected');
  destinationUrl.searchParams.set('missing', missingParam);
  return NextResponse.redirect(destinationUrl);
}

/**
 * Hard-error redirect for a failed account save (BL1 fix). The user must
 * never see a success page for an account that was not persisted, so a
 * save failure redirects here instead of falling through to
 * buildPostConnectRedirect. Magic flows land on the app-host error page
 * with a dedicated reason; direct flows land on Accounts with a
 * dedicated error param handled by resolveOAuthRedirectNotice. No
 * page-token refresh runs on this path — there is no saved account to
 * refresh for.
 */
function buildAccountSaveErrorRedirect(
  requestUrl: string,
  destinationUrl: URL,
  isMagic: boolean | undefined,
  rootDomain?: string,
  appUrl?: string
): NextResponse {
  if (isMagic) {
    const magicErrorUrl = buildMagicConnectUrl(
      '/connect/facebook/error',
      requestUrl,
      rootDomain ?? '',
      appUrl ?? ''
    );
    magicErrorUrl.searchParams.set('reason', 'account_save_failed');
    return NextResponse.redirect(magicErrorUrl);
  }
  destinationUrl.searchParams.set('error', 'account_save_failed');
  return NextResponse.redirect(destinationUrl);
}

async function fetchGraphPageTokenMap(
  longAccessToken: string
): Promise<Map<string, string>> {
  const tokenMap = new Map<string, string>();
  // Audit BG6: a truncated list refreshes only a subset of page
  // tokens while the callback still reports success. The refresh
  // stays best-effort (a partial refresh must not fail the
  // connect), but truncation is now logged loudly instead of
  // silently — the BG5 worker fallback covers the publish path
  // for any page whose token stayed stale.
  const { pages, truncated, truncationReason } =
    await fetchAllFacebookPages(longAccessToken, 'id,access_token');
  if (truncated) {
    console.warn(
      `[FacebookOAuth] Page token refresh truncated (${truncationReason}): refreshed ${pages.length} pages, further pages unseen — their stored tokens stay stale until the next reconnect or a publish-time BG5 re-discovery.`
    );
  }
  for (const item of pages) {
    if (
      typeof item?.id === 'string' &&
      item.id &&
      typeof item?.access_token === 'string' &&
      item.access_token
    ) {
      tokenMap.set(item.id, item.access_token);
    }
  }
  return tokenMap;
}

export async function refreshConnectedPageTokens(
  db: DatabaseClient | SupabaseClient | null | undefined,
  userId: string,
  workspaceId: string,
  accountRowId: string,
  longAccessToken: string,
  expiresAt: Date,
  encryptionKey: string
): Promise<void> {
  const supabase =
    db && 'from' in db
      ? (db as SupabaseClient)
      : !db || !('query' in db)
        ? getSupabaseAdminClient()
        : null;
  const legacyDb = db && 'query' in db && typeof db.query === 'function' ? db : null;

  try {
    let validPages: Array<{ id: string; fb_page_id?: string; fbPageId?: string; status?: string; metadata?: Record<string, unknown> | null }> = [];

    if (supabase) {
      const { data: linkedPages, error: fetchPagesError } = await supabase
        .from('destinations')
        .select('id, external_destination_id, status, metadata')
        .eq('account_id', accountRowId)
        .eq('workspace_id', workspaceId)
        .eq('platform', 'facebook');

      if (fetchPagesError) {
        console.warn(
          '[FacebookOAuth] Failed to fetch linked pages:',
          fetchPagesError.message
        );
      }

      // Disconnected destinations are skipped; paused pages (stored
      // as disconnected + the fb_status marker) still refresh, as
      // they did when 'paused' was its own status.
      validPages = Array.isArray(linkedPages)
        ? (linkedPages
            .filter(
              (p) =>
                Boolean(p?.external_destination_id) &&
                (p.status !== 'disconnected' ||
                  (p.metadata as Record<string, unknown> | null)?.fb_status ===
                    'paused')
            )
            .map((p) => ({
              id: p.id,
              fb_page_id: p.external_destination_id,
              status: p.status,
              metadata: (p.metadata as Record<string, unknown> | null) ?? null,
            })) as Array<{ id: string; fb_page_id?: string; fbPageId?: string; status?: string; metadata?: Record<string, unknown> | null }>)
        : [];
    } else if (legacyDb) {
      const linkedPages = (await legacyDb.query(
        `SELECT id, external_destination_id AS fb_page_id, status, metadata
         FROM destinations
         WHERE account_id = $1
           AND workspace_id = $2
           AND platform = 'facebook'
           AND (status != 'disconnected' OR metadata->>'fb_status' = 'paused')`,
        [accountRowId, workspaceId]
      )) as Array<{ id: string; fb_page_id?: string; fbPageId?: string; status?: string; metadata?: Record<string, unknown> | null }>;

      validPages = Array.isArray(linkedPages)
        ? linkedPages.filter((p) => Boolean(p?.fb_page_id || p?.fbPageId))
        : [];
    }

    if (validPages.length === 0) {
      return;
    }

    const tokenMap = await fetchGraphPageTokenMap(longAccessToken);
    if (tokenMap.size === 0) {
      return;
    }

    await Promise.all(
      validPages.map(async (linkedPage) => {
        const fbPageId = linkedPage.fb_page_id ?? linkedPage.fbPageId ?? '';
        const rawPageToken = tokenMap.get(fbPageId);
        if (!rawPageToken) {
          return;
        }
        const encryptedPageToken = await encryptToken(rawPageToken, encryptionKey);
        if (supabase) {
          // Spec 155: a fresh token reactivates an `error` destination
          // AND clears its detail marker (fb_status) + rate-limit
          // anchor — otherwise the stale marker would resurface as
          // the wrong status the next time the page flips to error.
          // Paused pages keep their marker (their status is not
          // 'error', so this branch never runs for them).
          const nextMetadata =
            linkedPage.status === 'error' && linkedPage.metadata
              ? ((): Record<string, unknown> => {
                  const { fb_status: _removed, rate_limited_at: _anchor, ...rest } =
                    linkedPage.metadata;
                  return rest;
                })()
              : undefined;
          const { error: updateError } = await supabase
            .from('destinations')
            .update({
              encrypted_destination_token: encryptedPageToken,
              // 'error' is the unified invalid-token state; a fresh
              // token reactivates the destination.
              status: linkedPage.status === 'error' ? 'active' : linkedPage.status,
              ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
              updated_at: new Date().toISOString(),
            })
            .eq('id', linkedPage.id)
            .eq('workspace_id', workspaceId);

          if (updateError) {
            console.warn(
              '[FacebookOAuth] Failed to update destination token:',
              updateError.message
            );
          } else {
            // ADU statuses (§3.3): reconnect flips back ONLY the
            // invalid_token configs under a refreshed destination.
            // Verification-required, rate-limited, missing_*,
            // page_not_accessible, suspended and developer-app configs
            // keep their status — reconnect cannot fix them.
            const { error: aduFlipError } = await supabase
              .from('adu_configs')
              .update({
                status: 'active',
                updated_at: new Date().toISOString(),
              })
              .eq('destination_id', linkedPage.id)
              .eq('workspace_id', workspaceId)
              .eq('status', 'invalid_token');
            if (aduFlipError) {
              console.warn(
                '[FacebookOAuth] Failed to reactivate invalid-token ADU configs:',
                aduFlipError.message
              );
            }
          }
        } else if (legacyDb) {
          await legacyDb.query(
            `UPDATE destinations
             SET encrypted_destination_token = $1,
                 status = CASE WHEN status = 'error' THEN 'active' ELSE status END,
                 metadata = CASE WHEN status = 'error' THEN (metadata - 'fb_status' - 'rate_limited_at') ELSE metadata END,
                 updated_at = now()
             WHERE id = $2 AND workspace_id = $3`,
            [encryptedPageToken, linkedPage.id, workspaceId]
          );
          await legacyDb.query(
            `UPDATE adu_configs
             SET status = 'active', updated_at = now()
             WHERE destination_id = $1 AND workspace_id = $2 AND status = 'invalid_token'`,
            [linkedPage.id, workspaceId]
          );
        }
      })
    );
  } catch (err) {
    console.warn(
      '[FacebookOAuth] Page token sync skipped:',
      err instanceof Error ? err.message : String(err)
    );
  }
}

function buildPostConnectRedirect(
  requestUrl: string,
  destinationUrl: URL,
  statePayload: OAuthStatePayload,
  meProfile: { id: string; name: string },
  alreadyExisted: boolean,
  wasDisconnected: boolean,
  rootDomain?: string,
  appUrl?: string
): NextResponse {
  const isReconnectMismatch = Boolean(
    statePayload.expectedFbAccountId &&
      meProfile.id !== statePayload.expectedFbAccountId
  );
  // Audit UX8: the copy must follow the outcome, not the path.
  // Re-authorizing an account that already existed is a session
  // refresh whether it came through a card Reconnect (expected id
  // set) or a fresh magic link (no expected id) — the old
  // !expectedFbAccountId condition made the same outcome read
  // "connected" on one path and "session refreshed" on the other.
  // Spec 316: except when the pre-existing row was deliberately
  // disconnected — reconnecting that account is a fresh connect,
  // not a refresh. Only 'disconnected' flips; a lapsed ('expired'
  // / 'error') row keeps the refresh wording.
  const isAlreadyConnected = alreadyExisted && !wasDisconnected;

  if (statePayload.isMagic) {
    const magicSuccessUrl = buildMagicConnectUrl(
      '/connect/facebook/success',
      requestUrl,
      rootDomain ?? '',
      appUrl ?? ''
    );
    if (isReconnectMismatch) {
      magicSuccessUrl.searchParams.set('reconnected_mismatch', '1');
      magicSuccessUrl.searchParams.set('newAccountName', meProfile.name);
      magicSuccessUrl.searchParams.set(
        'expectedAccountName',
        statePayload.expectedDisplayName || ''
      );
    } else if (isAlreadyConnected) {
      magicSuccessUrl.searchParams.set('already_connected', '1');
      magicSuccessUrl.searchParams.set('accountName', meProfile.name);
    } else {
      // Fresh magic connect: carry the name so the success page can
      // confirm "[Name] connected" instead of a generic line.
      magicSuccessUrl.searchParams.set('accountName', meProfile.name);
    }
    return NextResponse.redirect(magicSuccessUrl);
  }

  if (isReconnectMismatch) {
    destinationUrl.searchParams.set('reconnected_mismatch', '1');
    destinationUrl.searchParams.set('newAccountName', meProfile.name);
    destinationUrl.searchParams.set(
      'expectedAccountName',
      statePayload.expectedDisplayName || 'the expired account'
    );
  } else if (isAlreadyConnected) {
    destinationUrl.searchParams.set('connected', 'already');
    destinationUrl.searchParams.set('accountName', meProfile.name);
  } else {
    destinationUrl.searchParams.set('connected', '1');
    destinationUrl.searchParams.set('accountName', meProfile.name);
  }

  return NextResponse.redirect(destinationUrl);
}

export interface FacebookCallbackEnvConfig {
  sessionSecret: string;
  encryptionKey: string;
  appUrl: string;
  rootDomain: string;
  redirectUri: string;
}

export function getCallbackEnvConfig(request: NextRequest): FacebookCallbackEnvConfig {
  const sessionSecret = getSessionSecret();
  const encryptionKey = getTokenEncryptionKey();
  // Spec 208: the magic outcome pages are built on the brand's app
  // host, not the deployment-wide NEXT_PUBLIC_APP_URL — on the white
  // label that value is our app host, so the success/error page
  // would land on fbuploadpro.com with FBUploadPro branding.
  // (The env `redirectUri` below is only a fallback: the token
  // exchange prefers the state payload's redirect URI, and the
  // redirect-URI rebuild derives the host from the brand root.)
  const appUrl = getRequestBrandAppUrl(request);
  const rootDomain = getRequestBrandRoot(request);
  const redirectUri = `${appUrl}/api/auth/facebook/callback`;

  return {
    sessionSecret,
    encryptionKey,
    appUrl,
    rootDomain,
    redirectUri,
  };
}

async function upsertConnectedFacebookAccount(
  db: DatabaseClient | SupabaseClient | null | undefined,
  userId: string,
  workspaceId: string,
  meProfile: FacebookUserProfileResponse,
  encryptedToken: string,
  expiresAt: Date
): Promise<{
  accountRowId: string | undefined;
  alreadyExisted: boolean;
  wasDisconnected: boolean;
}> {
  const supabase =
    db && 'from' in db
      ? (db as SupabaseClient)
      : !db || !('query' in db)
        ? getSupabaseAdminClient()
        : null;
  const legacyDb = db && 'query' in db && typeof db.query === 'function' ? db : null;

  // Spec 339: one avatar rule for both upsert paths — a silhouette
  // (no profile photo) stores null so cards render initials; a real
  // photo stores its URL; no picture stores null, as before.
  const avatar = facebookAvatarFromPicture(meProfile.picture);
  const profilePictureUrl = avatar.kind === 'url' ? avatar.url : null;

  if (supabase) {
    const { data: existing, error: existingError } = await supabase
      .from('social_accounts')
      .select('id, status, metadata')
      .eq('workspace_id', workspaceId)
      .eq('platform', 'facebook')
      .eq('external_account_id', meProfile.id)
      .maybeSingle();

    // BL1 fix: a failed lookup is a hard error, not a signal to proceed
    // with empty metadata and hope the upsert succeeds. The caller
    // redirects to the save-error surface instead of success.
    if (existingError) {
      throw new Error(
        `Failed to look up connected Facebook account: ${existingError.message}`
      );
    }

    const alreadyExisted = Boolean(existing && typeof existing.status === 'string');
    // Spec 316: the SELECT already fetches status — a row that was
    // deliberately disconnected reads as a fresh connect on
    // reconnect, not a session refresh.
    const wasDisconnected = existing?.status === 'disconnected';
    const gender = meProfile.gender ?? null;
    const accountLink = meProfile.link ?? null;

    // gender / account_link live in metadata on the unified row
    // (spec 120 §7b); merge over whatever is already stored there.
    const metadata: Record<string, unknown> = {
      ...((existing?.metadata as Record<string, unknown> | null) ?? {}),
    };
    if (gender !== null) metadata.gender = gender;
    if (accountLink !== null) metadata.account_link = accountLink;

    const { data: upserted, error: upsertError } = await supabase
      .from('social_accounts')
      .upsert(
        {
          workspace_id: workspaceId,
          platform: 'facebook',
          external_account_id: meProfile.id,
          display_name: meProfile.name,
          encrypted_access_token: encryptedToken,
          token_expires_at: expiresAt.toISOString(),
          avatar_url: profilePictureUrl,
          metadata,
          status: 'active',
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'workspace_id,platform,external_account_id' }
      )
      .select('id')
      .single();

    // BL1 fix: never swallow an upsert error and redirect to success.
    // This throws into the caller's save-error handling, which logs the
    // failure and redirects to the error surface — for a brand-new
    // account and for an existing account whose token update failed
    // alike. No "connected with the old token" fallback.
    if (upsertError) {
      throw new Error(
        `Failed to save connected Facebook account: ${upsertError.message}`
      );
    }

    const accountRowId = upserted?.id ?? existing?.id;
    if (!accountRowId) {
      // An upsert that reports success but yields no row is the same
      // failure mode: nothing was persisted, so success is a lie.
      throw new Error('Failed to save connected Facebook account: no row returned');
    }
    return { accountRowId, alreadyExisted, wasDisconnected };
  }

  if (!legacyDb) {
    return { accountRowId: undefined, alreadyExisted: false, wasDisconnected: false };
  }

  const effectiveDb = legacyDb;
  const existingRows = (await effectiveDb.query(
    "SELECT id, status FROM social_accounts WHERE workspace_id = $1 AND platform = 'facebook' AND external_account_id = $2",
    [workspaceId, meProfile.id]
  )) as Array<{ id: string; status?: string }>;
  const alreadyExisted =
    Array.isArray(existingRows) &&
    existingRows.some((row) => typeof row?.status === 'string');
  // Spec 316: same rule as the Supabase branch — a deliberately
  // disconnected row reads as a fresh connect on reconnect.
  const wasDisconnected =
    Array.isArray(existingRows) &&
    existingRows.some((row) => row?.status === 'disconnected');

  const gender = meProfile.gender ?? null;
  const accountLink = meProfile.link ?? null;

  const upsertRows = (await effectiveDb.query(
    `INSERT INTO social_accounts (
      workspace_id, platform, external_account_id, display_name, encrypted_access_token, token_expires_at, avatar_url, metadata, status, updated_at
    ) VALUES ($1, 'facebook', $2, $3, $4, $5, $6,
      jsonb_strip_nulls(jsonb_build_object('gender', $7::text, 'account_link', $8::text)),
      'active', now())
    ON CONFLICT (workspace_id, platform, external_account_id)
    DO UPDATE SET
      display_name = EXCLUDED.display_name,
      encrypted_access_token = EXCLUDED.encrypted_access_token,
      token_expires_at = EXCLUDED.token_expires_at,
      avatar_url = EXCLUDED.avatar_url,
      metadata = social_accounts.metadata || EXCLUDED.metadata,
      status = 'active',
      updated_at = now()
    RETURNING id`,
    [
      workspaceId,
      meProfile.id,
      meProfile.name,
      encryptedToken,
      expiresAt,
      profilePictureUrl,
      gender,
      accountLink,
    ]
  )) as Array<{ id: string }>;

  const accountRowId = upsertRows?.[0]?.id ?? existingRows?.[0]?.id;
  if (!accountRowId) {
    // Same BL1 rule as the Supabase path: no persisted row, no success.
    throw new Error('Failed to save connected Facebook account: no row returned');
  }
  return { accountRowId, alreadyExisted, wasDisconnected };
}

// ---------------------------------------------------------------------------
// Shared completion: exchange → profile → scope gate → save → redirect
// ---------------------------------------------------------------------------

export interface CompleteFacebookOAuthConnectArgs {
  request: NextRequest;
  db: DatabaseClient | SupabaseClient<Database> | null;
  statePayload: OAuthStatePayload;
  destinationUrl: URL;
  /** The authorisation code from the callback query string. */
  code: string;
  /** Workspace the account belongs to — from the credential resolver, never the state (the state carries no workspace id). */
  workspaceId: string;
  /** App id the code was issued for (BYOC app or the global app). */
  appId: string;
  /** App secret for the exchange — BYOC decrypted secret or global env secret. */
  appSecret: string;
  /** redirect_uri the code was issued for; must match the authorise request exactly. */
  redirectUri: string;
  /** Scopes the account must have granted — global 8 or BYOC 7, per the app used. */
  requiredScopes: readonly RequiredFacebookScope[];
  env: FacebookCallbackEnvConfig;
}

/**
 * The shared second half of a Facebook OAuth callback: exchanges the
 * code (short → 60-day long token), reads /me, gates on the required
 * scopes, encrypts + upserts the account, refreshes linked page
 * tokens, and redirects to the post-connect destination. Both
 * callbacks (per-subdomain BYOC and central bridge) call this — the
 * only differences are the credential source, the redirect URI, and
 * the scope set, all supplied by the caller.
 *
 * A scope rejection saves nothing and redirects with the missing
 * scopes; if the permissions check itself fails, the outcome is
 * unknown and the connect proceeds as before (loudly logged) —
 * the original behaviour, kept verbatim. Any other failure
 * redirects with internal_oauth_error — never a success page for
 * a failed save.
 */
export async function completeFacebookOAuthConnect(
  args: CompleteFacebookOAuthConnectArgs
): Promise<NextResponse> {
  const { request, db, statePayload, destinationUrl, code, workspaceId, appId, appSecret, redirectUri, requiredScopes, env } =
    args;
  const { tenantSubdomain, userId } = statePayload;
  const { encryptionKey, rootDomain, appUrl } = env;

  try {
    // 2. Exchange temporary code for short-lived token (Graph API v26.0)
    const codeExchangeUrl = new URL(
      'https://graph.facebook.com/v26.0/oauth/access_token'
    );
    codeExchangeUrl.searchParams.set('client_id', appId);
    codeExchangeUrl.searchParams.set('client_secret', appSecret);
    codeExchangeUrl.searchParams.set('redirect_uri', redirectUri);
    codeExchangeUrl.searchParams.set('code', code);

    const shortTokenRes = await fetchWithTimeout(
      codeExchangeUrl.toString(),
      { method: 'POST' },
      GRAPH_API_TIMEOUT_MS
    );
    if (!shortTokenRes.ok) {
      return buildOAuthStepErrorRedirect(
        request.url,
        destinationUrl,
        statePayload.isMagic,
        'token_exchange_failed',
        rootDomain,
        appUrl
      );
    }
    const shortTokenJson = await shortTokenRes.json();
    const shortTokenData =
      FacebookTokenExchangeResponseSchema.parse(shortTokenJson);

    // 3. Exchange short-lived token for 60-day long-lived token
    const longTokenUrl = new URL(
      'https://graph.facebook.com/v26.0/oauth/access_token'
    );
    longTokenUrl.searchParams.set('grant_type', 'fb_exchange_token');
    longTokenUrl.searchParams.set('client_id', appId);
    longTokenUrl.searchParams.set('client_secret', appSecret);
    longTokenUrl.searchParams.set(
      'fb_exchange_token',
      shortTokenData.access_token
    );

    const longTokenRes = await fetchWithTimeout(
      longTokenUrl.toString(),
      { method: 'GET' },
      GRAPH_API_TIMEOUT_MS
    );
    if (!longTokenRes.ok) {
      return buildOAuthStepErrorRedirect(
        request.url,
        destinationUrl,
        statePayload.isMagic,
        'long_token_exchange_failed',
        rootDomain,
        appUrl
      );
    }
    const longTokenJson = await longTokenRes.json();
    const longTokenData =
      FacebookTokenExchangeResponseSchema.parse(longTokenJson);

    // 4. Fetch user profile from /me
    const meUrl = new URL('https://graph.facebook.com/v26.0/me');
    // Spec 339: is_silhouette distinguishes "no profile photo"
    // (Facebook's default picture) from a real photo, so the account
    // stores null and cards render initials instead of the silhouette.
    meUrl.searchParams.set(
      'fields',
      'id,name,gender,link,picture{url,is_silhouette}'
    );
    const meRes = await fetchWithTimeout(
      meUrl.toString(),
      {
        headers: {
          Authorization: `Bearer ${longTokenData.access_token}`,
        },
      },
      GRAPH_API_TIMEOUT_MS
    );
    if (!meRes.ok) {
      return buildOAuthStepErrorRedirect(
        request.url,
        destinationUrl,
        statePayload.isMagic,
        'profile_fetch_failed',
        rootDomain,
        appUrl
      );
    }
    const meJson = await meRes.json();
    const meProfile = FacebookUserProfileResponseSchema.parse(meJson);

    // 4b. Hard scope rejection: before saving anything, confirm the
    // account granted all requested scopes for the app that issued
    // the code (global eight on the bridge, BYOC seven on a
    // workspace's own app). A missing or declined scope saves
    // nothing and redirects to the rejection banner. If the
    // permissions check itself fails, the outcome is unknown —
    // connect as before, but log loudly, never silently.
    // Already-connected accounts are untouched by this check: it
    // runs at connect time only (fresh connect or reconnect),
    // before any save, and never disconnects anyone — a rejected
    // reconnect leaves the saved account exactly as it was.
    let scopeCheckUnknown = false;
    try {
      const permissionsUrl = new URL(
        'https://graph.facebook.com/v26.0/me/permissions'
      );
      const permissionsRes = await fetchWithTimeout(
        permissionsUrl.toString(),
        {
          headers: {
            Authorization: `Bearer ${longTokenData.access_token}`,
          },
        },
        GRAPH_API_TIMEOUT_MS
      );
      if (!permissionsRes.ok) {
        scopeCheckUnknown = true;
      } else {
        const permissionsJson = await permissionsRes.json();
        const missing = findMissingScopes(
          parseFacebookPermissions(permissionsJson),
          requiredScopes
        );
        if (missing.length > 0) {
          return buildScopeRejectionRedirect(
            request.url,
            destinationUrl,
            statePayload.isMagic,
            missing,
            rootDomain,
            appUrl
          );
        }
      }
    } catch (err) {
      scopeCheckUnknown = true;
      logServerError(
        '[FacebookOAuth] Permissions check failed — treating scope outcome as unknown and connecting as before',
        err,
        { source: 'facebook-oauth-callback', workspaceId, tenantSubdomain }
      );
    }
    if (scopeCheckUnknown) {
      console.warn(
        '[FacebookOAuth] Permissions check failed (Graph error or unreadable response) — scope outcome unknown, connecting as before; no scope was proven missing.'
      );
    }

    // 5. Encrypt long-lived token using Web Crypto AES-256-GCM
    const encryptedToken = await encryptToken(
      longTokenData.access_token,
      encryptionKey
    );

    const expiresInSeconds =
      longTokenData.expires_in && longTokenData.expires_in > 0
        ? longTokenData.expires_in
        : 5184000; // ~60 days
    const expiresAt = new Date(Date.now() + expiresInSeconds * 1000);

    // 6. Check existing & upsert into database with workspace_id isolation.
    // BL1 fix: a save failure is a hard error. Do not redirect to
    // success and do not refresh page tokens on this path.
    let accountRowId: string | undefined;
    let alreadyExisted = false;
    let wasDisconnected = false;
    try {
      ({ accountRowId, alreadyExisted, wasDisconnected } =
        await upsertConnectedFacebookAccount(
          db,
          userId,
          workspaceId,
          meProfile,
          encryptedToken,
          expiresAt
        ));
      // Spec 326: a reference connect link stamps its external
      // reference on the connected account (atomically moving it from
      // any previous holder in the workspace — latest connect wins).
      // Inside the save boundary on purpose: a stamp failure is a
      // save failure, never a clean success with the stamp silently
      // lost. No reference in the state (direct connect, normal magic
      // link) leaves any existing stamp untouched.
      if (statePayload.externalReference) {
        if (!accountRowId) {
          throw new Error(
            'Failed to stamp external reference: no account row id'
          );
        }
        await stampExternalReference(db, {
          workspaceId,
          platform: 'facebook',
          accountId: accountRowId,
          externalReference: statePayload.externalReference,
        });
      }
    } catch (err) {
      logServerError(
        '[FacebookOAuth] Failed to save connected Facebook account',
        err,
        {
          source: 'facebook-oauth-callback',
          workspaceId,
          tenantSubdomain,
        }
      );
      return buildAccountSaveErrorRedirect(
        request.url,
        destinationUrl,
        statePayload.isMagic,
        rootDomain,
        appUrl
      );
    }

    if (accountRowId) {
      await refreshConnectedPageTokens(
        db,
        userId,
        workspaceId,
        accountRowId,
        longTokenData.access_token,
        expiresAt,
        encryptionKey
      );
    }

    // Analytics: the account row landed (token refresh above is
    // best-effort and does not gate the connect). Fire-and-forget —
    // never blocks the redirect.
    void trackServerEvent('account_connected', userId, {
      platform: 'facebook',
      reconnected: alreadyExisted,
    });

    return buildPostConnectRedirect(
      request.url,
      destinationUrl,
      statePayload,
      meProfile,
      alreadyExisted,
      wasDisconnected,
      rootDomain,
      appUrl
    );
  } catch (err) {
    // Redirect to destination with safe generic error parameter rather than leaking internal details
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
}

export { resolveOAuthErrorTarget };
