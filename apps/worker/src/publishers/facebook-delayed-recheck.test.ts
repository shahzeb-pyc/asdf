/**
 * Spec 364 — delayed recheck before retrying a timed-out publish.
 *
 * Production bug (Mysteries Mapped 2026-12-30/31): a long feed video
 * timed out, spec 362's immediate verification read absent (not
 * listed yet), and blind retries hours later duplicated the post
 * twice. Now: not-found-immediately arms a durable marker, the retry
 * rechecks on Facebook after a 60-minute floor immediately before
 * republishing — found settles published with exactly one publish
 * ever, provably absent retries once, inconclusive defers bounded
 * then fails loud, never a blind republish.
 */
import { describe, expect, it } from 'vitest';
import type {
  DatabaseDestinationRow,
  DatabaseUnifiedQueueItemRow,
  IFacebookPublishClient,
  PublishRecheck,
} from '@fbuploadpro/contracts';
import {
  FacebookPublishOutcomeUnknownError,
  FacebookPublishRecheckRequiredError,
} from '../fb-client.js';
import { FacebookPublisher, PUBLISH_RECHECK_DELAY_SECONDS } from './facebook.js';

const CAPTION = 'The 361-Foot Submarine With Battleship Guns That Vanished Off Panama';

function queueItem(
  overrides: Partial<DatabaseUnifiedQueueItemRow> = {}
): DatabaseUnifiedQueueItemRow {
  return {
    id: '11111111-1111-4111-a111-111111111111',
    workspace_id: '33333333-3333-4333-a333-333333333333',
    destination_id: '22222222-2222-4222-a222-222222222222',
    platform: 'facebook',
    kind: 'video',
    platform_format: 'video',
    caption: CAPTION,
    title: null,
    first_comment: null,
    media_item_id: null,
    media_url: 'https://media.test/submarine.mp4',
    media_storage_key: null,
    link_url: null,
    platform_options: {},
    scheduled_time: '2026-12-30T02:01:00.000Z',
    slot_id: null,
    status: 'publishing',
    claimed_at: null,
    retry_count: 0,
    max_retries: 3,
    error_code: null,
    error_subcode: null,
    error_message: null,
    external_post_id: null,
    external_comment_id: null,
    publish_recheck: null,
    created_at: '2026-12-30T02:01:00.000Z',
    updated_at: '2026-12-30T02:01:00.000Z',
    ...overrides,
  } as unknown as DatabaseUnifiedQueueItemRow;
}

function destination(): DatabaseDestinationRow {
  return {
    id: '22222222-2222-4222-a222-222222222222',
    external_destination_id: '110103338715385',
    status: 'active',
  } as unknown as DatabaseDestinationRow;
}

function marker(overrides: Partial<PublishRecheck> = {}): PublishRecheck {
  const attemptStartedAtMs = Date.now() - 2 * 3600 * 1000;
  return {
    kind: 'reel',
    caption: CAPTION,
    knownVideoId: null,
    attemptStartedAt: new Date(attemptStartedAtMs).toISOString(),
    notBefore: new Date(
      attemptStartedAtMs + PUBLISH_RECHECK_DELAY_SECONDS * 1000
    ).toISOString(),
    recheckCount: 1,
    inconclusiveCount: 0,
    ...overrides,
  };
}

interface FakeClient {
  client: IFacebookPublishClient;
  publishCalls: () => number;
  verifyCalls: () => number;
}

function fakeClient(behaviour: {
  publish?: () => Promise<{ postId: string }>;
  verify?: () => Promise<{ postId: string } | null>;
}): FakeClient {
  let publishes = 0;
  let verifies = 0;
  const publish = async (): Promise<{ postId: string }> => {
    publishes += 1;
    if (behaviour.publish) return behaviour.publish();
    return { postId: 'retry_post_1' };
  };
  const client = {
    publishReel: publish,
    publishPhoto: publish,
    publishTextPost: publish,
    publishVideo: publish,
    publishPhotoStory: publish,
    publishVideoStory: publish,
    postComment: async () => ({ commentId: 'comment_1' }),
    setAiGenerated: async () => undefined,
    verifyPublishedPost: async () => {
      verifies += 1;
      if (behaviour.verify) return behaviour.verify();
      return null;
    },
  } as unknown as IFacebookPublishClient;
  return {
    client,
    publishCalls: () => publishes,
    verifyCalls: () => verifies,
  };
}

const TOKENS = { accessToken: 'user-token', destinationToken: 'page-token' };

describe('spec 364 publisher delayed recheck', () => {
  it('not found immediately arms a durable marker on the retry settle', async () => {
    const attemptStartedAtMs = Date.now();
    const fake = fakeClient({
      publish: async () => {
        throw new FacebookPublishRecheckRequiredError({
          message: 'Publish outcome unknown and not found on Facebook immediately: timeout',
          kind: 'reel',
          caption: CAPTION,
          knownVideoId: null,
          attemptStartedAtMs,
        });
      },
    });
    const publisher = new FacebookPublisher(fake.client);
    const outcome = await publisher.publish(queueItem(), destination(), TOKENS);
    expect(outcome.status).toBe('retry');
    expect(outcome.error?.code).toBe('publish_recheck_required');
    expect(outcome.retryDelaySeconds).toBe(PUBLISH_RECHECK_DELAY_SECONDS);
    expect(outcome.publishRecheck?.caption).toBe(CAPTION);
    expect(outcome.publishRecheck?.recheckCount).toBe(1);
    expect(Date.parse(outcome.publishRecheck!.notBefore)).toBe(
      attemptStartedAtMs + PUBLISH_RECHECK_DELAY_SECONDS * 1000
    );
    expect(fake.publishCalls()).toBe(1);
  });

  it('no retry budget left: failed loud instead of arming a marker', async () => {
    const fake = fakeClient({
      publish: async () => {
        throw new FacebookPublishRecheckRequiredError({
          message: 'not found immediately',
          kind: 'reel',
          caption: CAPTION,
          knownVideoId: null,
          attemptStartedAtMs: Date.now(),
        });
      },
    });
    const publisher = new FacebookPublisher(fake.client);
    const outcome = await publisher.publish(
      queueItem({ retry_count: 3, max_retries: 3 }),
      destination(),
      TOKENS
    );
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('publish_outcome_unknown');
    expect(outcome.publishRecheck).toBeUndefined();
  });

  it('marker not due: deferred, no publish, no verify, marker preserved', async () => {
    const notDue = marker({
      attemptStartedAt: new Date(Date.now() - 60_000).toISOString(),
      notBefore: new Date(Date.now() + 1800_000).toISOString(),
    });
    const fake = fakeClient({});
    const publisher = new FacebookPublisher(fake.client);
    const outcome = await publisher.publish(
      queueItem({ publish_recheck: notDue, retry_count: 1 }),
      destination(),
      TOKENS
    );
    expect(outcome.status).toBe('deferred');
    expect(outcome.error?.code).toBe('publish_recheck_pending');
    expect(outcome.publishRecheck).toEqual(notDue);
    expect(fake.publishCalls()).toBe(0);
    expect(fake.verifyCalls()).toBe(0);
  });

  it('listed only after the delay: recheck finds it, settles published, no republish', async () => {
    const fake = fakeClient({
      verify: async () => ({ postId: '1865548498103913' }),
    });
    const publisher = new FacebookPublisher(fake.client);
    const outcome = await publisher.publish(
      queueItem({ publish_recheck: marker(), retry_count: 1 }),
      destination(),
      TOKENS
    );
    expect(outcome.status).toBe('published');
    expect(outcome.externalPostId).toBe('1865548498103913');
    expect(fake.verifyCalls()).toBe(1);
    // Exactly one publish ever: the timed-out attempt. The retry
    // dispatch must not run.
    expect(fake.publishCalls()).toBe(0);
  });

  it('truly absent after the delay: retry publishes exactly once', async () => {
    const fake = fakeClient({ verify: async () => null });
    const publisher = new FacebookPublisher(fake.client);
    const outcome = await publisher.publish(
      queueItem({ publish_recheck: marker(), retry_count: 1 }),
      destination(),
      TOKENS
    );
    expect(outcome.status).toBe('published');
    expect(outcome.externalPostId).toBe('retry_post_1');
    expect(fake.verifyCalls()).toBe(1);
    expect(fake.publishCalls()).toBe(1);
  });

  it('recheck inconclusive: deferred bounded, marker backoff, no republish', async () => {
    const fake = fakeClient({
      verify: async () => {
        throw new FacebookPublishOutcomeUnknownError(
          'Publish outcome unknown and delayed recheck inconclusive: boom'
        );
      },
    });
    const publisher = new FacebookPublisher(fake.client);
    const outcome = await publisher.publish(
      queueItem({ publish_recheck: marker(), retry_count: 1 }),
      destination(),
      TOKENS
    );
    expect(outcome.status).toBe('deferred');
    expect(outcome.error?.code).toBe('publish_recheck_inconclusive');
    expect(outcome.publishRecheck?.inconclusiveCount).toBe(1);
    expect(Date.parse(outcome.publishRecheck!.notBefore)).toBeGreaterThan(
      Date.now()
    );
    expect(fake.publishCalls()).toBe(0);
  });

  it('inconclusive bound exhausted: failed loud, no republish', async () => {
    const fake = fakeClient({
      verify: async () => {
        throw new FacebookPublishOutcomeUnknownError('inconclusive');
      },
    });
    const publisher = new FacebookPublisher(fake.client);
    const outcome = await publisher.publish(
      queueItem({
        publish_recheck: marker({ inconclusiveCount: 5 }),
        retry_count: 1,
      }),
      destination(),
      TOKENS
    );
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('publish_outcome_unknown');
    expect(fake.publishCalls()).toBe(0);
  });

  it('malformed marker: failed loud, never blind republish', async () => {
    const fake = fakeClient({});
    const publisher = new FacebookPublisher(fake.client);
    const outcome = await publisher.publish(
      queueItem({
        publish_recheck: { bogus: true } as unknown as PublishRecheck,
        retry_count: 1,
      }),
      destination(),
      TOKENS
    );
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('publish_outcome_unknown');
    expect(fake.publishCalls()).toBe(0);
    expect(fake.verifyCalls()).toBe(0);
  });

  it('end to end: timeout arms marker, delayed recheck settles, one publish total', async () => {
    // Negative-control shape: without the gate, the second publish()
    // would dispatch again and duplicate. With it, dispatch runs
    // exactly once across both attempts.
    const attemptStartedAtMs = Date.now() - 2 * 3600 * 1000;
    const fake = fakeClient({
      publish: async () => {
        throw new FacebookPublishRecheckRequiredError({
          message: 'not found immediately: timeout',
          kind: 'reel',
          caption: CAPTION,
          knownVideoId: null,
          attemptStartedAtMs,
        });
      },
      verify: async () => ({ postId: '1865548498103913' }),
    });
    const publisher = new FacebookPublisher(fake.client);
    const first = await publisher.publish(queueItem(), destination(), TOKENS);
    expect(first.status).toBe('retry');
    expect(first.publishRecheck).toBeDefined();
    const second = await publisher.publish(
      queueItem({ publish_recheck: first.publishRecheck!, retry_count: 1 }),
      destination(),
      TOKENS
    );
    expect(second.status).toBe('published');
    expect(second.externalPostId).toBe('1865548498103913');
    expect(fake.publishCalls()).toBe(1);
  });
});
