/**
 * Spec 354 — publish attempt ownership + backlog visibility.
 *
 * Proves the idempotency contract at the raised heavy concurrency:
 * concurrent duplicate delivery publishes exactly once; a redelivery
 * whose previous attempt outcome is unknown never republishes (loud
 * recoverable state instead); a classified retry outcome clears the
 * attempt so the re-claimed item publishes normally; an acquire RPC
 * failure leaves the message un-acked; and a queue wait past the
 * backlog age is loud (log + PostHog event).
 *
 * Graph is stubbed via the publish fixture; no real post is made.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InternalError } from '@fbuploadpro/contracts';
import { handlePublishBatch } from './consumers.js';
import {
  makePublishFixture,
  type PublishFixture,
} from '../load-harness/publish-fixture.js';

async function makeFixture(
  publishBehaviour?: Parameters<typeof makePublishFixture>[0]['publishBehaviour']
): Promise<PublishFixture> {
  return makePublishFixture({
    dbLatencyMs: 0,
    graphLatencyMs: { image: 30, carousel: 30, reel: 30 },
    publishBehaviour,
  });
}

function deps(fixture: PublishFixture, env: Record<string, string> = {}) {
  return {
    db: fixture.db,
    registry: fixture.registry as never,
    masterKey: fixture.masterKey,
    env,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('spec 354 publish attempt ownership', () => {
  it('concurrent duplicate delivery publishes exactly once', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fixture = await makeFixture();
    const item = fixture.addItem('reel');
    const first = fixture.makeMessage(item, 'publish-heavy');
    const second = fixture.makeMessage(item, 'publish-heavy');

    await Promise.all([
      handlePublishBatch(
        { queue: 'publish-heavy', messages: [first] } as never,
        deps(fixture)
      ),
      handlePublishBatch(
        { queue: 'publish-heavy', messages: [second] } as never,
        deps(fixture)
      ),
    ]);

    expect(fixture.publishCalls).toHaveLength(1);
    expect(first.acked).toBe(true);
    expect(second.acked).toBe(true);
    expect(item.status).toBe('published');
    expect(item.external_post_id).toBe(`fb_${item.id as string}`);
  });

  it('unknown-outcome redelivery never republishes and is loud', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // First attempt "reaches Graph" (post created) then the consumer
    // dies before persist/settle: the publish call throws.
    const graphPosts: string[] = [];
    const fixture = await makeFixture(async (item) => {
      graphPosts.push(item.id as string);
      throw new InternalError('consumer died after Graph success');
    });
    const item = fixture.addItem('image');
    const first = fixture.makeMessage(item, 'publish-fast');

    await expect(
      handlePublishBatch(
        { queue: 'publish-fast', messages: [first] } as never,
        deps(fixture)
      )
    ).rejects.toThrow('consumer died after Graph success');
    expect(first.acked).toBe(false);
    expect(graphPosts).toHaveLength(1);
    expect(item.status).toBe('publishing');
    expect(item.publish_attempt_id).not.toBeNull();

    // Queue redelivery: must NOT publish a second post.
    const redelivery = fixture.makeMessage(item, 'publish-fast');
    await handlePublishBatch(
      { queue: 'publish-fast', messages: [redelivery] } as never,
      deps(fixture)
    );

    expect(fixture.publishCalls).toHaveLength(1);
    expect(graphPosts).toHaveLength(1);
    expect(redelivery.acked).toBe(true);
    // Loud recoverable state: still publishing with the attempt marker
    // for recovery to fail as publish_outcome_unknown.
    expect(item.status).toBe('publishing');
    expect(item.publish_attempt_id).not.toBeNull();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('unknown outcome')
    );
  });

  it('classified retry outcome clears the attempt; re-claim publishes', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const fixture = await makeFixture(async (item, callForItem) => {
      if (callForItem === 1) {
        return {
          status: 'retry',
          retryDelaySeconds: 300,
          error: {
            kind: 'retryable',
            code: '613',
            message: 'Calls to this api have exceeded the rate limit.',
            retryDelaySeconds: 300,
          },
        };
      }
      return {
        status: 'published',
        externalPostId: `fb_${item.id as string}`,
        externalCommentId: null,
      };
    });
    const item = fixture.addItem('image');

    await handlePublishBatch(
      {
        queue: 'publish-fast',
        messages: [fixture.makeMessage(item, 'publish-fast')],
      } as never,
      deps(fixture)
    );
    expect(item.status).toBe('queued');
    expect(item.publish_attempt_id).toBeNull();

    // Simulate the claimer re-claiming the item at a later slot.
    item.status = 'publishing';
    item.claimed_at = new Date().toISOString();
    await handlePublishBatch(
      {
        queue: 'publish-fast',
        messages: [fixture.makeMessage(item, 'publish-fast')],
      } as never,
      deps(fixture)
    );

    expect(fixture.publishCalls).toHaveLength(2);
    expect(item.status).toBe('published');
  });

  it('acquire RPC failure leaves the message un-acked (fail loud)', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fixture = await makeFixture();
    const item = fixture.addItem('image');
    const message = fixture.makeMessage(item, 'publish-fast');
    const failingDb = {
      ...fixture.db,
      rpc: async (fn: string, args?: Record<string, unknown>) => {
        if (fn === 'begin_publish_attempt') {
          return { data: null, error: new Error('rpc unavailable') };
        }
        return fixture.db.rpc(fn, args);
      },
    };

    await expect(
      handlePublishBatch(
        { queue: 'publish-fast', messages: [message] } as never,
        { ...deps(fixture), db: failingDb as never }
      )
    ).rejects.toThrow('rpc unavailable');
    expect(message.acked).toBe(false);
    expect(fixture.publishCalls).toHaveLength(0);
  });
});

describe('spec 354 publish queue backlog visibility', () => {
  it('oldest message age past 60s logs loud and fires the PostHog event', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchSpy = vi.fn(async (_url: string, _init?: { body: string }) =>
      new Response('{}', { status: 200 })
    );
    vi.stubGlobal('fetch', fetchSpy);
    const fixture = await makeFixture();
    const item = fixture.addItem('image');
    const stale = fixture.makeMessage(
      item,
      'publish-fast',
      new Date(Date.now() - 120_000)
    );

    await handlePublishBatch(
      { queue: 'publish-fast', messages: [stale] } as never,
      deps(fixture, { POSTHOG_KEY: 'test-key' })
    );

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('publish queue backlog')
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string) as {
      event: string;
      properties: Record<string, unknown>;
    };
    expect(body.event).toBe('publish_queue_backlog');
    expect(body.properties.queue).toBe('publish-fast');
    expect(body.properties.oldestAgeMs as number).toBeGreaterThan(60_000);
  });

  it('fresh batch does not fire the backlog signal', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchSpy = vi.fn(async (_url: string, _init?: { body: string }) =>
      new Response('{}', { status: 200 })
    );
    vi.stubGlobal('fetch', fetchSpy);
    const fixture = await makeFixture();
    const item = fixture.addItem('image');

    await handlePublishBatch(
      {
        queue: 'publish-fast',
        messages: [fixture.makeMessage(item, 'publish-fast')],
      } as never,
      deps(fixture, { POSTHOG_KEY: 'test-key' })
    );

    expect(errorSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('publish queue backlog')
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('spec 355 collapsed publish path', () => {
  it('readiness deferral never clears a live attempt marker', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fixture = await makeFixture();
    const item = fixture.addItem('image');
    const claimedAt = new Date(Date.now() - 5_000).toISOString();
    item.claimed_at = claimedAt;
    item.publish_attempt_id = '11111111-1111-4111-a111-111111111111';
    item.publish_attempt_started_at = new Date().toISOString();
    const message = fixture.makeMessage(item, 'publish-fast');
    // Duplicate delivery sees the destination newly disconnected
    // while the owner attempt is live.
    const db = {
      ...fixture.db,
      rpc: async (fn: string, args?: Record<string, unknown>) => {
        const result = await fixture.db.rpc(fn, args);
        const data = result.data as
          | { destination?: Record<string, unknown> | null }
          | null
          | undefined;
        if (fn === 'load_publish_context' && data?.destination) {
          data.destination = { ...data.destination, status: 'disconnected' };
        }
        return result;
      },
    };

    await handlePublishBatch(
      { queue: 'publish-fast', messages: [message] } as never,
      { ...deps(fixture), db: db as never }
    );

    // Skipped loud, never defer-settled under the owner: no settle,
    // marker intact, item still publishing for owner/recovery.
    expect(message.acked).toBe(true);
    expect(fixture.publishCalls).toHaveLength(0);
    expect(fixture.settles).toHaveLength(0);
    expect(item.status).toBe('publishing');
    expect(item.publish_attempt_id).toBe(
      '11111111-1111-4111-a111-111111111111'
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('attempt is live')
    );
  });

  it('context RPC failure leaves the message un-acked (fail loud)', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fixture = await makeFixture();
    const item = fixture.addItem('image');
    const message = fixture.makeMessage(item, 'publish-fast');
    const db = {
      ...fixture.db,
      rpc: async (fn: string, args?: Record<string, unknown>) => {
        if (fn === 'load_publish_context') {
          return { data: null, error: new Error('context rpc unavailable') };
        }
        return fixture.db.rpc(fn, args);
      },
    };

    await expect(
      handlePublishBatch(
        { queue: 'publish-fast', messages: [message] } as never,
        { ...deps(fixture), db: db as never }
      )
    ).rejects.toThrow('context rpc unavailable');
    expect(message.acked).toBe(false);
    expect(fixture.publishCalls).toHaveLength(0);
  });

  it('settle envelope follower failures log loud and never reopen the settle', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fixture = await makeFixture(async (item) => ({
      status: 'published',
      externalPostId: `fb_${item.id as string}`,
      externalCommentId: null,
      targetDestinationFbStatus: 'missing_permission',
    }));
    const item = fixture.addItem('image');
    const message = fixture.makeMessage(item, 'publish-fast');
    const db = {
      ...fixture.db,
      rpc: async (fn: string, args?: Record<string, unknown>) => {
        const result = await fixture.db.rpc(fn, args);
        if (fn === 'settle_publish_outcome') {
          return {
            data: {
              result: 'settled',
              refresh_error: 'refresh exploded',
              marker_error: 'marker exploded',
            },
            error: null,
          };
        }
        return result;
      },
    };

    await handlePublishBatch(
      { queue: 'publish-fast', messages: [message] } as never,
      { ...deps(fixture), db: db as never }
    );

    expect(message.acked).toBe(true);
    expect(item.status).toBe('published');
    // Marker instruction rode the settle wrapper call.
    expect(fixture.settles).toHaveLength(1);
    expect(fixture.settles[0]?.p_apply_fb_status_marker).toBe(true);
    expect(fixture.settles[0]?.p_fb_status_marker).toBe('missing_permission');
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('unmatched-flag refresh failed'),
      'refresh exploded'
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('failed to apply fb_status marker'),
      'marker exploded'
    );
  });
});
