import { type NextRequest, NextResponse } from 'next/server';
import { createHash, randomBytes } from 'node:crypto';
import {
  canAccessTenant,
  getSessionSecret,
  isMuseKeyFormat,
  museKeyPrefix,
  resolveBrandFromHost,
  verifySessionToken,
  type SessionPayload,
} from '@fbuploadpro/contracts';
import { getSupabaseAdminClient } from '@/lib/auth/clients';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Muse agent keys — Media Library only.
 *
 * Auth order is deliberate and narrow:
 * 1. A valid fbup_session cookie wins, exactly as before.
 * 2. Only when the caller explicitly opts in (media routes) does an
 *    Authorization: Bearer agent key get tried. Every other route
 *    keeps cookie-only auth, so a media-only key can never open
 *    billing, queue, publishing, settings, or any other route.
 * A Bearer key that is unknown, expired, or for a workspace the
 * user does not own is rejected — it never falls through to
 * another user or to an unauthenticated path.
 */

export function generateAgentKey(): string {
  return `fbu_${randomBytes(16).toString('hex')}`;
}

export function hashAgentKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

function parseBearerKey(request: NextRequest): string | null {
  const header = request.headers.get('authorization');
  if (!header) return null;
  // No regex here: the previous /^Bearer\s+(.+)$/ pattern had
  // overlapping quantifiers (\s+ then .+) that Sonar flagged for
  // super-linear backtracking. Splitting on whitespace is exact:
  // exactly two tokens, first "Bearer" (any case), second the key.
  const parts = header.trim().split(/\s+/);
  if (parts.length !== 2) return null;
  const [scheme, candidate] = parts;
  // Length is exactly 2 here, so both tokens are present.
  if (scheme.toLowerCase() !== 'bearer') return null;
  return candidate && isMuseKeyFormat(candidate) ? candidate : null;
}

type SupabaseLike = Pick<SupabaseClient, 'from' | 'rpc'>;

function resolveSupabase(
  dbClient: unknown
): SupabaseLike | null {
  if (
    dbClient &&
    typeof dbClient === 'object' &&
    'from' in dbClient &&
    typeof (dbClient as SupabaseLike).from === 'function'
  ) {
    return dbClient as SupabaseLike;
  }
  return getSupabaseAdminClient() as SupabaseLike | null;
}

interface ResolveAgentKeyRow {
  outcome: string;
  agent_key_id: string | null;
  user_id: string | null;
  email: string | null;
  role: string | null;
  status: string | null;
  brand: string | null;
  last_used_at: string | null;
}

/**
 * `last_used_at` is audit metadata, not auth. It is refreshed at
 * most once per this window per key (spec 332): the old code
 * awaited the UPDATE on every request, so bulk uploads paid a
 * same-row write — and its lock contention at concurrency 32 — on
 * every mint and confirm. Throttling keeps the stamp honest to
 * within five minutes with no background-work machinery.
 */
const LAST_USED_THROTTLE_MS = 5 * 60 * 1000;

async function resolveAgentSession(
  bearerKey: string,
  subdomain: string,
  dbClient: unknown
): Promise<
  | { session: SessionPayload; agentKeyId: string }
  | { error: 'unauthorized' | 'forbidden' | 'unavailable' }
> {
  const supabase = resolveSupabase(dbClient);
  if (!supabase) return { error: 'unavailable' };

  // One RPC round trip (spec 332): key + user + workspace
  // ownership in a single join, replacing three serial selects.
  // The RPC returns an explicit outcome so a genuine bad/expired
  // key (401) and a workspace/role refusal (403) stay distinct
  // from infrastructure failure: if the RPC call itself errors,
  // that is a database problem, never an auth verdict — it maps
  // to 503 so clients retry instead of treating a valid key as
  // dead. (The old code mapped any lookup error to 401/403, so
  // pooler errors under concurrency read as "Unauthorized".)
  let row: ResolveAgentKeyRow | null;
  try {
    const { data, error } = await supabase.rpc('resolve_agent_key', {
      p_key_hash: hashAgentKey(bearerKey),
      p_subdomain: subdomain.toLowerCase(),
    });
    if (error) {
      console.error('[agent-auth] resolve_agent_key RPC failed', error);
      return { error: 'unavailable' };
    }
    row = (Array.isArray(data) ? data[0] : data) as ResolveAgentKeyRow | null;
  } catch (error) {
    console.error('[agent-auth] resolve_agent_key RPC failed', error);
    return { error: 'unavailable' };
  }
  if (!row || typeof row.outcome !== 'string') {
    console.error('[agent-auth] resolve_agent_key returned an unreadable result');
    return { error: 'unavailable' };
  }
  if (row.outcome === 'unauthorized') return { error: 'unauthorized' };
  if (row.outcome === 'forbidden') return { error: 'forbidden' };
  if (
    row.outcome !== 'ok' ||
    !row.agent_key_id ||
    !row.user_id ||
    !row.email ||
    (row.role !== 'user' && row.role !== 'admin')
  ) {
    console.error('[agent-auth] resolve_agent_key returned an unreadable result');
    return { error: 'unavailable' };
  }

  const now = Math.floor(Date.now() / 1000);
  const session: SessionPayload = {
    userId: row.user_id,
    email: row.email,
    name: null,
    subdomain: subdomain.toLowerCase(),
    allowedSubdomains: [subdomain.toLowerCase()],
    role: row.role as SessionPayload['role'],
    status: 'active',
    // Spec 191: an agent key session carries the key owner's brand.
    brand: row.brand === 'nextrise' ? 'nextrise' : 'fbuploadpro',
    iat: now,
    exp: now + 3600,
  };
  const access = canAccessTenant(session, subdomain);
  if (!access.allowed) return { error: 'forbidden' };

  // Best-effort telemetry only, throttled (spec 332): refresh the
  // stamp at most once per window per key, and a failed update
  // must never turn a valid upload into a failure.
  const lastUsedMs = row.last_used_at ? new Date(row.last_used_at).getTime() : 0;
  if (Date.now() - lastUsedMs > LAST_USED_THROTTLE_MS) {
    try {
      const { error: updateError } = await supabase
        .from('agent_keys')
        .update({ last_used_at: new Date().toISOString() })
        .eq('id', row.agent_key_id);
      if (updateError) throw updateError;
    } catch (error) {
      // Logged, not fatal: last-used is audit metadata, not auth.
      // Only the key id is logged — never the key itself.
      console.error(
        '[agent-auth] Failed to update last_used_at for agent key',
        row.agent_key_id,
        error
      );
    }
  }

  return { session, agentKeyId: row.agent_key_id };
}

export interface ResolvedTenantSession {
  session: SessionPayload;
  agentKeyId?: string;
}

/**
 * Resolve a tenant session for a media route.
 * Cookie first (unchanged behaviour); Bearer agent key only when
 * allowAgentKey is true. Returns an error response to return
 * directly, or a session (with agentKeyId when Bearer was used).
 */
export async function resolveTenantSession(
  request: NextRequest,
  subdomain: string,
  options: { allowAgentKey?: boolean; dbClient?: unknown } = {}
): Promise<
  | ResolvedTenantSession
  | { errorResponse: NextResponse }
> {
  const sessionSecret = getSessionSecret();
  const sessionCookie = request.cookies.get('fbup_session')?.value;
  if (sessionCookie) {
    try {
      const session = await verifySessionToken(sessionCookie, sessionSecret);
      if (session.status !== 'active') {
        return {
          errorResponse: NextResponse.json(
            { error: 'Unauthorized' },
            { status: 401 }
          ),
        };
      }
      // Spec 191: a session belongs to one brand. A token minted for
      // the other brand is not a session on this host.
      const requestBrand = resolveBrandFromHost(request.headers.get('host'));
      if ((session.brand ?? 'fbuploadpro') !== requestBrand) {
        return {
          errorResponse: NextResponse.json(
            { error: 'Unauthorized' },
            { status: 401 }
          ),
        };
      }
      const access = canAccessTenant(session, subdomain);
      if (!access.allowed) {
        return {
          errorResponse: NextResponse.json(
            { error: 'Forbidden' },
            { status: 403 }
          ),
        };
      }
      return { session };
    } catch {
      // A bad cookie does not silently fall through to Bearer
      // when no Bearer header is present; it is a 401 below.
      if (!request.headers.get('authorization')) {
        return {
          errorResponse: NextResponse.json(
            { error: 'Unauthorized' },
            { status: 401 }
          ),
        };
      }
    }
  }

  if (options.allowAgentKey) {
    const bearerKey = parseBearerKey(request);
    if (bearerKey) {
      const resolved = await resolveAgentSession(
        bearerKey,
        subdomain,
        options.dbClient
      );
      if ('session' in resolved) {
        // Spec 191: an agent key belongs to the key owner's brand —
        // a NextRise key cannot open a route on our host, or the
        // reverse.
        const requestBrand = resolveBrandFromHost(request.headers.get('host'));
        if ((resolved.session.brand ?? 'fbuploadpro') !== requestBrand) {
          return {
            errorResponse: NextResponse.json(
              { error: 'Unauthorized' },
              { status: 401 }
            ),
          };
        }
        return resolved;
      }
      if (resolved.error === 'forbidden') {
        return {
          errorResponse: NextResponse.json(
            { error: 'Forbidden' },
            { status: 403 }
          ),
        };
      }
      if (resolved.error === 'unavailable') {
        // Infrastructure failure, not an auth verdict (spec 332):
        // 503 tells the client to retry with the same key.
        return {
          errorResponse: NextResponse.json(
            { error: 'Database service unavailable' },
            { status: 503 }
          ),
        };
      }
      return {
        errorResponse: NextResponse.json(
          { error: 'Unauthorized' },
          { status: 401 }
        ),
      };
    }
  }

  return {
    errorResponse: NextResponse.json(
      { error: 'Unauthorized' },
      { status: 401 }
    ),
  };
}

export { museKeyPrefix };
