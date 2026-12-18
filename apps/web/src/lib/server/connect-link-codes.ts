/**
 * Connect-link short codes (spec 326) — server-side store access.
 *
 * A connect link carries a 20-char crypto-random code (120 bits,
 * base64url); only its SHA-256 hash is stored in `connect_link_codes`,
 * so a database read never yields a usable bearer link. Issuance and
 * reference stamping go through the migration's RPCs
 * (`issue_connect_link_codes`, `stamp_social_account_external_reference`)
 * so replace-revokes-previous and latest-connect-wins are atomic in
 * the database, not best-effort sequences in app code. Both the
 * Supabase (production) and legacy SQL client paths call the same
 * RPCs — one data model, one set of semantics.
 *
 * Every failure here throws: a code that could not be stored must
 * never be handed out as a link, and a lookup that could not run must
 * never read as "unknown code" (which would send the user into a
 * regenerate loop for an outage a fresh link cannot fix).
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  ConnectLinkCodeRowSchema,
  IssueConnectLinkCodeInputSchema,
  IssueConnectLinkCodeResultSchema,
  type ConnectLinkCodeRow,
  type Database,
  type DatabaseClient,
  type IssueConnectLinkCodeInput,
  type Platform,
} from '@fbuploadpro/contracts';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAdminClient } from '@/lib/auth/clients';
import { isLegacyClient } from '@/lib/route-auth';

export type ConnectLinkDbClient =
  | DatabaseClient
  | SupabaseClient<Database>
  | SupabaseClient
  | null
  | undefined;

/** 15 random bytes → 20 base64url chars (120 bits of entropy). */
export function generateConnectLinkCode(): string {
  return randomBytes(15).toString('base64url');
}

export function hashConnectLinkCode(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}

/**
 * Shape gate for the forwarder: a short code is URL-safe with no dot.
 * Legacy signed tokens always contain a dot (`payload.signature`), so
 * the two forms can never be confused. The length band leaves room to
 * lengthen codes later without a flag day.
 */
export function isConnectLinkCodeShape(value: string): boolean {
  return /^[A-Za-z0-9_-]{16,64}$/.test(value);
}

function resolveSupabase(client: ConnectLinkDbClient): SupabaseClient {
  // Bare SupabaseClient (the ADU hub-stats pattern): the contracts
  // Database type carries no Relationships metadata, so a
  // Database-typed client rejects these RPC args at compile time
  // even though the functions exist in the DB. The RPC payloads are
  // validated through the contracts schemas before/after the call.
  const supabase =
    client && 'from' in client
      ? (client as SupabaseClient)
      : getSupabaseAdminClient();
  if (!supabase) {
    throw new Error('Database service unavailable for connect link codes');
  }
  return supabase;
}

function resolveLegacy(client: ConnectLinkDbClient): DatabaseClient | null {
  return isLegacyClient(client ?? undefined)
    ? (client as DatabaseClient)
    : null;
}

export interface IssueConnectLinkCodesArgs {
  workspaceId: string;
  tenantSubdomain: string;
  userId: string;
  platform: Platform;
  codes: IssueConnectLinkCodeInput[];
}

/**
 * Issues 1..500 codes atomically. For reference codes the RPC revokes
 * the previous active code for the same (workspace, platform,
 * reference) in the same transaction and reports that revocation count
 * per code (spec 340). Returns issued rows in input order; throws on
 * any failure (nothing is issued).
 */
export async function issueConnectLinkCodes(
  client: ConnectLinkDbClient,
  args: IssueConnectLinkCodesArgs
): Promise<
  Array<{ id: string; externalReference: string | null; revokedCount: number }>
> {
  const codes = args.codes.map((code) =>
    IssueConnectLinkCodeInputSchema.parse(code)
  );
  if (codes.length < 1 || codes.length > 500) {
    throw new Error(
      `issueConnectLinkCodes requires 1..500 codes (got ${codes.length})`
    );
  }

  let rawRows: unknown;
  const legacy = resolveLegacy(client);
  if (legacy) {
    rawRows = await legacy.query(
      'SELECT id, external_reference, revoked_count FROM public.issue_connect_link_codes($1, $2, $3, $4::public.platform, $5::jsonb)',
      [
        args.workspaceId,
        args.tenantSubdomain,
        args.userId,
        args.platform,
        JSON.stringify(codes),
      ]
    );
  } else {
    const supabase = resolveSupabase(client);
    const { data, error } = await supabase.rpc('issue_connect_link_codes', {
      p_workspace_id: args.workspaceId,
      p_tenant_subdomain: args.tenantSubdomain,
      p_user_id: args.userId,
      p_platform: args.platform,
      p_codes: codes,
    });
    if (error) {
      throw new Error(`Failed to issue connect link codes: ${error.message}`);
    }
    rawRows = data ?? [];
  }

  if (!Array.isArray(rawRows) || rawRows.length !== codes.length) {
    throw new Error(
      `Failed to issue connect link codes: expected ${codes.length} rows, got ${
        Array.isArray(rawRows) ? rawRows.length : 'none'
      }`
    );
  }
  return rawRows.map((rawRow, index) => {
    const parsed = IssueConnectLinkCodeResultSchema.safeParse(rawRow);
    if (!parsed.success) {
      throw new Error(
        'Failed to issue connect link codes: malformed issuance result',
        { cause: parsed.error }
      );
    }
    const row = parsed.data;
    const expectedReference = codes[index]?.external_reference ?? null;
    if (
      row.external_reference !== expectedReference ||
      (expectedReference === null && row.revoked_count !== 0)
    ) {
      throw new Error(
        'Failed to issue connect link codes: issued rows do not match the requested references'
      );
    }
    return {
      id: row.id,
      externalReference: row.external_reference,
      revokedCount: row.revoked_count,
    };
  });
}

export type ConnectLinkCodeLookup =
  | { status: 'found'; row: ConnectLinkCodeRow }
  | { status: 'not_found' };

const CONNECT_LINK_CODE_COLUMNS =
  'id, code_hash, workspace_id, tenant_subdomain, user_id, platform, external_reference, expected_fb_account_id, expected_display_name, expires_at, revoked_at, created_at, updated_at';

/**
 * Looks a code up by hash (exact match, one row). Unknown code →
 * `not_found` (the forwarder then tries the legacy signed-token
 * fallback). A database error throws — it is never disguised as an
 * unknown code.
 */
export async function lookupConnectLinkCode(
  client: ConnectLinkDbClient,
  code: string,
  platform: Platform
): Promise<ConnectLinkCodeLookup> {
  const codeHash = hashConnectLinkCode(code);
  let raw: unknown;
  const legacy = resolveLegacy(client);
  if (legacy) {
    const rows = await legacy.query(
      `SELECT ${CONNECT_LINK_CODE_COLUMNS} FROM public.connect_link_codes WHERE code_hash = $1 AND platform = $2::public.platform LIMIT 1`,
      [codeHash, platform]
    );
    raw = Array.isArray(rows) ? rows[0] : undefined;
  } else {
    const supabase = resolveSupabase(client);
    const { data, error } = await supabase
      .from('connect_link_codes')
      .select(CONNECT_LINK_CODE_COLUMNS)
      .eq('code_hash', codeHash)
      .eq('platform', platform)
      .maybeSingle();
    if (error) {
      throw new Error(`Failed to look up connect link code: ${error.message}`);
    }
    raw = data ?? undefined;
  }
  if (!raw) return { status: 'not_found' };
  // Runtime validation at the boundary: a malformed stored row fails
  // loud here instead of routing a connect to a wrong workspace.
  return { status: 'found', row: ConnectLinkCodeRowSchema.parse(raw) };
}

export interface StampExternalReferenceArgs {
  workspaceId: string;
  platform: Platform;
  accountId: string;
  externalReference: string;
}

/**
 * Stamps the reference on the connected account, atomically moving it
 * from any previous holder in the workspace (latest connect wins).
 * Throws on failure — the caller surfaces the save-error page rather
 * than a clean success with a lost stamp.
 */
export async function stampExternalReference(
  client: ConnectLinkDbClient,
  args: StampExternalReferenceArgs
): Promise<void> {
  const legacy = resolveLegacy(client);
  if (legacy) {
    const rows = await legacy.query<{ stamped: boolean }>(
      'SELECT public.stamp_social_account_external_reference($1, $2::public.platform, $3, $4) AS stamped',
      [args.workspaceId, args.platform, args.accountId, args.externalReference]
    );
    if (!rows[0]?.stamped) {
      throw new Error('Failed to stamp external reference: no result');
    }
    return;
  }
  const supabase = resolveSupabase(client);
  const { data, error } = await supabase.rpc(
    'stamp_social_account_external_reference',
    {
      p_workspace_id: args.workspaceId,
      p_platform: args.platform,
      p_account_id: args.accountId,
      p_external_reference: args.externalReference,
    }
  );
  if (error) {
    throw new Error(`Failed to stamp external reference: ${error.message}`);
  }
  if (data !== true) {
    throw new Error('Failed to stamp external reference: no result');
  }
}
