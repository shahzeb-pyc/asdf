/**
 * callSettleRpc — unmatched-flag refresh is best-effort.
 *
 * Every settle recomputes the destination's unmatched-posts flag, but
 * a refresh failure must never fail the settle itself: the error is
 * logged loudly and the message still settles (and acks). These tests
 * reach the settle through the publish idempotency guard — an item
 * that already carries an external post id settles `published` from
 * the stored ids without touching destinations, accounts, tokens, or
 * any publisher — so the refresh branches are exercised in isolation.
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { InternalError } from '@fbuploadpro/contracts';
import { handlePublishBatch, persistPublishedPostId } from './consumers.js';

const ITEM_ID = '11111111-1111-4111-a111-111111111111';
const DEST_ID = '22222222-2222-4222-a222-222222222222';
const WS_ID = '33333333-3333-4333-a333-333333333333';

const ITEM_ROW = {
  id: ITEM_ID,
  workspace_id: WS_ID,
  destination_id: DEST_ID,
  platform: 'facebook',
  kind: 'text',
  platform_format: 'text',
  caption: '',
  title: null,
  first_comment: null,
  media_item_id: null,
  media_url: null,
  media_storage_key: null,
  link_url: null,
  platform_options: {},
  scheduled_time: '2026-10-27T08:00:00.000Z',
  slot_id: null,
  status: 'publishing',
  claimed_at: null,
  retry_count: 0,
  max_retries: 3,
  error_code: null,
  error_subcode: null,
  error_message: null,
  external_post_id: 'fb_post_123',
  external_comment_id: null,
  created_at: '2026-10-27T07:00:00.000Z',
  updated_at: '2026-10-27T07:00:00.000Z',
};

function makeDb(refresh: () => Promise<unknown>) {
  const chain = (table: string) => {
    const b: Record<string, unknown> = {};
    b.select = () => b;
    b.eq = () => b;
    b.upsert = () => Promise.resolve({ error: null });
    b.maybeSingle = () =>
      Promise.resolve(
        table === 'queue_items' ? { data: ITEM_ROW, error: null } : { data: null, error: null }
      );
    return b;
  };
  return {
    from: chain,
    rpc: vi.fn(async (fn: string) => {
      // Spec 355: context load (item carries a stored post id, so
      // destination/account stay null) + settle wrapper, whose
      // envelope carries the best-effort refresh failure.
      if (fn === 'load_publish_context') {
        return {
          data: {
            item: ITEM_ROW,
            destination: null,
            account: null,
            carousel_media: [],
            posting_defaults: null,
            posting_defaults_error: null,
          },
          error: null,
        };
      }
      if (fn === 'settle_publish_outcome') {
        let refreshError: string | null = null;
        try {
          const result = (await refresh()) as { error?: unknown };
          if (result?.error) {
            refreshError =
              result.error instanceof Error
                ? result.error.message
                : String(result.error);
          }
        } catch (err) {
          refreshError = err instanceof Error ? err.message : String(err);
        }
        return {
          data: { result: 'settled', refresh_error: refreshError, marker_error: null },
          error: null,
        };
      }
      return { data: null, error: null };
    }),
  };
}

function makeBatch() {
  const ack = vi.fn();
  return {
    batch: {
      messages: [
        {
          id: 'msg-1',
          body: { itemId: ITEM_ID, platform: 'facebook', lane: 'fast' },
          ack,
        },
      ],
      queue: 'publish-fast',
    } as never,
    ack,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('settle unmatched-flag refresh failures', () => {
  it('settles and acks when the refresh RPC returns an error', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const db = makeDb(async () => ({ error: new Error('refresh boom') }));
    const { batch, ack } = makeBatch();

    await handlePublishBatch(batch, { db: db as never, registry: {} as never, env: {} });

    expect(ack).toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining('unmatched-flag refresh failed'),
      expect.anything()
    );
  });

  it('settles and acks when the refresh RPC throws', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const db = makeDb(async () => {
      throw new InternalError('refresh threw');
    });
    const { batch, ack } = makeBatch();

    await handlePublishBatch(batch, { db: db as never, registry: {} as never, env: {} });

    expect(ack).toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining('unmatched-flag refresh failed'),
      expect.anything()
    );
  });
});

describe('persistPublishedPostId', () => {
  function makeUpdateDb(result: { error: unknown }) {
    const calls: Array<{ table: string; values: unknown; id: unknown }> = [];
    return {
      calls,
      from: (table: string) => ({
        update: (values: Record<string, unknown>) => ({
          eq: (_column: string, id: unknown) => {
            calls.push({ table, values, id });
            return Promise.resolve({ data: null, error: result.error });
          },
        }),
      }),
    };
  }

  it('writes the platform ids onto the queue row', async () => {
    const db = makeUpdateDb({ error: null });
    await persistPublishedPostId(db as never, ITEM_ID, 'fb_post_999', 'fb_comment_1');
    expect(db.calls).toEqual([
      {
        table: 'queue_items',
        values: { external_post_id: 'fb_post_999', external_comment_id: 'fb_comment_1' },
        id: ITEM_ID,
      },
    ]);
  });

  it('logs loudly but does not throw when the persist fails', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const db = makeUpdateDb({ error: new Error('persist boom') });
    // The settle RPC carries the same ids, so a single persist failure
    // must not fail the publish — but it must never pass silently.
    await expect(
      persistPublishedPostId(db as never, ITEM_ID, 'fb_post_999', null),
    ).resolves.toBeUndefined();
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining('failed to persist published post id'),
      expect.anything()
    );
  });
});

describe('spec 364 settle recheck marker threading', () => {
  const marker = {
    kind: 'feed' as const,
    caption: 'The 361-Foot Submarine',
    knownVideoId: null,
    attemptStartedAt: '2026-12-30T00:01:00.000Z',
    notBefore: '2026-12-30T01:01:00.000Z',
    recheckCount: 1,
    inconclusiveCount: 0,
  };
  const item = {
    ...ITEM_ROW,
    external_post_id: null,
    publish_recheck: marker,
  } as never;

  it('retry outcome carrying a marker sends p_publish_recheck', async () => {
    const { mapPublishOutcomeToSettleArgs } = await import('./consumers.js');
    const args = mapPublishOutcomeToSettleArgs(item, {
      status: 'retry',
      error: {
        kind: 'retryable',
        code: 'publish_recheck_required',
        message: 'not found immediately',
      },
      retryDelaySeconds: 3600,
      publishRecheck: marker,
    });
    expect(args.p_outcome_status).toBe('queued');
    expect(args.p_publish_recheck).toEqual(marker);
  });

  it('outcome without a marker omits the argument (RPC default clears)', async () => {
    const { mapPublishOutcomeToSettleArgs } = await import('./consumers.js');
    const args = mapPublishOutcomeToSettleArgs(item, {
      status: 'published',
      externalPostId: 'post_1',
    });
    expect('p_publish_recheck' in args).toBe(false);
  });

  it('readiness deferral preserves a stored marker', async () => {
    const { buildDeferSettleArgs } = await import('./consumers.js');
    const args = buildDeferSettleArgs(item, {
      code: 'destination_not_active',
      message: 'deferred',
      retryDelaySeconds: 300,
    });
    expect(args.p_publish_recheck).toEqual(marker);
  });
});
