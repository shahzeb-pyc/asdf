/**
 * Spec 354 publish-consumer fixture: a fake DB + stub publisher that
 * drive the REAL `handlePublishBatch` consumer code
 * (apps/worker/src/consumers.ts) without touching Graph or Postgres.
 *
 * The fake DB mirrors the semantics the consumer depends on
 * (spec 355 collapsed call shape):
 *   - `load_publish_context` returning item + destination + account
 *     + carousel media + posting-defaults inputs (settings row
 *     absent = defaults off) in one call, populated only for a
 *     publishing item with no stored external post id;
 *   - `begin_publish_attempt` with the migration's row-locked
 *     semantics (check-and-set is synchronous after the simulated
 *     latency, modelling the RPC's FOR UPDATE serialization);
 *   - `settle_publish_outcome` applying the outcome status and
 *     clearing the attempt marker, only from `publishing`, and
 *     returning the settle envelope;
 *   - queue_items updates (persist published post id), heartbeat
 *     upsert.
 * Every DB operation waits `dbLatencyMs` and increments `dbCalls`, so
 * sequential round trips cost what they cost in production shape.
 *
 * The stub publisher waits the per-kind Graph latency and records
 * every call; `publishBehaviour` can override the outcome (classified
 * retry, throw after "Graph success", ...) for idempotency tests.
 */
import { encryptToken } from '@fbuploadpro/contracts';
import type { ConsumerDbClient } from '../src/consumers.js';
import type { PublishQueueMessage } from '../src/claimer.js';

export const FIXTURE_MASTER_KEY = 'a'.repeat(64);
export const FIXTURE_WORKSPACE_ID = '44444444-4444-4444-8444-444444444444';
const DEST_ID = '22222222-2222-4222-8222-222222222222';
const ACCOUNT_ID = '33333333-3333-4333-8333-333333333333';
const USER_ID = '55555555-5555-4555-8555-555555555555';

export type FixtureKind = 'image' | 'carousel' | 'reel';

type Row = Record<string, unknown>;

export interface PublishFixtureOptions {
  /** Simulated latency of one sequential DB round trip. */
  dbLatencyMs: number;
  /** Simulated Graph latency per post type. */
  graphLatencyMs: Record<FixtureKind, number>;
  /**
   * Optional outcome override. Receives the item row and the 1-based
   * call number for that item; return a PublishOutcome-shaped object,
   * or throw to simulate a consumer-side failure. Default: published.
   */
  publishBehaviour?:
    | ((item: Row, callForItem: number) => Promise<Record<string, unknown>>)
    | undefined;
}

export interface PublishFixture {
  db: ConsumerDbClient;
  registry: { get: (platform: string) => unknown };
  masterKey: string;
  items: Map<string, Row>;
  /** Every publisher invocation, in call order. */
  publishCalls: Array<{ itemId: string; kind: string }>;
  /** Every settle RPC argument set, in call order. */
  settles: Array<Record<string, unknown>>;
  /** Publisher completions with wall-clock ms, in completion order. */
  publishCompletions: Array<{ itemId: string; kind: string; at: number }>;
  dbCalls: () => number;
  addItem: (kind: FixtureKind) => Row;
  makeMessage: (
    item: Row,
    lane: 'publish-fast' | 'publish-heavy',
    timestamp?: Date
  ) => Message<PublishQueueMessage> & { acked: boolean };
}

function sleep(ms: number): Promise<void> {
  return ms > 0
    ? new Promise((resolve) => setTimeout(resolve, ms))
    : Promise.resolve();
}

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

export async function makePublishFixture(
  options: PublishFixtureOptions
): Promise<PublishFixture> {
  const now = new Date().toISOString();
  const destination: Row = {
    id: DEST_ID,
    workspace_id: FIXTURE_WORKSPACE_ID,
    account_id: ACCOUNT_ID,
    platform: 'facebook',
    external_destination_id: 'page_123',
    section: 'schedule',
    name: 'Fixture Page',
    handle: null,
    avatar_url: null,
    timezone: 'UTC',
    status: 'active',
    encrypted_destination_token: await encryptToken(
      'page_token',
      FIXTURE_MASTER_KEY
    ),
    rate_usage_pct: 0,
    metadata: {},
    created_at: now,
    updated_at: now,
  };
  const account: Row = {
    id: ACCOUNT_ID,
    workspace_id: FIXTURE_WORKSPACE_ID,
    platform: 'facebook',
    external_account_id: 'user_1',
    display_name: 'Fixture User',
    avatar_url: null,
    encrypted_access_token: await encryptToken('user_token', FIXTURE_MASTER_KEY),
    encrypted_refresh_token: null,
    token_expires_at: '2027-01-01T00:00:00.000Z',
    scopes: null,
    status: 'active',
    metadata: {},
    created_at: now,
    updated_at: now,
  };

  const items = new Map<string, Row>();
  const publishCalls: PublishFixture['publishCalls'] = [];
  const settles: PublishFixture['settles'] = [];
  const publishCompletions: PublishFixture['publishCompletions'] = [];
  const callsPerItem = new Map<string, number>();
  let dbCallCount = 0;
  let itemSeq = 0;
  let messageSeq = 0;

  async function dbOp<T>(fn: () => T): Promise<T> {
    dbCallCount += 1;
    await sleep(options.dbLatencyMs);
    return fn();
  }

  function addItem(kind: FixtureKind): Row {
    itemSeq += 1;
    const item: Row = {
      id: uuid(itemSeq),
      workspace_id: FIXTURE_WORKSPACE_ID,
      destination_id: DEST_ID,
      platform: 'facebook',
      kind: kind === 'reel' ? 'video' : kind,
      platform_format: kind,
      caption: 'Fixture caption',
      title: null,
      first_comment: null,
      media_item_id: null,
      media_url: 'https://media.example.invalid/photo.jpg',
      media_storage_key: null,
      link_url: null,
      platform_options: {},
      scheduled_time: null,
      slot_id: null,
      status: 'publishing',
      claimed_at: new Date().toISOString(),
      retry_count: 0,
      max_retries: 3,
      error_code: null,
      error_subcode: null,
      error_message: null,
      external_post_id: null,
      external_comment_id: null,
      publish_attempt_id: null,
      publish_attempt_started_at: null,
      created_at: now,
      updated_at: now,
    };
    items.set(item.id as string, item);
    return item;
  }

  function carouselMedia(itemId: string): Row[] {
    return [0, 1, 2].map((position) => ({
      id: uuid(900_000 + itemSeq * 10 + position),
      queue_item_id: itemId,
      position,
      media_url: `https://media.example.invalid/${itemId}/${position}.jpg`,
      media_storage_key: null,
      thumbnail_url: null,
      created_at: now,
    }));
  }

  const db = {
    from(table: string) {
      let eqColumn = '';
      let eqValue: unknown = null;
      let updateValues: Row | null = null;
      const builder: Record<string, unknown> = {};
      builder.select = () => builder;
      builder.eq = (column: string, value: unknown) => {
        eqColumn = column;
        eqValue = value;
        return builder;
      };
      builder.neq = () => builder;
      builder.order = () => builder;
      builder.limit = () => builder;
      builder.update = (values: Row) => {
        updateValues = values;
        return builder;
      };
      builder.upsert = () =>
        dbOp(() => ({ data: null, error: null }));
      builder.maybeSingle = () =>
        dbOp(() => {
          if (table === 'queue_items') {
            const row = items.get(eqValue as string);
            return { data: row ? { ...row } : null, error: null };
          }
          if (table === 'destinations') return { data: { ...destination }, error: null };
          if (table === 'social_accounts') return { data: { ...account }, error: null };
          if (table === 'workspaces') {
            return { data: { owner_id: USER_ID }, error: null };
          }
          if (table === 'workspace_posting_settings') return { data: null, error: null };
          return { data: null, error: null };
        });
      builder.then = (
        onFulfilled?: (value: { data: unknown; error: unknown }) => unknown
      ) =>
        dbOp(() => {
          if (updateValues && table === 'queue_items' && eqColumn === 'id') {
            const row = items.get(eqValue as string);
            if (row) Object.assign(row, updateValues);
            return { data: null, error: null };
          }
          if (table === 'queue_item_media') {
            return { data: carouselMedia(eqValue as string), error: null };
          }
          return { data: null, error: null };
        }).then(onFulfilled);
      return builder;
    },
    rpc(fn: string, args: Record<string, unknown> = {}) {
      return dbOp(() => {
        if (fn === 'load_publish_context') {
          const row = items.get(args.p_queue_item_id as string);
          if (!row) {
            return {
              data: {
                item: null,
                destination: null,
                account: null,
                carousel_media: [],
                posting_defaults: null,
                posting_defaults_owner_missing: false,
                posting_defaults_error: null,
              },
              error: null,
            };
          }
          const reachable =
            row.status === 'publishing' && !row.external_post_id;
          return {
            data: {
              item: { ...row },
              destination: reachable ? { ...destination } : null,
              account: reachable ? { ...account } : null,
              carousel_media:
                reachable && row.kind === 'carousel'
                  ? carouselMedia(row.id as string)
                  : [],
              posting_defaults: null,
              posting_defaults_owner_missing: false,
              posting_defaults_error: null,
            },
            error: null,
          };
        }
        if (fn === 'begin_publish_attempt') {
          // Synchronous check-and-set: models the RPC's row lock.
          const row = items.get(args.p_queue_item_id as string);
          if (!row || row.status !== 'publishing') {
            return { data: 'not_publishing', error: null };
          }
          if (row.external_post_id) {
            return { data: 'already_published', error: null };
          }
          const marker = row.publish_attempt_id as string | null;
          const startedAt = row.publish_attempt_started_at as string | null;
          const claimedAt = row.claimed_at as string | null;
          if (
            marker &&
            marker !== args.p_attempt_id &&
            startedAt &&
            (claimedAt ?? startedAt) <= startedAt
          ) {
            return { data: 'attempt_unknown', error: null };
          }
          const stamp = new Date().toISOString();
          row.publish_attempt_id = args.p_attempt_id;
          row.publish_attempt_started_at = stamp;
          row.claimed_at = stamp;
          return { data: 'acquired', error: null };
        }
        if (fn === 'settle_publish_outcome') {
          settles.push({ ...args });
          const row = items.get(args.p_queue_item_id as string);
          if (!row || row.status !== 'publishing') {
            return {
              data: {
                result: 'already_settled',
                refresh_error: null,
                marker_error: null,
              },
              error: null,
            };
          }
          const outcome = args.p_outcome_status as string;
          row.publish_attempt_id = null;
          row.publish_attempt_started_at = null;
          if (outcome === 'published') {
            row.status = 'published';
            row.external_post_id = args.p_external_post_id;
            row.external_comment_id = args.p_external_comment_id;
          } else if (outcome === 'deferred' || outcome === 'queued' || outcome === 'retry') {
            row.status = 'queued';
            row.claimed_at = null;
            if (outcome !== 'deferred') row.retry_count = args.p_retry_count;
          } else {
            row.status = 'failed';
            row.retry_count = args.p_retry_count;
          }
          row.error_code = args.p_error_code ?? null;
          return {
            data: { result: 'settled', refresh_error: null, marker_error: null },
            error: null,
          };
        }
        return { data: null, error: null };
      });
    },
  };

  const publisher = {
    async publish(item: Row): Promise<Record<string, unknown>> {
      const kind = item.platform_format as FixtureKind;
      publishCalls.push({ itemId: item.id as string, kind });
      const callForItem = (callsPerItem.get(item.id as string) ?? 0) + 1;
      callsPerItem.set(item.id as string, callForItem);
      await sleep(options.graphLatencyMs[kind]);
      const outcome = options.publishBehaviour
        ? await options.publishBehaviour(item, callForItem)
        : {
            status: 'published',
            externalPostId: `fb_${item.id as string}`,
            externalCommentId: null,
          };
      publishCompletions.push({
        itemId: item.id as string,
        kind,
        at: Date.now(),
      });
      return outcome;
    },
  };

  function makeMessage(
    item: Row,
    lane: 'publish-fast' | 'publish-heavy',
    timestamp: Date = new Date()
  ): Message<PublishQueueMessage> & { acked: boolean } {
    messageSeq += 1;
    const message = {
      id: `fixture-msg-${messageSeq}`,
      timestamp,
      body: { itemId: item.id as string, platform: 'facebook', lane },
      attempts: 1,
      acked: false,
      ack() {
        message.acked = true;
      },
      retry() {},
    };
    return message as unknown as Message<PublishQueueMessage> & {
      acked: boolean;
    };
  }

  return {
    db: db as unknown as ConsumerDbClient,
    registry: { get: () => publisher },
    masterKey: FIXTURE_MASTER_KEY,
    items,
    publishCalls,
    settles,
    publishCompletions,
    dbCalls: () => dbCallCount,
    addItem,
    makeMessage,
  };
}
