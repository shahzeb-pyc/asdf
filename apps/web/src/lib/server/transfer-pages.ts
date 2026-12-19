/**
 * Transfer pages to another connected account (spec 350).
 *
 * One service behind both routes (single page + bulk account). The
 * page's section copies move in place via the
 * `transfer_destination_page` RPC (one transaction per page), so
 * queues, posting times, ADU automation, mirrors and follower
 * history survive. This layer owns everything that must happen
 * outside that transaction:
 *
 * - target account load + status gate (connected accounts only),
 * - Graph verification against the target account's /me/accounts
 *   (external page id + page token + CREATE_CONTENT/MANAGE task —
 *   never a name match), one fetch shared by a whole bulk request,
 * - the entitlement cap gate for copies that would reactivate from
 *   `disconnected` (moving active copies never changes usage: it is
 *   keyed per section copy),
 * - per-page reason codes, reported honestly in bulk partial success.
 *
 * Both database paths (Supabase production + legacy SQL) call the
 * same RPC — one data model, one set of semantics.
 */
import {
  decryptToken,
  encryptToken,
  facebookAvatarFromPicture,
  fetchAllFacebookPages,
  getTokenEncryptionKey,
  TransferDestinationPageInputSchema,
  TransferDestinationPageResultSchema,
  TRANSFER_PAGES_BULK_MAX_PAGES,
  type Database,
  type DatabaseClient,
  type FacebookGraphPageItem,
  type Section,
  type TransferPageReason,
  type TransferPageResult,
} from '@fbuploadpro/contracts';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAdminClient } from '@/lib/auth/clients';
import {
  getEntitlement,
  registerUsage,
  type Entitlement,
} from '@/lib/billing/entitlement';
import { getBillingAdminClient } from '@/lib/billing/route-helpers';
import {
  isTokenDeadGraphStatus,
  markAccountConnectionError,
} from '@/lib/connect/account-probe';
import { isLegacyClient } from '@/lib/route-auth';
import { logServerError } from '@/lib/server-analytics';

export type TransferDbClient =
  | DatabaseClient
  | SupabaseClient<Database>
  | SupabaseClient
  | null
  | undefined;

/** HTTP-shaped failure the routes translate verbatim. */
export class TransferHttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface TransferPagesDeps {
  fetchGraphPages: typeof fetchAllFacebookPages;
  getBillingClient: () => SupabaseClient | null;
  readEntitlement: (
    client: SupabaseClient,
    userId: string
  ) => Promise<Entitlement>;
  registerReactivatedUsage: typeof registerUsage;
  encryptionKey: () => string;
}

const defaultDeps: TransferPagesDeps = {
  fetchGraphPages: fetchAllFacebookPages,
  getBillingClient: getBillingAdminClient,
  readEntitlement: (client, userId) => getEntitlement(client, userId),
  registerReactivatedUsage: registerUsage,
  encryptionKey: getTokenEncryptionKey,
};

export interface TransferContext {
  client: TransferDbClient;
  workspaceId: string;
  actorUserId: string;
  actorRole: string;
  deps?: Partial<TransferPagesDeps>;
}

interface AccountRow {
  id: string;
  displayName: string;
  status: string;
  encryptedAccessToken: string | null;
}

interface DestinationCopy {
  id: string;
  accountId: string;
  externalPageId: string;
  section: Section;
  name: string;
  avatarUrl: string | null;
  status: string;
  fbStatus: string | null;
}

const COPY_COLUMNS =
  'id, account_id, external_destination_id, section, name, avatar_url, status, metadata';
const PAGE_ROW_LIMIT = 10_000;
const GRAPH_FIELDS =
  'id,name,category,tasks,access_token,followers_count,picture{url,is_silhouette}';
/** 50 Graph pages x 100 = 5,000 pages verified in one fetch. */
const GRAPH_MAX_PAGES = 50;
const USAGE_FEATURE_BY_SECTION: Record<Section, string> = {
  schedule: 'destination-queue',
  adu: 'auto-download-upload',
  mirror: 'tiktok-mirror',
};

function resolveSupabase(client: TransferDbClient): SupabaseClient {
  const supabase =
    client && 'from' in client
      ? (client as SupabaseClient)
      : getSupabaseAdminClient();
  if (!supabase) {
    throw new TransferHttpError(
      500,
      'DATABASE_UNAVAILABLE',
      'Database service unavailable. Please try again.'
    );
  }
  return supabase as SupabaseClient;
}

function resolveLegacy(client: TransferDbClient): DatabaseClient | null {
  return isLegacyClient(client ?? undefined)
    ? (client as DatabaseClient)
    : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function copyFromRow(raw: unknown): DestinationCopy {
  const row = asRecord(raw);
  const metadata = asRecord(row?.['metadata']);
  const section = row?.['section'];
  if (
    !row ||
    typeof row['id'] !== 'string' ||
    typeof row['account_id'] !== 'string' ||
    typeof row['external_destination_id'] !== 'string' ||
    (section !== 'schedule' && section !== 'adu' && section !== 'mirror') ||
    typeof row['name'] !== 'string' ||
    typeof row['status'] !== 'string'
  ) {
    throw new Error('Malformed destination row while loading transfer copies');
  }
  return {
    id: row['id'],
    accountId: row['account_id'],
    externalPageId: row['external_destination_id'],
    section,
    name: row['name'],
    avatarUrl:
      typeof row['avatar_url'] === 'string' ? row['avatar_url'] : null,
    status: row['status'],
    fbStatus:
      typeof metadata?.['fb_status'] === 'string'
        ? metadata['fb_status']
        : null,
  };
}

async function loadAccount(
  ctx: TransferContext,
  accountId: string
): Promise<AccountRow | null> {
  const legacy = resolveLegacy(ctx.client);
  let raw: unknown;
  if (legacy) {
    const rows = await legacy.query(
      "SELECT id, display_name, status, encrypted_access_token FROM social_accounts WHERE id = $1 AND workspace_id = $2 AND platform = 'facebook'",
      [accountId, ctx.workspaceId]
    );
    raw = Array.isArray(rows) ? rows[0] : undefined;
  } else {
    const supabase = resolveSupabase(ctx.client);
    const { data, error } = await supabase
      .from('social_accounts')
      .select('id, display_name, status, encrypted_access_token')
      .eq('id', accountId)
      .eq('workspace_id', ctx.workspaceId)
      .eq('platform', 'facebook')
      .maybeSingle();
    if (error) {
      throw new Error(`Failed to load account: ${error.message}`);
    }
    raw = data ?? undefined;
  }
  const row = asRecord(raw);
  if (!row || typeof row['id'] !== 'string') return null;
  return {
    id: row['id'],
    displayName:
      typeof row['display_name'] === 'string' ? row['display_name'] : '',
    status: typeof row['status'] === 'string' ? row['status'] : '',
    encryptedAccessToken:
      typeof row['encrypted_access_token'] === 'string'
        ? row['encrypted_access_token']
        : null,
  };
}

async function loadCopiesForPages(
  ctx: TransferContext,
  externalPageIds: string[]
): Promise<DestinationCopy[]> {
  if (externalPageIds.length === 0) return [];
  const legacy = resolveLegacy(ctx.client);
  const copies: DestinationCopy[] = [];
  if (legacy) {
    const rows = await legacy.query(
      `SELECT ${COPY_COLUMNS} FROM destinations
        WHERE workspace_id = $1 AND platform = 'facebook'
          AND external_destination_id = ANY($2::text[])
          AND section IN ('schedule', 'adu', 'mirror')
        ORDER BY external_destination_id, section
        LIMIT ${PAGE_ROW_LIMIT + 1}`,
      [ctx.workspaceId, externalPageIds]
    );
    for (const row of Array.isArray(rows) ? rows : []) {
      copies.push(copyFromRow(row));
    }
  } else {
    const supabase = resolveSupabase(ctx.client);
    for (let i = 0; i < externalPageIds.length; i += 200) {
      const chunk = externalPageIds.slice(i, i + 200);
      for (let page = 0; ; page++) {
        const from = page * 1000;
        const { data, error } = await supabase
          .from('destinations')
          .select(COPY_COLUMNS)
          .eq('workspace_id', ctx.workspaceId)
          .eq('platform', 'facebook')
          .in('external_destination_id', chunk)
          .in('section', ['schedule', 'adu', 'mirror'])
          .order('external_destination_id', { ascending: true })
          .order('section', { ascending: true })
          .range(from, from + 999);
        if (error) {
          throw new Error(`Failed to load page copies: ${error.message}`);
        }
        const slice = Array.isArray(data) ? data : [];
        for (const row of slice) copies.push(copyFromRow(row));
        if (slice.length < 1000) break;
        if (copies.length > PAGE_ROW_LIMIT) break;
      }
    }
  }
  if (copies.length > PAGE_ROW_LIMIT) {
    throw new TransferHttpError(
      500,
      'TOO_MANY_PAGE_COPIES',
      'Too many page copies to transfer reliably. Please contact support.'
    );
  }
  return copies;
}

/** Distinct pages with at least one copy under the source account. */
async function loadAccountPageIds(
  ctx: TransferContext,
  sourceAccountId: string
): Promise<string[]> {
  const legacy = resolveLegacy(ctx.client);
  const ids = new Set<string>();
  if (legacy) {
    const rows = await legacy.query<{ external_destination_id: string }>(
      `SELECT DISTINCT external_destination_id FROM destinations
        WHERE workspace_id = $1 AND account_id = $2 AND platform = 'facebook'
          AND section IN ('schedule', 'adu', 'mirror')
        ORDER BY external_destination_id
        LIMIT ${TRANSFER_PAGES_BULK_MAX_PAGES + 1}`,
      [ctx.workspaceId, sourceAccountId]
    );
    for (const row of Array.isArray(rows) ? rows : []) {
      ids.add(row.external_destination_id);
    }
  } else {
    const supabase = resolveSupabase(ctx.client);
    for (let page = 0; ; page++) {
      const from = page * 1000;
      const { data, error } = await supabase
        .from('destinations')
        .select('external_destination_id')
        .eq('workspace_id', ctx.workspaceId)
        .eq('account_id', sourceAccountId)
        .eq('platform', 'facebook')
        .in('section', ['schedule', 'adu', 'mirror'])
        .order('external_destination_id', { ascending: true })
        .range(from, from + 999);
      if (error) {
        throw new Error(`Failed to load account pages: ${error.message}`);
      }
      const slice = (Array.isArray(data) ? data : []) as Array<{
        external_destination_id: string;
      }>;
      for (const row of slice) ids.add(row.external_destination_id);
      if (slice.length < 1000) break;
      if (ids.size > TRANSFER_PAGES_BULK_MAX_PAGES) break;
    }
  }
  return [...ids];
}

async function loadDestinationExternalId(
  ctx: TransferContext,
  destinationId: string
): Promise<string | null> {
  const legacy = resolveLegacy(ctx.client);
  if (legacy) {
    const rows = await legacy.query<{ external_destination_id: string }>(
      "SELECT external_destination_id FROM destinations WHERE id = $1 AND workspace_id = $2 AND platform = 'facebook' AND section IN ('schedule', 'adu', 'mirror')",
      [destinationId, ctx.workspaceId]
    );
    return Array.isArray(rows) && rows[0]
      ? rows[0].external_destination_id
      : null;
  }
  const supabase = resolveSupabase(ctx.client);
  const { data, error } = await supabase
    .from('destinations')
    .select('external_destination_id')
    .eq('id', destinationId)
    .eq('workspace_id', ctx.workspaceId)
    .eq('platform', 'facebook')
    .in('section', ['schedule', 'adu', 'mirror'])
    .maybeSingle();
  if (error) {
    throw new Error(`Failed to load page: ${error.message}`);
  }
  return data?.external_destination_id ?? null;
}

interface GraphVerification {
  pagesById: Map<string, FacebookGraphPageItem>;
  complete: boolean;
}

async function verifyTargetGraph(
  ctx: TransferContext,
  deps: TransferPagesDeps,
  target: AccountRow
): Promise<GraphVerification> {
  if (!target.encryptedAccessToken) {
    throw new TransferHttpError(
      409,
      'TARGET_ACCOUNT_NOT_CONNECTED',
      'That account is not connected. Reconnect it, then try again.'
    );
  }
  let rawToken: string;
  try {
    rawToken = await decryptToken(
      target.encryptedAccessToken,
      deps.encryptionKey()
    );
  } catch (err) {
    logServerError('[transfer-pages] Failed to decrypt target account', err, {
      source: 'transfer-pages',
      workspaceId: ctx.workspaceId,
    });
    throw new TransferHttpError(
      500,
      'TARGET_ACCOUNT_UNREADABLE',
      "That account's connection could not be read. Reconnect it, then try again."
    );
  }
  let fetched: Awaited<ReturnType<typeof fetchAllFacebookPages>>;
  try {
    fetched = await deps.fetchGraphPages(
      rawToken,
      GRAPH_FIELDS,
      GRAPH_MAX_PAGES
    );
  } catch (err: unknown) {
    const status =
      err !== null &&
      typeof err === 'object' &&
      'status' in err &&
      typeof err.status === 'number'
        ? err.status
        : 500;
    logServerError('[transfer-pages] Graph verification failed', err, {
      source: 'transfer-pages',
      workspaceId: ctx.workspaceId,
    });
    if (isTokenDeadGraphStatus(status)) {
      await markAccountConnectionError(ctx.client, ctx.workspaceId, target.id);
      throw new TransferHttpError(
        409,
        'TARGET_ACCOUNT_NOT_CONNECTED',
        'That account is not connected. Reconnect it, then try again.'
      );
    }
    throw new TransferHttpError(
      502,
      'FACEBOOK_UNREACHABLE',
      'Facebook could not be reached to verify the page. Please try again.'
    );
  }
  const pagesById = new Map<string, FacebookGraphPageItem>();
  for (const page of fetched.pages) {
    if (page.id) pagesById.set(String(page.id), page);
  }
  return { pagesById, complete: !fetched.truncated };
}

async function callTransferRpc(
  ctx: TransferContext,
  args: {
    externalPageId: string;
    targetAccountId: string;
    idempotencyKey: string;
    page: unknown;
  }
): Promise<{
  reason: string;
  destinationIds: string[];
  sections: Section[];
}> {
  const legacy = resolveLegacy(ctx.client);
  let raw: unknown;
  if (legacy) {
    const rows = await legacy.query(
      'SELECT reason, destination_ids, sections FROM public.transfer_destination_page($1, $2, $3, $4, $5, $6::jsonb)',
      [
        ctx.workspaceId,
        args.externalPageId,
        args.targetAccountId,
        ctx.actorUserId,
        args.idempotencyKey,
        JSON.stringify(args.page),
      ]
    );
    raw = Array.isArray(rows) ? rows[0] : undefined;
  } else {
    const supabase = resolveSupabase(ctx.client);
    const { data, error } = await supabase.rpc('transfer_destination_page', {
      p_workspace_id: ctx.workspaceId,
      p_external_page_id: args.externalPageId,
      p_target_account_id: args.targetAccountId,
      p_actor_user_id: ctx.actorUserId,
      p_idempotency_key: args.idempotencyKey,
      p_page: args.page,
    });
    if (error) {
      throw new Error(`Failed to transfer page: ${error.message}`);
    }
    raw = Array.isArray(data) ? data[0] : data;
  }
  const parsed = TransferDestinationPageResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error('Malformed transfer result from database', {
      cause: parsed.error,
    });
  }
  return {
    reason: parsed.data.reason,
    destinationIds: parsed.data.destination_ids,
    sections: parsed.data.sections,
  };
}

interface PageWork {
  externalPageId: string;
  copies: DestinationCopy[];
}

function pageResult(
  work: PageWork,
  reason: TransferPageReason,
  sections?: Section[]
): TransferPageResult {
  const first = work.copies[0];
  return {
    externalPageId: work.externalPageId,
    pageName: first?.name ?? work.externalPageId,
    profilePictureUrl: first?.avatarUrl ?? null,
    sections:
      sections ??
      [...new Set(work.copies.map((copy) => copy.section))].sort((a, b) =>
        a.localeCompare(b)
      ),
    reason,
  };
}

function reactivatingCopies(
  work: PageWork,
  targetAccountId: string
): DestinationCopy[] {
  void targetAccountId;
  return work.copies.filter(
    (copy) => copy.status === 'disconnected' && copy.fbStatus !== 'paused'
  );
}

/** Copy ids with a publish in flight (queue or ADU job). */
async function loadPublishingCopyIds(
  ctx: TransferContext,
  copyIds: string[]
): Promise<Set<string>> {
  const publishing = new Set<string>();
  if (copyIds.length === 0) return publishing;
  const legacy = resolveLegacy(ctx.client);
  if (legacy) {
    const queueRows = await legacy.query<{ destination_id: string }>(
      "SELECT DISTINCT destination_id FROM queue_items WHERE destination_id = ANY($1::uuid[]) AND status = 'publishing'",
      [copyIds]
    );
    for (const row of Array.isArray(queueRows) ? queueRows : []) {
      publishing.add(row.destination_id);
    }
    const aduRows = await legacy.query<{ destination_id: string }>(
      `SELECT DISTINCT c.destination_id FROM adu_posting_jobs j
         JOIN adu_configs c ON c.id = j.config_id
        WHERE c.destination_id = ANY($1::uuid[]) AND j.status = 'publishing'`,
      [copyIds]
    );
    for (const row of Array.isArray(aduRows) ? aduRows : []) {
      publishing.add(row.destination_id);
    }
    return publishing;
  }
  const supabase = resolveSupabase(ctx.client);
  const { data: queueRows, error: queueError } = await supabase
    .from('queue_items')
    .select('destination_id')
    .in('destination_id', copyIds)
    .eq('status', 'publishing');
  if (queueError) {
    throw new Error(`Failed to check publishing queue: ${queueError.message}`);
  }
  for (const row of (queueRows ?? []) as Array<{ destination_id: string }>) {
    publishing.add(row.destination_id);
  }
  const { data: configs, error: configError } = await supabase
    .from('adu_configs')
    .select('id, destination_id')
    .in('destination_id', copyIds);
  if (configError) {
    throw new Error(`Failed to check ADU configs: ${configError.message}`);
  }
  const configRows = (configs ?? []) as Array<{
    id: string;
    destination_id: string;
  }>;
  if (configRows.length > 0) {
    const { data: jobs, error: jobError } = await supabase
      .from('adu_posting_jobs')
      .select('config_id')
      .in(
        'config_id',
        configRows.map((config) => config.id)
      )
      .eq('status', 'publishing');
    if (jobError) {
      throw new Error(`Failed to check ADU jobs: ${jobError.message}`);
    }
    const busyConfigIds = new Set(
      ((jobs ?? []) as Array<{ config_id: string }>).map(
        (job) => job.config_id
      )
    );
    for (const config of configRows) {
      if (busyConfigIds.has(config.id)) publishing.add(config.destination_id);
    }
  }
  return publishing;
}

async function transferPages(
  ctx: TransferContext,
  targetAccountId: string,
  idempotencyKey: string,
  works: PageWork[]
): Promise<{ target: AccountRow; results: TransferPageResult[] }> {
  const deps: TransferPagesDeps = { ...defaultDeps, ...ctx.deps };
  const target = await loadAccount(ctx, targetAccountId);
  if (!target) {
    throw new TransferHttpError(
      404,
      'TARGET_ACCOUNT_NOT_FOUND',
      'That account was not found in this workspace.'
    );
  }
  if (target.status !== 'active') {
    throw new TransferHttpError(
      409,
      'TARGET_ACCOUNT_NOT_CONNECTED',
      'That account is not connected. Reconnect it, then try again.'
    );
  }

  const graph = await verifyTargetGraph(ctx, deps, target);

  // Entitlement cap gate, read once per request and only when some
  // copy would reactivate. Admins exempt; a missing billing client
  // skips with a log — the pages/import gate rule.
  let capRemaining: number | null = null;
  let billingClient: SupabaseClient | null = null;
  const anyReactivating = works.some(
    (work) => reactivatingCopies(work, targetAccountId).length > 0
  );
  if (anyReactivating && ctx.actorRole !== 'admin') {
    billingClient = deps.getBillingClient();
    if (billingClient) {
      const entitlement = await deps.readEntitlement(
        billingClient,
        ctx.actorUserId
      );
      capRemaining =
        entitlement.period && entitlement.canPost
          ? entitlement.counts.facebook - entitlement.usage.facebook
          : 0;
    } else {
      logServerError(
        '[billing] transfer-pages cap gate skipped: no billing client',
        null,
        { source: 'billing', workspaceId: ctx.workspaceId }
      );
    }
  }

  const results: TransferPageResult[] = [];
  for (const work of works) {
    const graphPage = graph.pagesById.get(work.externalPageId);
    if (!graphPage) {
      results.push(
        pageResult(
          work,
          graph.complete
            ? 'not_on_target_account'
            : 'verification_incomplete'
        )
      );
      continue;
    }
    if (!graphPage.access_token) {
      results.push(pageResult(work, 'no_page_token'));
      continue;
    }
    const tasks = Array.isArray(graphPage.tasks) ? graphPage.tasks : [];
    if (!tasks.includes('CREATE_CONTENT') && !tasks.includes('MANAGE')) {
      results.push(pageResult(work, 'insufficient_tasks'));
      continue;
    }

    // Known blocks are decided before any usage registration, so a
    // refused page never leaves a usage row behind. The RPC
    // re-checks both under row locks for races. Conflict is any
    // section with more than one copy, under any accounts — on the
    // target plus elsewhere, or duplicates under two non-target
    // accounts; a single copy is fine wherever it sits.
    const copiesPerSection = new Map<string, number>();
    for (const copy of work.copies) {
      copiesPerSection.set(
        copy.section,
        (copiesPerSection.get(copy.section) ?? 0) + 1
      );
    }
    const hasConflict = [...copiesPerSection.values()].some(
      (count) => count > 1
    );
    if (hasConflict) {
      results.push(pageResult(work, 'conflict_existing_copy'));
      continue;
    }
    const publishingIds = await loadPublishingCopyIds(
      ctx,
      work.copies.map((copy) => copy.id)
    );
    if (publishingIds.size > 0) {
      results.push(pageResult(work, 'publishing_in_flight'));
      continue;
    }

    const reactivating = reactivatingCopies(work, targetAccountId);
    if (capRemaining !== null && reactivating.length > capRemaining) {
      results.push(pageResult(work, 'cap_reached'));
      continue;
    }

    // Register reactivated copies before the move: if the RPC then
    // refuses (race), the usage row links to a still-disconnected
    // copy and stays excluded from the count, so nothing over-counts.
    if (billingClient && reactivating.length > 0) {
      for (const copy of reactivating) {
        await deps.registerReactivatedUsage(
          billingClient,
          ctx.actorUserId,
          'facebook',
          work.externalPageId,
          USAGE_FEATURE_BY_SECTION[copy.section],
          copy.id
        );
      }
    }

    const avatar = facebookAvatarFromPicture(
      graphPage.picture as Parameters<typeof facebookAvatarFromPicture>[0]
    );
    const followers =
      typeof graphPage.followers_count === 'number' &&
      Number.isFinite(graphPage.followers_count)
        ? Math.max(0, Math.floor(graphPage.followers_count))
        : null;
    const pageInput = TransferDestinationPageInputSchema.parse({
      encryptedPageToken: await encryptToken(
        graphPage.access_token,
        deps.encryptionKey()
      ),
      pageName: (graphPage.name ?? work.copies[0]?.name ?? 'Page').slice(
        0,
        255
      ),
      avatarUrl: avatar.kind === 'url' ? avatar.url : null,
      refreshAvatar: avatar.kind !== 'missing',
      category: graphPage.category?.slice(0, 255) ?? null,
      tasks: tasks.slice(0, 32),
      currentFollowers: followers,
    });

    const rpc = await callTransferRpc(ctx, {
      externalPageId: work.externalPageId,
      targetAccountId,
      idempotencyKey,
      page: pageInput,
    });

    if (rpc.reason === 'not_found') {
      results.push(pageResult(work, 'verification_incomplete'));
      continue;
    }
    if (rpc.reason === 'target_not_active') {
      throw new TransferHttpError(
        409,
        'TARGET_ACCOUNT_NOT_CONNECTED',
        'That account is not connected. Reconnect it, then try again.'
      );
    }
    const reason = rpc.reason as TransferPageReason;
    if (reason === 'transferred' && capRemaining !== null) {
      capRemaining -= reactivating.length;
    }
    const result = pageResult(work, reason, rpc.sections);
    if (reason === 'transferred' && graphPage.name) {
      result.pageName = graphPage.name.slice(0, 255);
    }
    results.push(result);
  }

  return { target, results };
}

export async function transferSinglePage(
  ctx: TransferContext,
  args: {
    destinationId: string;
    targetAccountId: string;
    idempotencyKey: string;
  }
): Promise<{ target: AccountRow; result: TransferPageResult }> {
  const externalPageId = await loadDestinationExternalId(
    ctx,
    args.destinationId
  );
  if (!externalPageId) {
    throw new TransferHttpError(
      404,
      'PAGE_NOT_FOUND',
      'That page was not found in this workspace.'
    );
  }
  const copies = await loadCopiesForPages(ctx, [externalPageId]);
  if (copies.length === 0) {
    throw new TransferHttpError(
      404,
      'PAGE_NOT_FOUND',
      'That page was not found in this workspace.'
    );
  }
  const { target, results } = await transferPages(
    ctx,
    args.targetAccountId,
    args.idempotencyKey,
    [{ externalPageId, copies }]
  );
  const result = results[0];
  if (!result) throw new Error('Transfer produced no result');
  return { target, result };
}

export async function transferAccountPages(
  ctx: TransferContext,
  args: {
    sourceAccountId: string;
    targetAccountId: string;
    idempotencyKey: string;
  }
): Promise<{ target: AccountRow; results: TransferPageResult[] }> {
  if (args.sourceAccountId === args.targetAccountId) {
    throw new TransferHttpError(
      400,
      'SAME_ACCOUNT',
      'Pick a different account to transfer the pages to.'
    );
  }
  const source = await loadAccount(ctx, args.sourceAccountId);
  if (!source) {
    throw new TransferHttpError(
      404,
      'SOURCE_ACCOUNT_NOT_FOUND',
      'That account was not found in this workspace.'
    );
  }
  const externalPageIds = await loadAccountPageIds(ctx, args.sourceAccountId);
  if (externalPageIds.length > TRANSFER_PAGES_BULK_MAX_PAGES) {
    throw new TransferHttpError(
      400,
      'TOO_MANY_PAGES',
      `This account has more than ${TRANSFER_PAGES_BULK_MAX_PAGES} pages. Transfer them in smaller groups from each page, or contact support.`
    );
  }
  const copies = await loadCopiesForPages(ctx, externalPageIds);
  const byPage = new Map<string, DestinationCopy[]>();
  for (const copy of copies) {
    const list = byPage.get(copy.externalPageId) ?? [];
    list.push(copy);
    byPage.set(copy.externalPageId, list);
  }
  const works: PageWork[] = externalPageIds
    .filter((id) => (byPage.get(id) ?? []).length > 0)
    .map((id) => ({ externalPageId: id, copies: byPage.get(id) ?? [] }));
  return transferPages(ctx, args.targetAccountId, args.idempotencyKey, works);
}
