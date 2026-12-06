/**
 * Server-side BYOC + platform-credentials settings data functions
 * (spec 286 slices 1–2).
 *
 * The BYOC read moved here from
 * `app/api/tenant/[subdomain]/settings/byoc/route.ts` so server
 * components can load it directly instead of looping back through
 * the worker's own public host (Cloudflare 522 — the loopback
 * self-fetch `serverApiFetch` performed). The API routes delegate to
 * the data functions below, so the routes and the pages can never
 * drift apart.
 */
import {
  canAccessTenant,
  decryptToken,
  getTokenEncryptionKey,
  type DatabaseClient,
  type Database,
  type SessionPayload,
} from '@fbuploadpro/contracts';
import { getSupabaseAdminClient } from '@/lib/auth/clients';
import { resolveWorkspaceIdFromSession } from '@/lib/server/workspace-resolver';
import {
  getCredentials,
  toSecretHint,
} from '@/lib/server/platform-credentials';
import { httpError, requireSession } from '@/lib/server/tenant-session';
import { isApiError, sessionExpiredError } from '@/lib/api/errors';
import {
  ByocSettingsResponseSchema,
  PlatformCredentialsResponseSchema,
  type ByocSettingsResponse,
  type PlatformCredentialsResponse,
} from '@/lib/api/schemas/settings';
import type { SupabaseClient } from '@supabase/supabase-js';

export interface GetByocSettingsInput {
  /** Verified session (null when there is no/invalid cookie). */
  session: SessionPayload | null;
  subdomain: string;
  /** Test double / Supabase client; production passes none (admin client). */
  dbClient?: DatabaseClient | SupabaseClient<Database> | undefined;
}

export async function getByocSettings(
  input: GetByocSettingsInput
): Promise<ByocSettingsResponse> {
  const session = requireSession(input.session);
  const { subdomain } = input;

  // Audit S1: live session validation — suspension and password
  // changes take effect immediately, including on secret reveal.
  const { validateSessionActive } = await import('@/lib/auth/session');
  if (!(await validateSessionActive(session))) {
    throw sessionExpiredError();
  }

  const access = canAccessTenant(session, subdomain);
  if (!access.allowed) {
    throw httpError(403, 'Forbidden');
  }

  const supabase = (input.dbClient ?? getSupabaseAdminClient()) as
    | SupabaseClient<Database>
    | null;
  if (!supabase) {
    throw httpError(503, 'Database service unavailable');
  }

  try {
    const workspaceId = await resolveWorkspaceIdFromSession(
      session,
      subdomain,
      supabase
    );
    if (!workspaceId) {
      throw httpError(404, 'Workspace not found');
    }

    const byoc = await getCredentials(workspaceId, 'facebook', supabase);

    // Spec 139 N3: the settings GET never carries the secret itself —
    // only a masked hint (bullets + last four). The full value is
    // disclosed solely by the reveal action (POST …/settings/byoc/reveal).
    let secretHint: string | null = null;
    if (byoc?.encryptedClientSecret) {
      try {
        secretHint = toSecretHint(
          await decryptToken(
            byoc.encryptedClientSecret,
            getTokenEncryptionKey()
          )
        );
      } catch (err) {
        console.error(
          '[BYOC Settings API] Failed to decrypt app secret for settings hint:',
          err
        );
      }
    }

    // The route returned this payload unparsed; the data function parses
    // it so the server-component caller is guaranteed the shape the page
    // validates against (fetchServerFirst does not validate serverFn output).
    return ByocSettingsResponseSchema.parse({
      workspaceId,
      subdomain,
      fbAppId: byoc?.clientId || '',
      fbAppSecretHint: secretHint,
      hasSecret: Boolean(byoc?.encryptedClientSecret),
      status: byoc?.status || 'unverified',
      lastTestedAt: byoc?.lastTestedAt || null,
      fbAppName: byoc?.appName ?? null,
      connectedAt: byoc?.createdAt || byoc?.updatedAt || null,
    });
  } catch (err) {
    // ApiErrors carry the route's own status (e.g. 404 Workspace not
    // found); anything else is the route's 500 'Failed to retrieve
    // BYOC settings', exactly as before.
    if (isApiError(err)) throw err;
    console.error('[BYOC Settings API] Unhandled GET exception:', err);
    throw httpError(500, 'Failed to retrieve BYOC settings');
  }
}

export interface GetPlatformCredentialsInput {
  /** Verified session (null when there is no/invalid cookie). */
  session: SessionPayload | null;
  subdomain: string;
  /** 'instagram' or 'threads' — anything else answers 400, as the route did. */
  platform: string;
  /** Test double / Supabase client; production passes none (admin client). */
  dbClient?: DatabaseClient | SupabaseClient<Database> | undefined;
}

export async function getPlatformCredentials(
  input: GetPlatformCredentialsInput
): Promise<PlatformCredentialsResponse> {
  const session = requireSession(input.session);
  const { subdomain, platform } = input;

  // Audit S1: live session validation — suspension and password
  // changes take effect immediately, including on secret reveal.
  const { validateSessionActive } = await import('@/lib/auth/session');
  if (!(await validateSessionActive(session))) {
    throw sessionExpiredError();
  }

  const access = canAccessTenant(session, subdomain);
  if (!access.allowed) {
    throw httpError(403, 'Forbidden');
  }

  // The route answered 400 for any platform that is not Instagram or
  // Threads (Facebook keeps its own route; youtube, x, and tiktok
  // never store app details here).
  if (platform !== 'instagram' && platform !== 'threads') {
    throw httpError(
      400,
      'App details can only be added for Instagram and Threads here.'
    );
  }

  const supabase = (input.dbClient ?? getSupabaseAdminClient()) as
    | SupabaseClient<Database>
    | null;
  if (!supabase) {
    throw httpError(503, 'Database service unavailable');
  }

  try {
    const workspaceId = await resolveWorkspaceIdFromSession(
      session,
      subdomain,
      supabase
    );
    if (!workspaceId) {
      throw httpError(404, 'Workspace not found');
    }

    const credentials = await getCredentials(workspaceId, platform, supabase);

    // Spec 139 N3: the settings GET never carries the secret itself —
    // only a masked hint (bullets + last four). The full value is
    // disclosed solely by the reveal action (POST
    // …/settings/platform-credentials/[platform]/reveal).
    let secretHint: string | null = null;
    if (credentials?.encryptedClientSecret) {
      try {
        secretHint = toSecretHint(
          await decryptToken(
            credentials.encryptedClientSecret,
            getTokenEncryptionKey()
          )
        );
      } catch (err) {
        console.error(
          '[Platform Credentials API] Failed to decrypt app secret for settings hint:',
          err
        );
      }
    }

    // The route returned this payload unparsed; the data function parses
    // it so the server-component caller is guaranteed the shape the page
    // validates against (fetchServerFirst does not validate serverFn output).
    return PlatformCredentialsResponseSchema.parse({
      workspaceId,
      subdomain,
      platform,
      appId: credentials?.clientId || '',
      secretHint,
      hasSecret: Boolean(credentials?.encryptedClientSecret),
      status: credentials?.status || 'unverified',
      lastTestedAt: credentials?.lastTestedAt || null,
      connectedAt: credentials?.createdAt || credentials?.updatedAt || null,
      // Instagram Unified Login only: the Configuration ID is an
      // identifier, not a secret, so it travels in the GET like the
      // App ID. Other platforms omit it (null).
      configId: credentials?.configId ?? null,
      appName: credentials?.appName ?? null,
    });
  } catch (err) {
    // ApiErrors carry the route's own status (e.g. 404 Workspace not
    // found); anything else is the route's 500 'Failed to retrieve
    // app details', exactly as before.
    if (isApiError(err)) throw err;
    console.error('[Platform Credentials API] Unhandled GET exception:', err);
    throw httpError(500, 'Failed to retrieve app details');
  }
}
