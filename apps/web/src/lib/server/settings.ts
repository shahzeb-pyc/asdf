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
  postingDefaultsFromRow,
  WorkspacePostingSettingsSchema,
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
 * Per-workspace posting defaults (spec 357) — one setting row per
 * WORKSPACE (caption start + first comment with image pool).
 * Editing inside one workspace never affects another; a workspace
 * with no row gets all-off (blank start, no copy from the old
 * account-level model).
 */
export interface PostingSettingsResult extends PostingDefaults {
  /** The workspace being edited — the Posting tab names it. */
  workspaceName: string;
}

export interface GetPostingSettingsInput {
  /** Verified session (null when there is no/invalid cookie). */
  session: SessionPayload | null;
  subdomain: string;
  /** Test double / Supabase client; production passes none (admin client). */
  dbClient?: DatabaseClient | SupabaseClient<Database> | undefined;
}

type PostingSettingsClient = SupabaseClient;

/** Resolve + authorise the workspace named by the subdomain. The
 *  owner check is skipped only for admins (matching the workspace
 *  resolver); everyone else must own the workspace. */
async function resolvePostingWorkspace(
  supabase: PostingSettingsClient,
  session: SessionPayload,
  subdomain: string
): Promise<{ id: string; name: string }> {
  let query = supabase
    .from('workspaces')
    .select('id, name')
    .eq('subdomain', subdomain);
  if (session.role !== 'admin') {
    query = query.eq('owner_id', session.userId);
  }
  const { data, error } = await query.maybeSingle();
  if (error) {
    console.error('[Posting Settings API] Workspace lookup failed:', error);
    throw httpError(500, 'Failed to retrieve posting settings');
  }
  if (!data?.id) {
    throw httpError(404, 'Workspace not found');
  }
  return { id: data.id as string, name: (data.name as string) ?? subdomain };
}

async function postingSettingsClient(
  input: GetPostingSettingsInput,
  session: SessionPayload
): Promise<PostingSettingsClient> {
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
  return supabase;
}

export async function getPostingSettings(
  input: GetPostingSettingsInput
): Promise<PostingSettingsResult> {
  const session = requireSession(input.session);

  // Audit S1: live session validation — suspension and password
  // changes take effect immediately.
  const { validateSessionActive } = await import('@/lib/auth/session');
  if (!(await validateSessionActive(session))) {
    throw sessionExpiredError();
  }

  const supabase = await postingSettingsClient(input, session);

  try {
    const workspace = await resolvePostingWorkspace(
      supabase,
      session,
      input.subdomain
    );
    const { data, error } = await supabase
      .from('workspace_posting_settings')
      .select(
        'workspace_id, caption_start_enabled, caption_start_texts, first_comment_enabled, first_comment_texts, first_comment_images, created_at, updated_at'
      )
      .eq('workspace_id', workspace.id)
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

    if (!data) return { ...POSTING_DEFAULTS_OFF, workspaceName: workspace.name };

    // Fail loud on a corrupt stored row — never silently all-off.
    const row = WorkspacePostingSettingsSchema.safeParse(data);
    if (!row.success) {
      console.error(
        '[Posting Settings API] Stored posting settings row is corrupt:',
        row.error
      );
      throw httpError(500, 'Failed to retrieve posting settings');
    }
    return {
      ...PostingDefaultsSchema.parse(postingDefaultsFromRow(row.data)),
      workspaceName: workspace.name,
    };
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
  /** The setting values, as sent by the client. */
  values: SavePostingSettingsRequest;
  /** Test double / Supabase client; production passes none (admin client). */
  dbClient?: DatabaseClient | SupabaseClient<Database> | undefined;
}

export async function savePostingSettings(
  input: SavePostingSettingsInput
): Promise<PostingSettingsResult> {
  const session = requireSession(input.session);

  // Audit S1: live session validation — suspension and password
  // changes take effect immediately.
  const { validateSessionActive } = await import('@/lib/auth/session');
  if (!(await validateSessionActive(session))) {
    throw sessionExpiredError();
  }

  const supabase = await postingSettingsClient(input, session);

  // The server never trusts the client input alone — the body is
  // re-parsed here, and the route already parsed it too.
  const values = SavePostingSettingsRequestSchema.parse(input.values);

  try {
    const workspace = await resolvePostingWorkspace(
      supabase,
      session,
      input.subdomain
    );

    // Pool validation (spec 357): every selected image must exist
    // in THIS workspace's Media Library and be an image. Stored
    // URLs are snapshots read from the library row — client-sent
    // URLs are never stored as-is. Any unknown, foreign, or
    // non-image id fails the whole save loud (400), never a silent
    // drop.
    const poolIds = values.firstCommentImages.map((image) => image.mediaItemId);
    let storedImages: Array<{
      media_item_id: string;
      url: string;
      thumbnail_url: string | null;
    }> = [];
    if (poolIds.length > 0) {
      // Spec 359: pools hold up to 3,000 images. One .in() with
      // 3,000 UUIDs is a ~111 KB URL and the response would truncate
      // at PostgREST's 1,000-row cap, failing valid saves. Validate
      // in chunks; any chunk error fails the whole save loud.
      const byId = new Map<string, Record<string, unknown>>();
      const CHUNK = 200;
      for (let start = 0; start < poolIds.length; start += CHUNK) {
        const { data: mediaRows, error: mediaError } = await supabase
          .from('media_items')
          .select('id, url, thumbnail_url, media_type')
          .eq('workspace_id', workspace.id)
          .in('id', poolIds.slice(start, start + CHUNK));
        if (mediaError) {
          console.error(
            '[Posting Settings API] Failed to validate comment images:',
            mediaError
          );
          throw httpError(500, 'Failed to save posting settings');
        }
        for (const row of (mediaRows ?? []) as Array<
          Record<string, unknown>
        >) {
          byId.set(row.id as string, row);
        }
      }
      storedImages = poolIds.map((id) => {
        const row = byId.get(id);
        if (!row || row.media_type !== 'image') {
          throw httpError(
            400,
            'One of the selected comment images is not an image in this workspace.'
          );
        }
        return {
          media_item_id: id,
          url: row.url as string,
          thumbnail_url: (row.thumbnail_url as string | null) ?? null,
        };
      });
    }

    const { error } = await supabase.from('workspace_posting_settings').upsert(
      {
        workspace_id: workspace.id,
        caption_start_enabled: values.captionStartEnabled,
        caption_start_texts: values.captionStartTexts,
        first_comment_enabled: values.firstCommentEnabled,
        first_comment_texts: values.firstCommentTexts,
        first_comment_images: storedImages,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'workspace_id' }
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

    return {
      ...values,
      firstCommentImages: storedImages.map((image) => ({
        mediaItemId: image.media_item_id,
        url: image.url,
        thumbnailUrl: image.thumbnail_url,
      })),
      workspaceName: workspace.name,
    };
  } catch (err) {
    if (isApiError(err)) throw err;
    console.error('[Posting Settings API] Unhandled PUT exception:', err);
    throw httpError(500, 'Failed to save posting settings');
  }
}
