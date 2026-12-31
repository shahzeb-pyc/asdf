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
  encryptionKey: string,
  prefetchedTokenMap?: Map<string, string> | null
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

    const tokenMap =
      prefetchedTokenMap ?? (await fetchGraphPageTokenMap(longAccessToken));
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
  matchedExisting: boolean,
  rootDomain?: string,
  appUrl?: string
): NextResponse {
  // Spec 365: a reconnect matched to the existing account by page
  // overlap (app-scoped id changed across Meta apps) is a refresh of
  // that account, not a mismatch — even though the id differs from
  // the expected one.
  const isReconnectMismatch = Boolean(
    !matchedExisting &&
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


// ---------------------------------------------------------------------------
// Spec 365: reconnect matching across Meta apps
// ---------------------------------------------------------------------------

/**
 * Facebook user ids are app-scoped: reconnecting the same person
 * through a different Meta app (BYOC vs the global bridge) returns a
 * different /me id, so the exact-id upsert created a duplicate
 * account row and left the existing destinations on the dead token.
 * Page ids are stable across apps, and destinations store them as
 * external_destination_id — page overlap is the identity proof.
 *
 * Match only when proven: the expected account (reconnect card /
 * magic link) is among the page-overlap candidates, or exactly one
 * candidate exists and its display name equals the profile name.
 * Anything else — multiple candidates, a name mismatch, no overlap —
 * is no merge (today's behaviour), logged loud by the caller. Name
 * or picture alone never matches.
 */
export interface ReconnectMatchInput {
  exactAccountRowId?: string | null;
  candidateAccountRowIds: string[];
  expectedAccountRowId?: string | null;
  candidateDisplayName?: string | null;
  profileName: string;
}

export function decideReconnectMatch(input: ReconnectMatchInput): {
  matchedAccountRowId: string | null;
  reason: string;
} {
  const candidates = [...new Set(input.candidateAccountRowIds)];
  if (
    input.expectedAccountRowId &&
    input.expectedAccountRowId !== input.exactAccountRowId &&
    candidates.includes(input.expectedAccountRowId)
  ) {
    return {
      matchedAccountRowId: input.expectedAccountRowId,
      reason: 'expected-account-page-overlap',
    };
  }
  if (candidates.length === 1 && candidates[0] !== input.exactAccountRowId) {
    const normalise = (name: string | null | undefined) =>
      (name ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
    if (
      normalise(input.candidateDisplayName) !== '' &&
      normalise(input.candidateDisplayName) === normalise(input.profileName)
    ) {
      return {
        matchedAccountRowId: candidates[0],
        reason: 'single-candidate-name-and-page-overlap',
      };
    }
    return { matchedAccountRowId: null, reason: 'name-mismatch' };
  }
  if (candidates.length > 1) {
    return { matchedAccountRowId: null, reason: 'ambiguous-page-overlap' };
  }
  return { matchedAccountRowId: null, reason: 'no-page-overlap-match' };
}

export interface UpsertConnectedFacebookAccountOptions {
  /** Page ids discovered via /me/accounts; null/empty skips matching. */
  discoveredPageIds?: string[] | null;
  /** App-scoped id the reconnect was started for, when known. */
  expectedFbAccountId?: string | undefined;
}

export async function upsertConnectedFacebookAccount(
  db: DatabaseClient | SupabaseClient | null | undefined,
  userId: string,
  workspaceId: string,
  meProfile: FacebookUserProfileResponse,
  encryptedToken: string,
  expiresAt: Date,
  options?: UpsertConnectedFacebookAccountOptions
): Promise<{
  accountRowId: string | undefined;
  alreadyExisted: boolean;
  wasDisconnected: boolean;
  matchedExisting: boolean;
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
      .select('id, status, metadata, display_name')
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


    // Spec 365: reconnect through a different Meta app returns a
    // different app-scoped id. Match by page overlap (stable page
    // ids) and refresh the existing row instead of duplicating it.
    const discoveredPageIds = options?.discoveredPageIds ?? [];
    if (discoveredPageIds.length > 0) {
      const candidateIds = new Set<string>();
      for (let i = 0; i < discoveredPageIds.length; i += 200) {
        const chunk = discoveredPageIds.slice(i, i + 200);
        for (let from = 0; ; from += 1000) {
          const { data: overlap, error: overlapError } = await supabase
            .from('destinations')
            .select('id, account_id')
            .eq('workspace_id', workspaceId)
            .eq('platform', 'facebook')
            .in('external_destination_id', chunk)
            .order('id')
            .range(from, from + 999);
          if (overlapError) {
            throw new Error(
              `Failed to look up reconnect page overlap: ${overlapError.message}`
            );
          }
          const rows = (overlap ?? []) as Array<{ account_id: string }>;
          for (const row of rows) candidateIds.add(row.account_id);
          if (rows.length < 1000) break;
        }
      }

      type AccountRow = {
        id: string;
        status: string;
        metadata: Record<string, unknown> | null;
        display_name: string | null;
      };
      const loadAccount = async (
        filter: 'id' | 'external_account_id',
        value: string
      ): Promise<AccountRow | null> => {
        const { data, error } = await supabase
          .from('social_accounts')
          .select('id, status, metadata, display_name')
          .eq('workspace_id', workspaceId)
          .eq('platform', 'facebook')
          .eq(filter, value)
          .maybeSingle();
        if (error) {
          throw new Error(
            `Failed to look up reconnect candidate account: ${error.message}`
          );
        }
        return (data as AccountRow | null) ?? null;
      };

      const expectedRow =
        options?.expectedFbAccountId &&
        options.expectedFbAccountId !== meProfile.id
          ? await loadAccount('external_account_id', options.expectedFbAccountId)
          : null;
      const soleCandidateId =
        candidateIds.size === 1 ? [...candidateIds][0] : null;
      const soleCandidateRow =
        soleCandidateId && soleCandidateId !== existing?.id
          ? await loadAccount('id', soleCandidateId)
          : null;
      const decision = decideReconnectMatch({
        exactAccountRowId: existing?.id ?? null,
        candidateAccountRowIds: [...candidateIds],
        expectedAccountRowId: expectedRow?.id ?? null,
        candidateDisplayName: soleCandidateRow?.display_name ?? null,
        profileName: meProfile.name,
      });
      let matchedRow: AccountRow | null = decision.matchedAccountRowId
        ? decision.matchedAccountRowId === expectedRow?.id
          ? expectedRow
          : (soleCandidateRow ??
            (await loadAccount('id', decision.matchedAccountRowId)))
        : null;

      if (!matchedRow && [...candidateIds].some((id) => id !== existing?.id)) {
        console.warn(
          `[FacebookOAuth] Reconnect not matched to existing account (${decision.reason}); proceeding with exact-id save.`
        );
      }

      if (matchedRow && existing && existing.id !== matchedRow.id) {
        // An exact-id shell that owns destinations of its own means
        // the pages are split across two rows — ambiguous, no merge.
        const { data: shellDestinations, error: shellError } = await supabase
          .from('destinations')
          .select('id')
          .eq('workspace_id', workspaceId)
          .eq('platform', 'facebook')
          .eq('account_id', existing.id)
          .limit(1);
        if (shellError) {
          throw new Error(
            `Failed to check duplicate account destinations: ${shellError.message}`
          );
        }
        if ((shellDestinations ?? []).length > 0) {
          console.warn(
            '[FacebookOAuth] Reconnect not matched: exact-id account owns destinations (ambiguous-page-overlap); proceeding with exact-id save.'
          );
          matchedRow = null;
        }
      }

      if (matchedRow) {
        const matchedWasDisconnected = matchedRow.status === 'disconnected';
        const matchedMetadata: Record<string, unknown> = {
          ...(matchedRow.metadata ?? {}),
        };
        if (meProfile.gender != null) matchedMetadata.gender = meProfile.gender;
        if (meProfile.link != null) matchedMetadata.account_link = meProfile.link;
        const { error: matchedUpdateError } = await supabase
          .from('social_accounts')
          .update({
            // Adopt the new app-scoped id unless a duplicate shell
            // still holds it; that case is resolved just below.
            ...(existing ? {} : { external_account_id: meProfile.id }),
            display_name: meProfile.name,
            encrypted_access_token: encryptedToken,
            token_expires_at: expiresAt.toISOString(),
            avatar_url: profilePictureUrl,
            metadata: matchedMetadata,
            status: 'active',
            updated_at: new Date().toISOString(),
          })
          .eq('id', matchedRow.id)
          .eq('workspace_id', workspaceId);
        if (matchedUpdateError) {
          throw new Error(
            `Failed to refresh matched Facebook account: ${matchedUpdateError.message}`
          );
        }
        if (existing && existing.id !== matchedRow.id) {
          const { error: shellDeleteError } = await supabase
            .from('social_accounts')
            .delete()
            .eq('id', existing.id)
            .eq('workspace_id', workspaceId);
          if (shellDeleteError) {
            // The matched account is refreshed and its destinations
            // work; the shell remains for repair. Loud, not silent.
            console.warn(
              `[FacebookOAuth] Matched reconnect refreshed the existing account but duplicate shell removal failed: ${shellDeleteError.message}`
            );
          } else {
            const { error: adoptError } = await supabase
              .from('social_accounts')
              .update({ external_account_id: meProfile.id })
              .eq('id', matchedRow.id)
              .eq('workspace_id', workspaceId);
            if (adoptError) {
              console.warn(
                `[FacebookOAuth] Matched reconnect refreshed the existing account but adopting the new app-scoped id failed: ${adoptError.message}`
              );
            }
          }
        }
        return {
          accountRowId: matchedRow.id,
          alreadyExisted: true,
          wasDisconnected: matchedWasDisconnected,
          matchedExisting: true,
        };
      }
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
    return { accountRowId, alreadyExisted, wasDisconnected, matchedExisting: false };
  }

  if (!legacyDb) {
    return { accountRowId: undefined, alreadyExisted: false, wasDisconnected: false, matchedExisting: false };
  }

  const effectiveDb = legacyDb;
  const existingRows = (await effectiveDb.query(
    "SELECT id, status FROM social_accounts WHERE workspace_id = $1 AND platform = 'facebook' AND external_account_id = $2",
    [workspaceId, meProfile.id]
  )) as Array<{ id: string; status?: string }>;

  // Spec 365: same reconnect matching as the Supabase branch.
  const legacyDiscoveredPageIds = options?.discoveredPageIds ?? [];
  if (legacyDiscoveredPageIds.length > 0) {
    type LegacyAccountRow = {
      id: string;
      status?: string;
      display_name?: string | null;
    };
    const exactRow = (existingRows?.[0] ?? null) as LegacyAccountRow | null;
    const overlapRows = (await effectiveDb.query(
      `SELECT DISTINCT account_id FROM destinations
       WHERE workspace_id = $1 AND platform = 'facebook'
         AND external_destination_id = ANY($2::text[])`,
      [workspaceId, legacyDiscoveredPageIds]
    )) as Array<{ account_id: string }>;
    const candidateIds = [
      ...new Set((overlapRows ?? []).map((row) => row.account_id)),
    ];
    const loadLegacyAccount = async (
      column: 'id' | 'external_account_id',
      value: string
    ): Promise<LegacyAccountRow | null> => {
      const rows = (await effectiveDb.query(
        `SELECT id, status, display_name FROM social_accounts
         WHERE workspace_id = $1 AND platform = 'facebook' AND ${column} = $2`,
        [workspaceId, value]
      )) as LegacyAccountRow[];
      return rows?.[0] ?? null;
    };
    const expectedRow =
      options?.expectedFbAccountId &&
      options.expectedFbAccountId !== meProfile.id
        ? await loadLegacyAccount(
            'external_account_id',
            options.expectedFbAccountId
          )
        : null;
    const soleCandidateId =
      candidateIds.length === 1 ? candidateIds[0] : null;
    const soleCandidateRow =
      soleCandidateId && soleCandidateId !== exactRow?.id
        ? await loadLegacyAccount('id', soleCandidateId)
        : null;
    const decision = decideReconnectMatch({
      exactAccountRowId: exactRow?.id ?? null,
      candidateAccountRowIds: candidateIds,
      expectedAccountRowId: expectedRow?.id ?? null,
      candidateDisplayName: soleCandidateRow?.display_name ?? null,
      profileName: meProfile.name,
    });
    let matchedRow: LegacyAccountRow | null = decision.matchedAccountRowId
      ? decision.matchedAccountRowId === expectedRow?.id
        ? expectedRow
        : (soleCandidateRow ??
          (await loadLegacyAccount('id', decision.matchedAccountRowId)))
      : null;
    if (!matchedRow && candidateIds.some((id) => id !== exactRow?.id)) {
      console.warn(
        `[FacebookOAuth] Reconnect not matched to existing account (${decision.reason}); proceeding with exact-id save.`
      );
    }
    if (matchedRow && exactRow && exactRow.id !== matchedRow.id) {
      const shellDestinations = (await effectiveDb.query(
        `SELECT id FROM destinations
         WHERE workspace_id = $1 AND platform = 'facebook' AND account_id = $2
         LIMIT 1`,
        [workspaceId, exactRow.id]
      )) as Array<{ id: string }>;
      if ((shellDestinations ?? []).length > 0) {
        console.warn(
          '[FacebookOAuth] Reconnect not matched: exact-id account owns destinations (ambiguous-page-overlap); proceeding with exact-id save.'
        );
        matchedRow = null;
      }
    }
    if (matchedRow) {
      const matchedWasDisconnected = matchedRow.status === 'disconnected';
      await effectiveDb.query(
        `UPDATE social_accounts SET
           external_account_id = CASE WHEN $7::boolean THEN external_account_id ELSE $2 END,
           display_name = $3,
           encrypted_access_token = $4,
           token_expires_at = $5,
           avatar_url = $6,
           metadata = metadata || jsonb_strip_nulls(jsonb_build_object('gender', $8::text, 'account_link', $9::text)),
           status = 'active',
           updated_at = now()
         WHERE id = $1 AND workspace_id = $10`,
        [
          matchedRow.id,
          meProfile.id,
          meProfile.name,
          encryptedToken,
          expiresAt,
          profilePictureUrl,
          Boolean(exactRow),
          meProfile.gender ?? null,
          meProfile.link ?? null,
          workspaceId,
        ]
      );
      if (exactRow && exactRow.id !== matchedRow.id) {
        try {
          await effectiveDb.query(
            'DELETE FROM social_accounts WHERE id = $1 AND workspace_id = $2',
            [exactRow.id, workspaceId]
          );
          await effectiveDb.query(
            'UPDATE social_accounts SET external_account_id = $2 WHERE id = $1 AND workspace_id = $3',
            [matchedRow.id, meProfile.id, workspaceId]
          );
        } catch (err) {
          console.warn(
            `[FacebookOAuth] Matched reconnect refreshed the existing account but duplicate shell removal failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
      return {
        accountRowId: matchedRow.id,
        alreadyExisted: true,
        wasDisconnected: matchedWasDisconnected,
        matchedExisting: true,
      };
    }
  }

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
  return { accountRowId, alreadyExisted, wasDisconnected, matchedExisting: false };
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
    let matchedExisting = false;
    // Spec 365: discover the connecting account's pages before the
    // save so a changed app-scoped id can be matched to the existing
    // account by page overlap. Discovery failure is loud and falls
    // back to today's exact-id save; the token map is reused by the
    // page-token refresh so this is still one Graph list call.
    let pageTokenMap: Map<string, string> | null = null;
    try {
      pageTokenMap = await fetchGraphPageTokenMap(longTokenData.access_token);
    } catch (err) {
      console.warn(
        `[FacebookOAuth] Page discovery before save failed — reconnect matching skipped, exact-id save proceeds: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    try {
      ({ accountRowId, alreadyExisted, wasDisconnected, matchedExisting } =
        await upsertConnectedFacebookAccount(
          db,
          userId,
          workspaceId,
          meProfile,
          encryptedToken,
          expiresAt,
          {
            discoveredPageIds: pageTokenMap ? [...pageTokenMap.keys()] : null,
            expectedFbAccountId: statePayload.expectedFbAccountId,
          }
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
        encryptionKey,
        pageTokenMap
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
      matchedExisting,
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
