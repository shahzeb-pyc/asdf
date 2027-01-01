import { describe, expect, it, vi } from 'vitest';
import { encryptToken } from '@fbuploadpro/contracts';
import { handlePublishBatch } from './consumers.js';

/**
 * Spec 357 — the publish-time wiring in the Schedule consumer.
 *
 * 6. Queued-before-change: the item was stored while the settings
 *    were OFF, the workspace settings row now says ON — the
 *    publisher must receive the transformed item (caption start +
 *    first comment + pool image), and the stored queue row must NOT
 *    be rewritten (the transform is in-memory only; it must fail if
 *    it ever moves to enqueue).
 * 7. Settings-read failure: the post still publishes with its stored
 *    caption/comment, and the failure is logged loudly.
 * 8. Isolation: another workspace's settings row never applies to
 *    this workspace's post (per-workspace model; fails on the old
 *    account-level read).
 *
 * Modelled on consumers-fallback.test.ts (same row factory, same
 * chain/rpc stubs), with a column-aware maybeSingle so the
 * `workspace_posting_settings` read matches on `workspace_id`.
 */

const MASTER_KEY = 'a'.repeat(64);
const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const DEST_ID = '22222222-2222-4222-8222-222222222222';
const ACCOUNT_ID = '33333333-3333-4333-8333-333333333333';
const WORKSPACE_ID = '44444444-4444-4444-8444-444444444444';
const USER_ID = '55555555-5555-4555-8555-555555555555';

type Row = Record<string, unknown>;

async function makeRows() {
  return {
    queue_items: {
      id: ITEM_ID,
      workspace_id: WORKSPACE_ID,
      destination_id: DEST_ID,
      platform: 'facebook',
      kind: 'video',
      platform_format: 'reel',
      caption: 'Original caption',
      title: null,
      first_comment: 'per-post comment',
      media_item_id: null,
      media_url: null,
      media_storage_key: null,
      link_url: null,
      platform_options: {},
      scheduled_time: null,
      slot_id: null,
      // The claimer marks the row 'publishing' before queueing the
      // message; anything else is skipped by the consumer.
      status: 'publishing',
      claimed_at: null,
      retry_count: 0,
      max_retries: 3,
      error_code: null,
      error_subcode: null,
      error_message: null,
      external_post_id: null,
      external_comment_id: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
    destinations: {
      id: DEST_ID,
      workspace_id: WORKSPACE_ID,
      account_id: ACCOUNT_ID,
      platform: 'facebook',
      external_destination_id: 'page_123',
      section: 'schedule',
      name: 'Test Page',
      handle: null,
      avatar_url: null,
      timezone: 'UTC',
      status: 'active',
      encrypted_destination_token: await encryptToken('dest', MASTER_KEY),
      rate_usage_pct: 0,
      metadata: {},
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
    social_accounts: {
      id: ACCOUNT_ID,
      workspace_id: WORKSPACE_ID,
      user_id: USER_ID,
      platform: 'facebook',
      external_account_id: 'user_1',
      display_name: 'User',
      avatar_url: null,
      status: 'active',
      encrypted_access_token: await encryptToken('user', MASTER_KEY),
      encrypted_refresh_token: null,
      token_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      scopes: null,
      metadata: {},
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
  };
}

interface UpdateCall {
  table: string;
  values: Row;
}

function makeDb(
  rows: Awaited<ReturnType<typeof makeRows>>,
  settings: {
    workspaceRow?: Row | null;
    settingsRow?: Row | null;
    settingsError?: { message: string } | null;
  } = {},
) {
  const updates: UpdateCall[] = [];
  const settles: Record<string, unknown>[] = [];
  const {
    workspaceRow = { id: WORKSPACE_ID, owner_id: USER_ID },
    settingsRow = null,
    settingsError = null,
  } = settings;
  const byTable: Record<string, Row | null> = {
    queue_items: rows.queue_items,
    destinations: rows.destinations,
    social_accounts: rows.social_accounts,
    workspaces: workspaceRow,
    workspace_posting_settings: settingsRow,
  };
  const chain = (table: string) => {
    // Plain record, as in consumers-fallback.test.ts: the builder's
    // methods are assigned below and the test calls it through
    // `as never`, so no precise builder type is needed here.
    const b: Record<string, unknown> = {};
    let eqColumn = '';
    let eqValue: unknown;
    let updateValues: Row | null = null;
    b.select = () => b;
    b.eq = (column: string, value: unknown) => {
      eqColumn = column;
      eqValue = value;
      return b;
    };
    b.neq = () => b;
    b.maybeSingle = async () => {
      if (table === 'workspace_posting_settings' && settingsError) {
        return { data: null, error: settingsError };
      }
      const row = byTable[table];
      const wanted = eqColumn === 'workspace_id' ? (row as { workspace_id?: unknown } | null)?.workspace_id : (row as { id?: unknown } | null)?.id;
      return { data: row && wanted === eqValue ? row : null, error: null };
    };
    b.upsert = async () => ({ error: null });
    b.update = (values: Row) => {
      updateValues = values;
      return b;
    };
    b.then = (resolve: (value: { data: unknown; error: null }) => void) => {
      if (updateValues) {
        updates.push({ table, values: updateValues });
        resolve({ data: [{ id: eqValue }], error: null });
        return;
      }
      resolve({ data: null, error: null });
    };
    return b;
  };
  const db = {
    from: chain,
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      // Spec 355/357: one context round trip. The fake models the
      // RPC's workspace filter exactly: only the destination
      // workspace's settings row rides the context.
      if (fn === 'load_publish_context') {
        const item = rows.queue_items;
        const reachable =
          item.status === 'publishing' && !item.external_post_id;
        return {
          data: {
            item,
            destination: reachable ? rows.destinations : null,
            account: reachable ? rows.social_accounts : null,
            carousel_media: [],
            posting_defaults:
              reachable &&
              !settingsError &&
              settingsRow?.workspace_id === rows.destinations.workspace_id
                ? settingsRow
                : null,
            posting_defaults_error: settingsError
              ? settingsError.message
              : null,
          },
          error: null,
        };
      }
      if (fn === 'settle_publish_outcome') {
        settles.push(args);
        return {
          data: { result: 'settled', refresh_error: null, marker_error: null },
          error: null,
        };
      }
      // Spec 354: attempt ownership is always granted in these fakes.
      if (fn === 'begin_publish_attempt') return { data: 'acquired', error: null };
      return { data: null, error: null };
    }),
  };
  return { db, updates, settles };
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

const SETTINGS_ON: Row = {
  workspace_id: WORKSPACE_ID,
  caption_start_enabled: true,
  caption_start_texts: ['Follow for more'],
  first_comment_enabled: true,
  first_comment_texts: ['Nice one!'],
  first_comment_images: [
    {
      media_item_id: '66666666-6666-4666-8666-666666666666',
      url: 'https://media.example.com/comment.jpg',
      thumbnail_url: null,
    },
  ],
  created_at: '2026-12-08T00:00:00.000Z',
  updated_at: '2026-12-08T00:00:00.000Z',
};

describe('spec 357 posting defaults in handlePublishBatch', () => {
  it('6. queued-before-change: publisher receives the transformed item; the stored row is never rewritten', async () => {
    const rows = await makeRows();
    const { db, updates, settles } = makeDb(rows, { settingsRow: SETTINGS_ON });
    const publish = vi
      .fn()
      .mockResolvedValue({ status: 'published', externalPostId: 'fb_123' });
    const publisher = { platform: 'facebook', publish } as never;
    const { batch, ack } = makeBatch();

    await handlePublishBatch(batch, {
      db: db as never,
      registry: { get: () => publisher } as never,
      masterKey: MASTER_KEY,
      env: {},
    });

    expect(publish).toHaveBeenCalledTimes(1);
    const publishedItem = publish.mock.calls[0][0] as Row;
    expect(publishedItem.caption).toBe('Follow for more Original caption');
    expect(publishedItem.first_comment).toBe('Nice one!');
    expect(publishedItem.first_comment_image_url).toBe(
      'https://media.example.com/comment.jpg'
    );
    // The transform is in-memory only: no update ever writes the
    // transformed caption/comment back to the stored queue row (or
    // the settings row). The consumer's own persist step still
    // updates the row with the published post id — that update must
    // not touch caption or first_comment.
    const captionTouching = updates.filter(
      (u) =>
        'caption' in u.values || 'first_comment' in u.values,
    );
    expect(captionTouching).toEqual([]);
    expect(updates.filter((u) => u.table === 'workspace_posting_settings')).toEqual([]);
    expect(settles.length).toBe(1);
    expect(ack).toHaveBeenCalled();
  });

  it('7. settings-read failure: the post still publishes with stored values, and the failure is logged loudly', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const rows = await makeRows();
      const { db, settles } = makeDb(rows, {
        settingsError: { message: 'boom' },
      });
      const publish = vi
        .fn()
        .mockResolvedValue({ status: 'published', externalPostId: 'fb_123' });
      const publisher = { platform: 'facebook', publish } as never;
      const { batch, ack } = makeBatch();

      await handlePublishBatch(batch, {
        db: db as never,
        registry: { get: () => publisher } as never,
        masterKey: MASTER_KEY,
        env: {},
      });

      expect(publish).toHaveBeenCalledTimes(1);
      const publishedItem = publish.mock.calls[0][0] as Row;
      expect(publishedItem.caption).toBe('Original caption');
      expect(publishedItem.first_comment).toBe('per-post comment');
      expect(settles.length).toBe(1);
      expect(ack).toHaveBeenCalled();
      expect(
        consoleSpy.mock.calls.some((call) =>
          String(call[0]).includes('[posting-defaults]'),
        ),
      ).toBe(true);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('8. isolation: another workspace\'s settings row never applies to this post', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const rows = await makeRows();
      const { db, settles } = makeDb(rows, {
        settingsRow: {
          ...SETTINGS_ON,
          workspace_id: '99999999-9999-4999-8999-999999999999',
        },
      });
      const publish = vi
        .fn()
        .mockResolvedValue({ status: 'published', externalPostId: 'fb_123' });
      const publisher = { platform: 'facebook', publish } as never;
      const { batch, ack } = makeBatch();

      await handlePublishBatch(batch, {
        db: db as never,
        registry: { get: () => publisher } as never,
        masterKey: MASTER_KEY,
        env: {},
      });

      expect(publish).toHaveBeenCalledTimes(1);
      const publishedItem = publish.mock.calls[0][0] as Row;
      expect(publishedItem.caption).toBe('Original caption');
      expect(publishedItem.first_comment).toBe('per-post comment');
      expect(publishedItem.first_comment_image_url ?? null).toBeNull();
      expect(settles.length).toBe(1);
      expect(ack).toHaveBeenCalled();
      expect(
        consoleSpy.mock.calls.some((call) =>
          String(call[0]).includes('[posting-defaults]'),
        ),
      ).toBe(false);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('no settings row: the post publishes with stored values and no error is logged', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const rows = await makeRows();
      const { db, settles } = makeDb(rows, { settingsRow: null });
      const publish = vi
        .fn()
        .mockResolvedValue({ status: 'published', externalPostId: 'fb_123' });
      const publisher = { platform: 'facebook', publish } as never;
      const { batch, ack } = makeBatch();

      await handlePublishBatch(batch, {
        db: db as never,
        registry: { get: () => publisher } as never,
        masterKey: MASTER_KEY,
        env: {},
      });

      expect(publish).toHaveBeenCalledTimes(1);
      const publishedItem = publish.mock.calls[0][0] as Row;
      expect(publishedItem.caption).toBe('Original caption');
      expect(publishedItem.first_comment).toBe('per-post comment');
      expect(settles.length).toBe(1);
      expect(ack).toHaveBeenCalled();
      expect(
        consoleSpy.mock.calls.some((call) =>
          String(call[0]).includes('[posting-defaults]'),
        ),
      ).toBe(false);
    } finally {
      consoleSpy.mockRestore();
    }
  });
});
