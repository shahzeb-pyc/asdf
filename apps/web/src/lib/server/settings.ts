/**
 * Server-side BYOC + platform-credentials + workspaces-list settings
 * data functions (spec 286 slices 1–3).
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
  POSTING_DEFAULTS_OFF,
  PostingDefaultsSchema,
  SavePostingSettingsRequestSchema,
  type DatabaseClient,
  type Database,
  type PostingDefaults,
  type SavePostingSettingsRequest,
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
import {
  ListWorkspacesResponseSchema,
  type ListWorkspacesResponse,
} from '@/lib/api/schemas/workspaces';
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

export interface ListWorkspacesInput {
  /** Verified session (null when there is no/invalid cookie). */
  session: SessionPayload | null;
  /** Test double / Supabase client; production passes none (admin client). */
  dbClient?: DatabaseClient | SupabaseClient<Database> | undefined;
}

export async function listWorkspaces(
  input: ListWorkspacesInput
): Promise<ListWorkspacesResponse> {
  const session = requireSession(input.session);

  // Audit S1: live session validation — suspension and password
  // changes take effect immediately.
  const { validateSessionActive } = await import('@/lib/auth/session');
  if (!(await validateSessionActive(session))) {
    throw sessionExpiredError();
  }

  // Unparameterized client, as in accounts.ts: the typed
  // `SupabaseClient<Database>` infers the select-string columns and
  // resolves these workspaces rows to `never`, while the route's own
  // read uses the untyped client — same query, same `as string` casts.
  const supabase = (input.dbClient ?? getSupabaseAdminClient()) as
    | SupabaseClient
    | null;
  if (!supabase) {
    throw httpError(503, 'Database service unavailable');
  }

  try {
    const { data: workspaces, error } = await supabase
      .from('workspaces')
      .select('id, owner_id, name, subdomain, created_at, updated_at')
      .eq('owner_id', session.userId)
      .order('created_at', { ascending: true });

    if (error) {
      console.error('[Workspaces API] Failed to fetch workspaces:', error);
      throw httpError(500, error.message || 'Failed to fetch workspaces');
    }

    const rows = (workspaces || []).map((w) => ({
      id: w.id as string,
      ownerId: w.owner_id as string,
      name: w.name as string,
      subdomain: w.subdomain as string,
      createdAt: w.created_at as string | undefined,
      updatedAt: w.updated_at as string | undefined,
    }));

    // Spec 305: the list is alphabetical by name, not creation order.
    // PostgREST `.order('name')` is plain lexicographic ("Copyright 10"
    // before "Copyright 9"), so the sort happens here, case-insensitive
    // and numeric-aware. The rows arrive in creation order and
    // `Array.prototype.sort` is stable, so equal names keep creation
    // order. The DB query above is unchanged on purpose.
    const sorted = [...rows].sort((a, b) =>
      a.name.localeCompare(b.name, 'en', { numeric: true, sensitivity: 'base' })
    );

    // The route returned this payload unparsed; the data function parses
    // it so the server-component caller is guaranteed the shape the page
    // validates against (fetchServerFirst does not validate serverFn output).
    return ListWorkspacesResponseSchema.parse({ workspaces: sorted });
  } catch (err) {
    // ApiErrors carry the route's own status (e.g. 500 query failure);
    // anything else is the route's 500 'Failed to retrieve workspaces',
    // exactly as before.
    if (isApiError(err)) throw err;
    console.error('[Workspaces API] Unhandled GET exception:', err);
    throw httpError(500, 'Failed to retrieve workspaces');
  }
}

/**
 * Global posting defaults (spec 301) — one setting per user account,
 * the same across ALL their workspaces. Keyed by the session user id,
 * never by workspace: the second workspace of the same account reads
 * the same values, and a second user never sees another user's row.
 * A user with no row gets all-off.
 */
export interface GetPostingSettingsInput {
  /** Verified session (null when there is no/invalid cookie). */
  session: SessionPayload | null;
  subdomain: string;
  /** Test double / Supabase client; production passes none (admin client). */
  dbClient?: DatabaseClient | SupabaseClient<Database> | undefined;
}

export async function getPostingSettings(
  input: GetPostingSettingsInput
): Promise<PostingDefaults> {
  const session = requireSession(input.session);

  // Audit S1: live session validation — suspension and password
  // changes take effect immediately.
  const { validateSessionActive } = await import('@/lib/auth/session');
  if (!(await validateSessionActive(session))) {
    throw sessionExpiredError();
  }

  const access = canAccessTenant(session, input.subdomain);
  if (!access.allowed) {
    throw httpError(403, 'Forbidden');
  }

  // Unparameterized client, as in listWorkspaces above: the typed
  // SupabaseClient<Database> infers the select-string columns and
  // resolves these rows to never.
  const supabase = (input.dbClient ?? getSupabaseAdminClient()) as
    | SupabaseClient
    | null;
  if (!supabase) {
    throw httpError(503, 'Database service unavailable');
  }

  try {
    const { data, error } = await supabase
      .from('user_posting_settings')
      .select(
        'caption_start_enabled, caption_start_text, global_first_comment_enabled, global_first_comment_text'
      )
      .eq('user_id', session.userId)
      .maybeSingle();

    if (error) {
      console.error(
        '[Posting Settings API] Failed to fetch posting settings:',
        error
      );
      throw httpError(
        500,
        error.message || 'Failed to retrieve posting settings'
      );
    }

    if (!data) return POSTING_DEFAULTS_OFF;

    return PostingDefaultsSchema.parse({
      captionStartEnabled: data.caption_start_enabled as boolean,
      captionStartText: data.caption_start_text as string,
      globalFirstCommentEnabled: data.global_first_comment_enabled as boolean,
      globalFirstCommentText: data.global_first_comment_text as string,
    });
  } catch (err) {
    if (isApiError(err)) throw err;
    console.error('[Posting Settings API] Unhandled GET exception:', err);
    throw httpError(500, 'Failed to retrieve posting settings');
  }
}

export interface SavePostingSettingsInput {
  /** Verified session (null when there is no/invalid cookie). */
  session: SessionPayload | null;
  subdomain: string;
  /** The four values, as sent by the client. */
  values: SavePostingSettingsRequest;
  /** Test double / Supabase client; production passes none (admin client). */
  dbClient?: DatabaseClient | SupabaseClient<Database> | undefined;
}

export async function savePostingSettings(
  input: SavePostingSettingsInput
): Promise<PostingDefaults> {
  const session = requireSession(input.session);

  // Audit S1: live session validation — suspension and password
  // changes take effect immediately.
  const { validateSessionActive } = await import('@/lib/auth/session');
  if (!(await validateSessionActive(session))) {
    throw sessionExpiredError();
  }

  const access = canAccessTenant(session, input.subdomain);
  if (!access.allowed) {
    throw httpError(403, 'Forbidden');
  }

  // The server never trusts the client input alone — the body is
  // re-parsed here, and the route already parsed it too.
  const values = SavePostingSettingsRequestSchema.parse(input.values);

  // Unparameterized client, as in getPostingSettings above.
  const supabase = (input.dbClient ?? getSupabaseAdminClient()) as
    | SupabaseClient
    | null;
  if (!supabase) {
    throw httpError(503, 'Database service unavailable');
  }

  try {
    const { error } = await supabase.from('user_posting_settings').upsert(
      {
        user_id: session.userId,
        caption_start_enabled: values.captionStartEnabled,
        caption_start_text: values.captionStartText,
        global_first_comment_enabled: values.globalFirstCommentEnabled,
        global_first_comment_text: values.globalFirstCommentText,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id' }
    );

    if (error) {
      console.error(
        '[Posting Settings API] Failed to save posting settings:',
        error
      );
      throw httpError(
        500,
        error.message || 'Failed to save posting settings'
      );
    }

    return { ...values };
  } catch (err) {
    if (isApiError(err)) throw err;
    console.error('[Posting Settings API] Unhandled PUT exception:', err);
    throw httpError(500, 'Failed to save posting settings');
  }
}
