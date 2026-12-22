import { type NextRequest, NextResponse } from 'next/server';
import {
  authenticateTenantRoute,
  getRouteSupabase,
  isLegacyClient,
} from '@/lib/route-auth';
import { resolveWorkspaceIdFromSession } from '@/lib/server/workspace-resolver';
import type { DatabaseClient } from '@fbuploadpro/contracts';
import type { SupabaseClient } from '@supabase/supabase-js';
import { enforceIpRateLimit } from '@/lib/request-body';
import { evaluatePageHealth } from '@fbuploadpro/contracts';
import { unifiedDestinationStatusToWire } from '@/lib/server/facebook-wire';
import { refreshDestinationUnmatchedFlag } from '@/lib/server/unmatched-flag';
import {
  lookupIdempotencyResult,
  parseIdempotencyKeyHeader,
  storeIdempotencyResult,
  type IdempotencyScope,
} from '@/lib/publishing/idempotency';
import {
  assertPaidPlan,
  SubscriptionGateError,
} from '@/lib/billing/entitlement';
import { getBillingAdminClient } from '@/lib/billing/route-helpers';
import { logServerError } from '@/lib/server-analytics';

/**
 * Status family 2A: the same PAGE_NOT_PUBLISHABLE gate the enqueue
 * route applies, with the same plain-language messages. Only an
 * active page may Publish Now from Queue/Dashboard; every other
 * wire status is a 409, never a fake success toast for a post that
 * stays queued. A rate-limited page past the 3-day cooldown is
 * treated as active, matching the detail/list cooldown flip.
 * This gate is for Queue/Dashboard Publish Now ONLY — the separate
 * direct Publish Now page/section is untouched.
 */
const PAGE_NOT_PUBLISHABLE_MESSAGES: Partial<Record<string, string>> = {
  invalid_token:
    'This Page’s connection has expired. Reconnect the Page, then try again.',
  page_checkpoint:
    'This Page is waiting on a Facebook identity check. Resolve it in Facebook, then try again.',
  fb_rate_limited:
    'This Page is rate-limited by Facebook right now. Wait for the limit to lift, then try again.',
  page_restricted:
    'Facebook has temporarily limited this Page’s access. Wait for the restriction to lift, then try again.',
  disconnected: 'This Page is disconnected. Add it again, then try again.',
  paused: 'This Page is paused. Resume posting, then try again.',
};

function parseDestinationMetadata(
  raw: unknown
): Record<string, unknown> | null {
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    // Invalid JSON is not a publishable-status signal: fall through to
    // null rather than surfacing a parse error for a metadata field.
    // (Assignment in the catch, not a bare return, per the
    // silent-failure guardrail.)
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : null;
  }
  return null;
}

async function fetchPublishNowGate(
  dbClient: DatabaseClient | SupabaseClient | undefined,
  workspaceId: string,
  destinationId: string
): Promise<NextResponse | null> {
  // Fail loud, never fail open: null here means ONLY "destination is
  // active, proceed". A destination-fetch error returns 500 and a
  // missing destination row returns 404 (matching the Retry gate) —
  // neither may fall through to a queue-item update and a success
  // response, which is exactly the fake-success pattern this gate
  // exists to eliminate.
  let rawStatus: string | null = null;
  let metadata: Record<string, unknown> | null = null;
  let updatedAt: string | null = null;
  if (dbClient && 'query' in dbClient && typeof dbClient.query === 'function') {
    let rows: Array<{
      status: string;
      metadata: unknown;
      updated_at: string;
    }> | null = null;
    try {
      rows = (await dbClient.query(
        `SELECT status, metadata, updated_at FROM destinations WHERE id = $1 AND workspace_id = $2`,
        [destinationId, workspaceId]
      )) as Array<{
        status: string;
        metadata: unknown;
        updated_at: string;
      }>;
    } catch {
      return NextResponse.json(
        { error: 'Failed to load destination' },
        { status: 500 }
      );
    }
    const row = rows?.[0];
    if (!row) {
      return NextResponse.json(
        { error: 'Destination not found' },
        { status: 404 }
      );
    }
    rawStatus = row.status;
    metadata = parseDestinationMetadata(row.metadata);
    updatedAt = row.updated_at ?? null;
  } else {
    const supabase = getRouteSupabase(dbClient);
    if (!supabase) {
      return NextResponse.json(
        { error: 'Database service unavailable' },
        { status: 500 }
      );
    }
    try {
      const result = await supabase
        .from('destinations')
        .select('status, metadata, updated_at')
        .eq('id', destinationId)
        .eq('workspace_id', workspaceId)
        .maybeSingle();
      if (result.error) {
        return NextResponse.json(
          { error: 'Failed to load destination' },
          { status: 500 }
        );
      }
      const row = result.data as {
        status: string;
        metadata: unknown;
        updated_at?: string;
      } | null;
      if (!row) {
        return NextResponse.json(
          { error: 'Destination not found' },
          { status: 404 }
        );
      }
      rawStatus = row.status;
      metadata = parseDestinationMetadata(row.metadata);
      updatedAt = row.updated_at ?? null;
    } catch {
      return NextResponse.json(
        { error: 'Failed to load destination' },
        { status: 500 }
      );
    }
  }
  const wire = unifiedDestinationStatusToWire(rawStatus, metadata);
  const effective =
    wire === 'fb_rate_limited' ||
    wire === 'page_restricted' ||
    wire === 'page_not_accessible'
      ? evaluatePageHealth({
          status: wire,
          updatedAt,
          rateLimitedAt:
            typeof metadata?.rate_limited_at === 'string'
              ? metadata.rate_limited_at
              : null,
        })
      : wire;
  if (effective === 'active') return null;
  return NextResponse.json(
    {
      error: 'PAGE_NOT_PUBLISHABLE',
      message:
        PAGE_NOT_PUBLISHABLE_MESSAGES[effective] ??
        'This Page cannot publish right now. Fix the Page connection, then try again.',
    },
    { status: 409 }
  );
}

/**
 * Publish-now for the Facebook Page section, on the unified
 * `queue_items` table (Phase 7): the item is re-queued for immediate
 * dispatch (scheduled_time = now, any stale claim marker cleared —
 * the same requeue semantics as the destination queue's publish-now)
 * AND marked with publish_now_requested_at, which the worker's
 * immediate tick claims directly (20261102140000). The marker is
 * what keeps the item out of posting slots: the slot claim excludes
 * marked rows, so a publish-now post goes out extra, never as a
 * slot post. Scoping is by workspace, the unified tables' isolation
 * boundary.
 */
export async function handlePublishNow(
  request: NextRequest,
  subdomain: string,
  itemId: string,
  dbClient?: DatabaseClient | SupabaseClient
): Promise<NextResponse> {
  const auth = await authenticateTenantRoute(request, subdomain);
  if (auth.errorResponse) return auth.errorResponse;
  const session = auth.session;

  const workspaceId = await resolveWorkspaceIdFromSession(session, subdomain, dbClient, session.role);
  if (!workspaceId) {
    return NextResponse.json({ error: 'Workspace not found' }, { status: 404 });
  }

  // Idempotency (same contract as the enqueue route): a retry with a
  // known key returns the stored acknowledgement without
  // re-dispatching. Publish-now re-times a single existing row, so
  // a duplicate tap is already row-safe — the key additionally
  // covers a retried request whose response was lost.
  const idempotency = parseIdempotencyKeyHeader(request.headers);
  if (idempotency.invalid) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', message: 'Idempotency-Key must be a UUID' },
      { status: 400 }
    );
  }
  const idempotencyScope: IdempotencyScope | null = idempotency.key
    ? {
        workspaceId,
        userId: session.userId,
        action: 'publish-now',
        key: idempotency.key,
      }
    : null;
  if (idempotencyScope) {
    try {
      const replay = await lookupIdempotencyResult(dbClient, idempotencyScope);
      if (replay) {
        return NextResponse.json(replay.body, {
          status: replay.status,
          headers: { 'Idempotency-Replayed': 'true' },
        });
      }
    } catch {
      return NextResponse.json(
        {
          error: 'IDEMPOTENCY_STORE_UNAVAILABLE',
          message: 'Idempotency store unavailable',
        },
        { status: 500 }
      );
    }
  }

  // Plan gate (audit fix 2026-11-01): queue-item Publish Now IS
  // Publish Now, so it carries the plan-only gate the direct
  // Publish Now routes already have. Free and expired users are
  // refused here; admins are exempt, exactly like the other gates.
  // A missing billing client fails closed — this gate must never
  // be skipped silently. (Retry is a different route and stays
  // ungated: re-queueing is not publishing, and the slot claim
  // enforces entitlement when the item is actually claimed.)
  if (session.role !== 'admin') {
    const billingClient = getBillingAdminClient();
    if (!billingClient) {
      logServerError('[billing] queue publish-now gate skipped: no billing client', null, {
        source: 'billing',
      });
      return NextResponse.json(
        { error: 'Your plan could not be checked right now. Please try again.' },
        { status: 503 }
      );
    }
    try {
      await assertPaidPlan(billingClient, session.userId);
    } catch (err) {
      if (err instanceof SubscriptionGateError) {
        return NextResponse.json(
          { error: err.code, message: err.message },
          { status: 403 }
        );
      }
      throw err;
    }
  }

  if (isLegacyClient(dbClient)) {
    // Check existing item
    const existingRows = (await dbClient.query(
      `SELECT id, status, destination_id FROM queue_items WHERE id = $1 AND workspace_id = $2`,
      [itemId, workspaceId]
    )) as Record<string, unknown>[];

    if (!existingRows || existingRows.length === 0) {
      return NextResponse.json({ error: 'Queue item not found' }, { status: 404 });
    }

    const existing = existingRows[0];
    if (existing.status === 'published') {
      return NextResponse.json(
        { error: 'ALREADY_PUBLISHED', message: 'Item has already been published' },
        { status: 400 }
      );
    }

    // In-flight guard (20261102140000): a second tap while the
    // worker already holds the row must not re-queue it — the
    // consumer's in-flight message plus a fresh queued copy would
    // double-post. The row hides the button while publishing, so
    // this is an API-level backstop, not a UI path.
    if (existing.status === 'publishing') {
      return NextResponse.json(
        { error: 'ALREADY_PUBLISHING', message: 'This post is already publishing.' },
        { status: 409 }
      );
    }

    // Status gate, after the idempotency replay above (a replayed
    // acknowledgement is not a new dispatch) and after the
    // published check: a non-active destination is a 409 here.
    // A missing destination_id must not skip the gate: without a
    // destination there is nothing to verify as active, so fail
    // loud instead of proceeding to the update.
    if (typeof existing.destination_id !== 'string' || existing.destination_id.length === 0) {
      return NextResponse.json({ error: 'Destination not found' }, { status: 404 });
    }
    {
      const gate = await fetchPublishNowGate(
        dbClient,
        workspaceId,
        existing.destination_id
      );
      if (gate) return gate;
    }

    // Update scheduled_time to now() and status to 'queued', and
    // mark the publish-now request for the worker's immediate tick
    // (20261102140000). R12: publish-now of a failed item is a
    // re-queue, so it gets a fresh retry budget; the CASE reads the
    // pre-update status, so any other status keeps its stored count.
    await dbClient.query(
      `UPDATE queue_items
       SET scheduled_time = now(),
           status = 'queued',
           claimed_at = NULL,
           publish_now_requested_at = now(),
           retry_count = CASE WHEN status = 'failed' THEN 0 ELSE retry_count END,
           updated_at = now()
       WHERE id = $1 AND workspace_id = $2`,
      [itemId, workspaceId]
    );

    // A failed item re-entering the queue can set the unmatched
    // flag; the RPC itself is Facebook-gated, so this is a no-op
    // for other platforms.
    const destRows = (await dbClient.query(
      `SELECT destination_id FROM queue_items WHERE id = $1 AND workspace_id = $2`,
      [itemId, workspaceId]
    )) as Array<{ destination_id: string }>;
    if (destRows[0]?.destination_id) {
      await refreshDestinationUnmatchedFlag(dbClient, destRows[0].destination_id);
    }

    if (idempotencyScope) {
      await storeIdempotencyResult(dbClient, idempotencyScope, {
        status: 200,
        body: {
          success: true,
          message: 'Item dispatched for immediate publishing',
        },
      });
    }
    return NextResponse.json(
      {
        success: true,
        message: 'Item dispatched for immediate publishing',
      },
      { status: 200 }
    );
  }

  const supabase = getRouteSupabase(dbClient);
  if (!supabase) {
    return NextResponse.json({ error: 'Database service unavailable' }, { status: 500 });
  }

  const { data: existing, error: existErr } = await supabase
    .from('queue_items')
    .select('id, status, destination_id')
    .eq('id', itemId)
    .eq('workspace_id', workspaceId)
    .maybeSingle();

  if (existErr || !existing) {
    return NextResponse.json({ error: 'Queue item not found' }, { status: 404 });
  }

  if (existing.status === 'published') {
    return NextResponse.json(
      { error: 'ALREADY_PUBLISHED', message: 'Item has already been published' },
      { status: 400 }
    );
  }

  // Same in-flight guard as the SQL branch above: never re-queue a
  // row the worker already holds.
  if (existing.status === 'publishing') {
    return NextResponse.json(
      { error: 'ALREADY_PUBLISHING', message: 'This post is already publishing.' },
      { status: 409 }
    );
  }

  // Same fail-loud rule as the SQL branch above: a missing
  // destination_id must not skip the gate and proceed to update.
  if (!existing.destination_id) {
    return NextResponse.json({ error: 'Destination not found' }, { status: 404 });
  }
  {
    const gate = await fetchPublishNowGate(
      dbClient,
      workspaceId,
      existing.destination_id
    );
    if (gate) return gate;
  }

  const { error: updateErr } = await supabase
    .from('queue_items')
    .update({
      scheduled_time: new Date().toISOString(),
      status: 'queued',
      claimed_at: null,
      // Immediate-dispatch marker for the worker tick (20261102140000).
      publish_now_requested_at: new Date().toISOString(),
      // R12: same failed-only fresh budget as the SQL branch.
      ...(existing.status === 'failed' ? { retry_count: 0 } : {}),
      updated_at: new Date().toISOString(),
    })
    .eq('id', itemId)
    .eq('workspace_id', workspaceId);

  if (updateErr) {
    return NextResponse.json({ error: 'Failed to dispatch item' }, { status: 500 });
  }

  // See the pg branch above: re-queueing can set the unmatched flag.
  if (existing.destination_id) {
    await refreshDestinationUnmatchedFlag(supabase, existing.destination_id);
  }

  if (idempotencyScope) {
    await storeIdempotencyResult(dbClient, idempotencyScope, {
      status: 200,
      body: {
        success: true,
        message: 'Item dispatched for immediate publishing',
      },
    });
  }
  return NextResponse.json(
    {
      success: true,
      message: 'Item dispatched for immediate publishing',
    },
    { status: 200 }
  );
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string; itemId: string }> }
): Promise<NextResponse> {
  const { subdomain, itemId } = await context.params;
  const limited = await enforceIpRateLimit(request, 'tenant_publish_now', 30);
  if (limited) return limited;
  return handlePublishNow(request, subdomain, itemId);
}
