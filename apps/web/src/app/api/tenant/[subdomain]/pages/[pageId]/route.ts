import { type NextRequest, NextResponse } from 'next/server';
import {
  DisconnectPageResponseSchema,
  evaluatePageHealth,
  FacebookPageViewSchema,
  getSessionSecret,
  verifySessionToken,
  type DatabaseClient,
  type FacebookPageStatus,
  type SessionPayload,
} from '@fbuploadpro/contracts';
import { getSupabaseAdminClient } from '@/lib/auth/clients';
import { logServerError } from '@/lib/server-analytics';
import { resolveWorkspaceIdFromSession } from '@/lib/server/workspace-resolver';
import {
  DESTINATION_STATUS_TO_WIRE_SQL,
  PAUSED_MARKER_KEY,
  PAUSED_MARKER_VALUE,
  unifiedDestinationStatusToWire,
  wirePageStatusToUnified,
} from '@/lib/server/facebook-wire';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

const UpdatePageRequestSchema = z.object({
  status: z.enum(['active', 'paused']).optional(),
  timezone: z.string().min(1).max(50).optional(),
});
import {
  fetchActivePageById,
  getFacebookPageDetail,
} from '@/lib/server/pages';
import { tenantErrorResponse } from '@/lib/server/tenant-session';

/**
 * Status family 1A/4A server gate for the status PATCH. Menu hiding
 * alone is never trusted: the API must reject a status change the
 * UI would never offer. Spec 236: the automation toggle reactivates
 * a page from ANY current wire status — turning it on clears the
 * error and the worker retries at the next posting time; a failed
 * publish then falls back to the real error status. The only wire
 * status that can never be toggled is 'disconnected': that page is
 * gone and must be re-added, not resumed.
 * Timezone-only updates bypass this gate (no status in the body).
 */
function statusTransitionAllowed(current: FacebookPageStatus): boolean {
  return current !== 'disconnected';
}

const STATUS_TOGGLE_BLOCKED_MESSAGES: Partial<
  Record<FacebookPageStatus, string>
> = {
  disconnected:
    'Cannot change automation on a disconnected Page. Add it again first.',
};

/**
 * Spec 236: turning the toggle ON also revives the linked account
 * when Facebook expired it (invalid_token) — the claim RPCs and the
 * worker both require an active account, so without this the page
 * would read active yet stay skipped. A revoked or errored account
 * cannot be revived this way: it needs a reconnect. Returns
 * 'revoked' for those, 'failed' when the account could not be read
 * or written (the caller fails loud), 'ok' otherwise. Missing
 * account rows are 'ok' — there is nothing to revive.
 */
type AccountToggleCheck = 'ok' | 'revoked' | 'failed';

async function reviveExpiredAccountSql(
  dbClient: DatabaseClient,
  accountId: string,
  workspaceId: string
): Promise<AccountToggleCheck> {
  const rows = (await dbClient.query(
    `SELECT status FROM social_accounts WHERE id = $1 AND workspace_id = $2`,
    [accountId, workspaceId]
  )) as Array<{ status: string }>;
  if (rows.length === 0) return 'ok';
  const account = rows[0];
  if (account.status === 'expired') {
    await dbClient.query(
      `UPDATE social_accounts SET status = 'active', updated_at = now() WHERE id = $1 AND workspace_id = $2`,
      [accountId, workspaceId]
    );
    return 'ok';
  }
  if (account.status === 'revoked' || account.status === 'error') {
    return 'revoked';
  }
  return 'ok';
}

async function reviveExpiredAccountSupabase(
  supabase: SupabaseClient,
  accountId: string,
  workspaceId: string
): Promise<AccountToggleCheck> {
  const { data: account, error: accountError } = await supabase
    .from('social_accounts')
    .select('status')
    .eq('id', accountId)
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  if (accountError) return 'failed';
  if (!account) return 'ok';
  if (account.status === 'expired') {
    const { error: updateError } = await supabase
      .from('social_accounts')
      .update({ status: 'active', updated_at: new Date().toISOString() })
      .eq('id', accountId)
      .eq('workspace_id', workspaceId);
    if (updateError) return 'failed';
    return 'ok';
  }
  if (account.status === 'revoked' || account.status === 'error') {
    return 'revoked';
  }
  return 'ok';
}

const ACCOUNT_REVOKED_MESSAGE =
  'Cannot resume this Page — its Facebook account was revoked. Reconnect the account first.';

async function authenticateTenantRequest(
  request: NextRequest,
  subdomain: string
): Promise<{ errorResponse?: NextResponse; session?: SessionPayload }> {
  const secretKey = getSessionSecret();

  const token = request.cookies.get('fbup_session')?.value;
  if (!token) {
    return { errorResponse: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  }

  try {
    const verified = await verifySessionToken(token, secretKey);
    if (verified.subdomain !== subdomain && verified.role !== 'admin') {
      return { errorResponse: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) };
    }
    return { session: verified };
  } catch (_e) {
    return { errorResponse: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  }
}

export async function handleGetPage(
  request: NextRequest,
  subdomain: string,
  pageId: string,
  dbClient?: DatabaseClient | SupabaseClient
): Promise<NextResponse> {
  // Thin transport wrapper (spec 286 slice 1): the route's own
  // authenticateTenantRequest still verifies the cookie (kept for
  // PATCH/DELETE), then the read delegates to `getFacebookPageDetail`.
  // Kept as the exported seam the API tests call directly.
  const auth = await authenticateTenantRequest(request, subdomain);
  if (auth.errorResponse) return auth.errorResponse;
  try {
    const data = await getFacebookPageDetail({
      session: auth.session ?? null,
      subdomain,
      pageId,
      dbClient,
    });
    return NextResponse.json(data);
  } catch (error) {
    return tenantErrorResponse(error);
  }
}


export async function handleUpdatePage(
  request: NextRequest,
  subdomain: string,
  pageId: string,
  dbClient?: DatabaseClient | SupabaseClient
): Promise<NextResponse> {
  const auth = await authenticateTenantRequest(request, subdomain);
  if (auth.errorResponse) return auth.errorResponse;
  const session = auth.session!;

  const workspaceId = await resolveWorkspaceIdFromSession(session, subdomain, dbClient);
  if (!workspaceId) {
    return NextResponse.json({ error: 'Workspace not found' }, { status: 404 });
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch (_e) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', message: 'Invalid JSON payload' },
      { status: 400 }
    );
  }

  const parsed = UpdatePageRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', details: parsed.error.issues },
      { status: 400 }
    );
  }

  // Wire status -> unified write (facebook-wire): 'active' clears the
  // paused marker + rate-limit state; 'paused' stores status
  // 'disconnected' with the marker set.
  const statusWrite = parsed.data.status
    ? wirePageStatusToUnified(parsed.data.status)
    : null;

  if (dbClient && 'query' in dbClient && typeof dbClient.query === 'function') {
    // Status-family gate (SQL path): read the CURRENT row before
    // writing. A missing row skips the gate and falls through to
    // the existing 404 path below; a present row that may not
    // change status is rejected with 409, never silently no-op'd.
    // The same read covers timezone-only PATCHes: a plain
    // disconnected page would otherwise match zero rows in the
    // UPDATE's visibility WHERE clause and surface as a confusing
    // 404 for a page that exists, so it is rejected with 409 here.
    if (parsed.data.status || parsed.data.timezone) {
      const currentRows = (await dbClient.query(
        `SELECT status, metadata, updated_at, account_id
         FROM destinations
         WHERE id = $1 AND workspace_id = $2 AND platform = 'facebook'`,
        [pageId, workspaceId]
      )) as Array<{
        status: string;
        metadata: Record<string, unknown> | string | null;
        updated_at: string;
        account_id: string | null;
      }>;
      const currentRow = currentRows?.[0];
      if (currentRow) {
        // Invalid stored metadata JSON is treated as no metadata for
        // the status gate (assignment in the catch, not a bare return,
        // per the silent-failure guardrail).
        const currentMetadata: Record<string, unknown> | null =
          typeof currentRow.metadata === 'string'
            ? (() => {
                let parsed: Record<string, unknown> | null = null;
                try {
                  parsed = JSON.parse(
                    currentRow.metadata
                  ) as Record<string, unknown>;
                } catch {
                  parsed = null;
                }
                return parsed;
              })()
            : currentRow.metadata;
        if (parsed.data.status) {
          const currentWire = unifiedDestinationStatusToWire(
            currentRow.status,
            currentMetadata
          );
          // Spec 236: the toggle reactivates from any wire status
          // except 'disconnected' — a disconnected page must be
          // re-added, not resumed.
          if (!statusTransitionAllowed(currentWire)) {
            return NextResponse.json(
              {
                error: 'PAGE_STATUS_NOT_ALLOWED',
                message:
                  STATUS_TOGGLE_BLOCKED_MESSAGES[currentWire] ??
                  'This Page cannot change automation right now.',
              },
              { status: 409 }
            );
          }
          // Spec 236: turning the toggle ON also revives an expired
          // linked account (see reviveExpiredAccountSql). OFF never
          // touches the account.
          if (
            parsed.data.status === 'active' &&
            typeof currentRow.account_id === 'string' &&
            currentRow.account_id
          ) {
            const accountCheck = await reviveExpiredAccountSql(
              dbClient,
              currentRow.account_id,
              workspaceId
            );
            if (accountCheck === 'revoked') {
              return NextResponse.json(
                {
                  error: 'PAGE_STATUS_NOT_ALLOWED',
                  message: ACCOUNT_REVOKED_MESSAGE,
                },
                { status: 409 }
              );
            }
          }
        } else {
          const visible =
            currentRow.status !== 'disconnected' ||
            currentMetadata?.[PAUSED_MARKER_KEY] === PAUSED_MARKER_VALUE;
          if (!visible) {
            return NextResponse.json(
              {
                error: 'PAGE_NOT_EDITABLE',
                message:
                  'Cannot change settings on a disconnected Page. Add it again first.',
              },
              { status: 409 }
            );
          }
        }
      }
    }
    if (parsed.data.status || parsed.data.timezone) {
      await dbClient.query(
        `UPDATE destinations d
         SET status = COALESCE($1, d.status),
             metadata = CASE
               WHEN $6::text IS NOT NULL THEN jsonb_set(d.metadata, '{fb_status}', to_jsonb($6::text))
               WHEN $4::boolean IS NULL THEN d.metadata
               WHEN $4::boolean THEN jsonb_set(d.metadata, '{fb_status}', '"paused"')
               ELSE (d.metadata - 'fb_status' - 'rate_limited_at')
             END,
             timezone = COALESCE($2, d.timezone),
             updated_at = now()
         WHERE d.id = $3 AND d.workspace_id = $5 AND d.platform = 'facebook'
           AND (d.status != 'disconnected' OR d.metadata->>'fb_status' = 'paused')`,
        [
          statusWrite?.status ?? null,
          parsed.data.timezone ?? null,
          pageId,
          statusWrite ? statusWrite.pausedMarker === true : null,
          workspaceId,
          // Spec 155: the detail marker wins when the write carries
          // one (active/paused carry null/'paused', which reproduces
          // the old behaviour exactly — see wirePageStatusToUnified).
          statusWrite?.detailMarker ?? null,
        ]
      );
    }
  } else {
    const supabase = (dbClient && 'from' in dbClient ? dbClient : getSupabaseAdminClient()) as SupabaseClient | null;
    if (!supabase) {
      return NextResponse.json({ error: 'Database service unavailable' }, { status: 500 });
    }
    if (parsed.data.status || parsed.data.timezone) {
      // The paused marker lives in metadata, so the update is a
      // read-modify-write of that one row. A read failure must fail
      // loud (B1): falling through with `current` null would skip
      // the update and then return the unchanged page as success.
      const { data: current, error: currentError } = await supabase
        .from('destinations')
        .select('status, metadata, updated_at, account_id')
        .eq('id', pageId)
        .eq('workspace_id', workspaceId)
        .eq('platform', 'facebook')
        .maybeSingle();

      if (currentError) {
        logServerError('[pages] Page read failed before update', currentError, {
          source: 'page-update',
          pageId,
        });
        return NextResponse.json(
          { error: 'Failed to update page' },
          { status: 500 }
        );
      }

      // Status-family gate (Supabase path), same rule as SQL: a
      // present row that may not change status is rejected with
      // 409. A missing row (current null) skips the gate and falls
      // through to the existing 404 path below. Spec 236: the
      // toggle reactivates from any wire status except
      // 'disconnected'.
      if (parsed.data.status && current) {
        const gateMetadata =
          (current.metadata as Record<string, unknown> | null) ?? {};
        const gateWire = unifiedDestinationStatusToWire(
          current.status,
          gateMetadata
        );
        if (!statusTransitionAllowed(gateWire)) {
          return NextResponse.json(
            {
              error: 'PAGE_STATUS_NOT_ALLOWED',
              message:
                STATUS_TOGGLE_BLOCKED_MESSAGES[gateWire] ??
                'This Page cannot change automation right now.',
            },
            { status: 409 }
          );
        }
        // Spec 236: turning the toggle ON also revives an expired
        // linked account (see reviveExpiredAccountSupabase). OFF
        // never touches the account.
        if (
          parsed.data.status === 'active' &&
          typeof (current as { account_id?: unknown }).account_id ===
            'string' &&
          (current as { account_id: string }).account_id
        ) {
          const accountCheck = await reviveExpiredAccountSupabase(
            supabase,
            (current as { account_id: string }).account_id,
            workspaceId
          );
          if (accountCheck === 'revoked') {
            return NextResponse.json(
              {
                error: 'PAGE_STATUS_NOT_ALLOWED',
                message: ACCOUNT_REVOKED_MESSAGE,
              },
              { status: 409 }
            );
          }
          if (accountCheck === 'failed') {
            logServerError(
              '[pages] Account read failed before update',
              new Error('reviveExpiredAccountSupabase failed'),
              { source: 'page-update', pageId }
            );
            return NextResponse.json(
              { error: 'Failed to update page' },
              { status: 500 }
            );
          }
        }
      }

      const currentMetadata =
        (current?.metadata as Record<string, unknown> | null) ?? {};
      const visible =
        current !== null &&
        (current.status !== 'disconnected' ||
          currentMetadata[PAUSED_MARKER_KEY] === PAUSED_MARKER_VALUE);

      // P1-5: a present-but-plain-disconnected page must not fall
      // through to a success response with its settings unchanged
      // (the status gate above only runs when a status is in the
      // body, so a timezone-only PATCH would otherwise skip the
      // update and report success). A missing row still falls
      // through to the 404 path below.
      if (current !== null && !visible) {
        return NextResponse.json(
          {
            error: 'PAGE_NOT_EDITABLE',
            message:
              'Cannot change settings on a disconnected Page. Add it again first.',
          },
          { status: 409 }
        );
      }

      if (visible) {
        const updates: {
          status?: string;
          timezone?: string;
          metadata?: Record<string, unknown>;
          updated_at: string;
        } = {
          updated_at: new Date().toISOString(),
        };
        if (statusWrite) {
          updates.status = statusWrite.status;
          const nextMetadata = { ...currentMetadata };
          // Spec 155: a detail marker wins when the write carries
          // one; null clears it (and the rate-limit anchor, like the
          // old pausedMarker-false branch); undefined falls through
          // to the pausedMarker rule. For active/paused this
          // reproduces the old behaviour exactly.
          if (typeof statusWrite.detailMarker === 'string') {
            nextMetadata[PAUSED_MARKER_KEY] = statusWrite.detailMarker;
          } else if (statusWrite.detailMarker === null) {
            delete nextMetadata[PAUSED_MARKER_KEY];
            delete nextMetadata.rate_limited_at;
          } else if (statusWrite.pausedMarker === true) {
            nextMetadata[PAUSED_MARKER_KEY] = PAUSED_MARKER_VALUE;
          } else if (statusWrite.pausedMarker === false) {
            delete nextMetadata[PAUSED_MARKER_KEY];
            delete nextMetadata.rate_limited_at;
          }
          updates.metadata = nextMetadata;
        }
        if (parsed.data.timezone) {
          updates.timezone = parsed.data.timezone;
        }
        // B1: the update error must be checked. The old code awaited
        // this with no error destructure and fell through to
        // `{ success: true, page }` with the unchanged page, so a
        // failed Pause/Resume toasted success. The SQL path throws
        // on failure; the Supabase path now fails loud the same way.
        const { error: updateError } = await supabase
          .from('destinations')
          .update(updates)
          .eq('id', pageId)
          .eq('workspace_id', workspaceId)
          .eq('platform', 'facebook');
        if (updateError) {
          logServerError('[pages] Page update failed', updateError, {
            source: 'page-update',
            pageId,
          });
          return NextResponse.json(
            { error: 'Failed to update page' },
            { status: 500 }
          );
        }
      }
    }
  }

  const page = await fetchActivePageById(dbClient, pageId, workspaceId);
  if (!page) {
    return NextResponse.json({ error: 'Page not found' }, { status: 404 });
  }

  return NextResponse.json({ success: true, page });
}

export async function handleDisconnectPage(
  request: NextRequest,
  subdomain: string,
  pageId: string,
  dbClient?: DatabaseClient | SupabaseClient
): Promise<NextResponse> {
  const auth = await authenticateTenantRequest(request, subdomain);
  if (auth.errorResponse) return auth.errorResponse;
  const session = auth.session!;

  const workspaceId = await resolveWorkspaceIdFromSession(session, subdomain, dbClient);
  if (!workspaceId) {
    return NextResponse.json({ error: 'Workspace not found' }, { status: 404 });
  }

  if (dbClient && 'query' in dbClient && typeof dbClient.query === 'function') {
    const result = (await dbClient.query(
      `UPDATE destinations
       SET status = 'disconnected',
           encrypted_destination_token = NULL,
           timezone = 'UTC',
           metadata = metadata - 'fb_status' - 'tasks',
           updated_at = now()
       WHERE id = $1 AND workspace_id = $2 AND platform = 'facebook' AND section = 'schedule'
       RETURNING id, external_destination_id AS fb_page_id`,
      [pageId, workspaceId]
    )) as Record<string, unknown>[];

    if (!result || result.length === 0 || !result[0]) {
      return NextResponse.json(
        { error: 'Facebook page not found' },
        { status: 404 }
      );
    }

    // Queued items for a disconnected page are cancelled (the unified
    // vocabulary has no 'skipped'; spec 120 backfilled skipped ->
    // cancelled). Posting times go too: the row is a disconnected
    // stub now (spec 174 1B, the removal rule), and a re-add starts
    // from a clean schedule.
    await dbClient.query(
      `UPDATE queue_items
       SET status = 'cancelled',
           updated_at = now()
       WHERE workspace_id = $1 AND destination_id = $2 AND status = 'queued'`,
      [workspaceId, pageId]
    );
    await dbClient.query(`DELETE FROM posting_slots WHERE destination_id = $1`, [
      pageId,
    ]);
  } else {
    const supabase = (dbClient && 'from' in dbClient ? dbClient : getSupabaseAdminClient()) as SupabaseClient | null;
    if (!supabase) {
      return NextResponse.json({ error: 'Database service unavailable' }, { status: 500 });
    }

    const { data: existing, error: existingError } = await supabase
      .from('destinations')
      .select('metadata')
      .eq('id', pageId)
      .eq('workspace_id', workspaceId)
      .eq('platform', 'facebook')
      .maybeSingle();

    // A genuine database failure is not a missing page: reserve 404
    // for a truly absent row and fail loud (500) on a fetch error.
    if (existingError) {
      logServerError('[pages] Page read failed before disconnect', existingError, {
        source: 'page-disconnect',
        pageId,
      });
      return NextResponse.json(
        { error: 'Failed to disconnect page' },
        { status: 500 }
      );
    }

    if (!existing) {
      return NextResponse.json(
        { error: 'Facebook page not found' },
        { status: 404 }
      );
    }

    const nextMetadata = {
      ...((existing.metadata as Record<string, unknown> | null) ?? {}),
    };
    delete nextMetadata[PAUSED_MARKER_KEY];
    // The removal rule (spec 174 1B): the page's working data goes
    // with the disconnect — tasks are stripped from metadata, the
    // timezone resets, and posting times are deleted below. Identity,
    // followers and the section stay on the row.
    delete nextMetadata.tasks;

    // B2 ordering: cancel queued posts FIRST, then disconnect.
    // The old order disconnected first and ignored the cancel
    // error, returning success while queued posts stayed queued.
    // Cancel-first is the safe order here: a cancel failure leaves
    // the page untouched (retry is clean, no half-done state), and
    // the only half-done state left — cancel succeeded but the
    // disconnect update then fails — is safe to retry, because the
    // disconnect step does not filter on status, so a retry
    // re-runs the (now no-op) cancel and completes the disconnect.
    // The reverse half-done state (disconnected + still-queued)
    // is the dangerous one: those posts could resurface if the
    // page is re-added, and cancel-first can never produce it.
    const { error: cancelError } = await supabase
      .from('queue_items')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('workspace_id', workspaceId)
      .eq('destination_id', pageId)
      .eq('status', 'queued');

    if (cancelError) {
      logServerError('[pages] Queue cancel failed on disconnect', cancelError, {
        source: 'page-disconnect',
        pageId,
      });
      return NextResponse.json(
        { error: 'Failed to disconnect page' },
        { status: 500 }
      );
    }

    const { error: slotsError } = await supabase
      .from('posting_slots')
      .delete()
      .eq('destination_id', pageId);

    if (slotsError) {
      logServerError('[pages] Posting times delete failed on disconnect', slotsError, {
        source: 'page-disconnect',
        pageId,
      });
      return NextResponse.json(
        { error: 'Failed to disconnect page' },
        { status: 500 }
      );
    }

    const { data: updated, error } = await supabase
      .from('destinations')
      .update({
        status: 'disconnected',
        encrypted_destination_token: null,
        timezone: 'UTC',
        metadata: nextMetadata,
        updated_at: new Date().toISOString(),
      })
      .eq('id', pageId)
      .eq('workspace_id', workspaceId)
      .eq('platform', 'facebook')
      .eq('section', 'schedule')
      .select('id, external_destination_id');

    // Same 404 discipline as the read above: an update error is a
    // server failure, not a missing page; only zero updated rows
    // (row vanished between the read and the write) is a 404.
    if (error) {
      logServerError('[pages] Page disconnect update failed', error, {
        source: 'page-disconnect',
        pageId,
      });
      return NextResponse.json(
        { error: 'Failed to disconnect page' },
        { status: 500 }
      );
    }

    if (!updated || updated.length === 0) {
      return NextResponse.json(
        { error: 'Facebook page not found' },
        { status: 404 }
      );
    }

  }

  const responsePayload = DisconnectPageResponseSchema.parse({
    success: true,
    pageId,
  });

  return NextResponse.json(responsePayload);
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string; pageId: string }> }
): Promise<NextResponse> {
  const { subdomain, pageId } = await context.params;
  return handleGetPage(request, subdomain, pageId);
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string; pageId: string }> }
): Promise<NextResponse> {
  const { subdomain, pageId } = await context.params;
  return handleUpdatePage(request, subdomain, pageId);
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string; pageId: string }> }
): Promise<NextResponse> {
  const { subdomain, pageId } = await context.params;
  return handleDisconnectPage(request, subdomain, pageId);
}
