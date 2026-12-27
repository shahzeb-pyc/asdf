/**
 * Spec 362 — publisher settlement of outcome-unknown publish failures.
 *
 * Verification inconclusive (client throws
 * FacebookPublishOutcomeUnknownError) settles failed loud with code
 * publish_outcome_unknown and NEVER retry — a blind retry is what
 * duplicated posts. A plain timeout rethrown after provable absence
 * keeps today's retry outcome.
 */
import { describe, expect, it } from 'vitest';
import type {
  DatabaseDestinationRow,
  DatabaseUnifiedQueueItemRow,
  IFacebookPublishClient,
} from '@fbuploadpro/contracts';
import { FacebookPublishOutcomeUnknownError } from '../fb-client.js';
import { FacebookPublisher } from './facebook.js';

function queueItem(): DatabaseUnifiedQueueItemRow {
  return {
    id: '11111111-1111-4111-a111-111111111111',
    workspace_id: '33333333-3333-4333-a333-333333333333',
    destination_id: '22222222-2222-4222-a222-222222222222',
    platform: 'facebook',
    kind: 'video',
    platform_format: 'reel',
    caption: 'The 1853 Gold Ship',
    title: null,
    first_comment: null,
    media_item_id: null,
    media_url: 'https://media.test/gold-ship.mp4',
    media_storage_key: null,
    link_url: null,
    platform_options: {},
    scheduled_time: '2026-12-26T08:30:00.000Z',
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
    created_at: '2026-12-26T08:30:00.000Z',
    updated_at: '2026-12-26T08:30:00.000Z',
  } as unknown as DatabaseUnifiedQueueItemRow;
}

function destination(): DatabaseDestinationRow {
  return {
    id: '22222222-2222-4222-a222-222222222222',
    external_destination_id: '110103338715385',
    status: 'active',
  } as unknown as DatabaseDestinationRow;
}

function failingClient(error: unknown): IFacebookPublishClient {
  const fail = async (): Promise<never> => {
    throw error;
  };
  return {
    publishReel: fail,
    publishPhoto: fail,
    publishTextPost: fail,
    publishVideo: fail,
    publishPhotoStory: fail,
    publishVideoStory: fail,
    postComment: fail,
  } as unknown as IFacebookPublishClient;
}

describe('spec 362 publisher settlement', () => {
  it('outcome-unknown settles failed loud, never retry', async () => {
    const publisher = new FacebookPublisher(
      failingClient(
        new FacebookPublishOutcomeUnknownError(
          'Publish outcome unknown and verification inconclusive: timeout',
          'reel-finish'
        )
      )
    );
    const outcome = await publisher.publish(queueItem(), destination(), {
      accessToken: 'user-token',
      destinationToken: 'page-token',
    });
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.code).toBe('publish_outcome_unknown');
    expect(outcome.error?.kind).toBe('permanent');
  });

  it('plain timeout after provable absence keeps retry outcome', async () => {
    const err = new Error('The operation was aborted due to timeout');
    err.name = 'TimeoutError';
    const publisher = new FacebookPublisher(failingClient(err));
    const outcome = await publisher.publish(queueItem(), destination(), {
      accessToken: 'user-token',
      destinationToken: 'page-token',
    });
    expect(outcome.status).toBe('retry');
  });
});
