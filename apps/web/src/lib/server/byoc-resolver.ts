import { decryptToken, getTokenEncryptionKey, type DatabaseClient, type SessionPayload } from '@fbuploadpro/contracts';
import { isLegacyClient, getRouteSupabase } from '@/lib/route-auth';
import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveTenantWorkspaceId, resolveWorkspaceIdFromSession } from './workspace-resolver';
import { getCredentials } from './platform-credentials';

/** Which Facebook app a connect flow runs against (spec 313). */
export type FacebookAppSource = 'byoc' | 'global';

export interface ResolvedFacebookAppCredentials {
  ok: true;
  workspaceId: string;
  fbAppId: string;
  decryptedAppSecret: string;
  /** 'byoc' — the workspace's own app; 'global' — the Vinsmoke Media app. */
  source: FacebookAppSource;
}

export interface UnresolvedBYOCCredentials {
  ok: false;
  error: 'WORKSPACE_NOT_FOUND' | 'BYOC_NOT_CONFIGURED';
  message: string;
  status: 404 | 422;
}

export type ResolveBYOCResult = ResolvedFacebookAppCredentials | UnresolvedBYOCCredentials;

/**
 * The global Facebook app (Vinsmoke Media, spec 313) from env, read at
 * call time so tests can set/unset it. Returns null when either value
 * is missing — the caller treats that as "no global app available",
 * never as a half-configured app. Values are never logged.
 */
export function resolveGlobalFacebookAppCredentials(): {
  appId: string;
  appSecret: string;
} | null {
  const appId = process.env.FACEBOOK_APP_ID?.trim();
  const appSecret = process.env.FACEBOOK_APP_SECRET?.trim();
  if (!appId || !appSecret) {
    return null;
  }
  return { appId, appSecret };
}

/**
 * Resolves Facebook app credentials for the specified workspace.
 * Strictly checks that the workspace matches both `subdomain` and
 * `owner_id = userId`.
 *
 * Resolution order (spec 313): the workspace's own BYOC app first —
 * its `facebook` row from `platform_credentials`, secret decrypted
 * in-memory using `TOKEN_ENCRYPTION_KEY`. When the workspace has no
 * BYOC app configured, the global Vinsmoke Media app from
 * `FACEBOOK_APP_ID` / `FACEBOOK_APP_SECRET` env. When neither exists,
 * `BYOC_NOT_CONFIGURED`.
 *
 * A present-but-undecryptable BYOC secret fails exactly as before
 * (`BYOC_NOT_CONFIGURED`) with no silent fall-through to global —
 * a broken BYOC config must surface, not be masked.
 */
export async function resolveWorkspaceFacebookCredentials(
  client: DatabaseClient | SupabaseClient | null | undefined,
  subdomain: string,
  userId: string,
  role?: string,
  // S3: the caller's verified session, when it holds one. The direct
  // connect flows thread it so the workspace id can come from the
  // token claim; the magic flows have no session by design and leave
  // it unset, keeping the DB lookup.
  session?: SessionPayload | null
): Promise<ResolveBYOCResult> {
  // S3: claim path when a verified session is threaded through,
  // DB fallback (same call as before) when there is none.
  const workspaceId = session
    ? await resolveWorkspaceIdFromSession(session, subdomain, client, role)
    : await resolveTenantWorkspaceId(client, subdomain, userId, role);
  if (!workspaceId) {
    return {
      ok: false,
      error: 'WORKSPACE_NOT_FOUND',
      message: 'Workspace not found',
      status: 404,
    };
  }

  const notConfigured: UnresolvedBYOCCredentials = {
    ok: false,
    error: 'BYOC_NOT_CONFIGURED',
    message: 'No Facebook app is available for this workspace.',
    status: 422,
  };

  if (!isLegacyClient(client ?? undefined) && !getRouteSupabase(client ?? undefined)) {
    return {
      ok: false,
      error: 'BYOC_NOT_CONFIGURED',
      message: 'Database service unavailable',
      status: 422,
    };
  }

  try {
    const creds = await getCredentials(workspaceId, 'facebook', client ?? undefined);

    if (creds?.clientId && creds?.encryptedClientSecret) {
      const decryptedAppSecret = await decryptToken(creds.encryptedClientSecret, getTokenEncryptionKey());
      return {
        ok: true,
        workspaceId,
        fbAppId: creds.clientId,
        decryptedAppSecret,
        source: 'byoc',
      };
    }
  } catch (err) {
    console.warn('[BYOC Resolver] Failed to resolve Facebook credentials:', err);
    return notConfigured;
  }

  // No BYOC app configured: fall back to the global app (spec 313).
  const global = resolveGlobalFacebookAppCredentials();
  if (global) {
    return {
      ok: true,
      workspaceId,
      fbAppId: global.appId,
      decryptedAppSecret: global.appSecret,
      source: 'global',
    };
  }

  return notConfigured;
}
