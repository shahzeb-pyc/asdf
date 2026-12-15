/**
 * Spec 323: Facebook publisher carousel case — full publish,
 * partial publish as published-with-warning, single survivor,
 * missing/short list fails loud, auth abort classification, and
 * first comment + AI label flowing after the carousel publish.
 */
import { describe, expect, it } from 'vitest';
import type {
  DatabaseDestinationRow,
  DatabaseQueueItemMediaRow,
  DatabaseUnifiedQueueItemRow,
  IFacebookPublishClient,
} from '@fbuploadpro/contracts';
import { FacebookPublisher } from './facebook.js';

const ITEM_ID = '11111111-1111-4111-a111-111111111111';

function mediaRows(count: number): DatabaseQueueItemMediaRow[] {
  return Array.from({ length: count }, (_, position) => ({
    id: `22222222-2222-4222-a222-${String(position).padStart(12, '0')}`,
    queue_item_id: ITEM_ID,
    position,
    media_url: `https://media.test/photo-${position}.jpg`,
    media_storage_key: `users/u/post-media/${position}/photo.jpg`,
    thumbnail_url: null,
    created_at: '2026-12-15T00:00:00.000Z',
  }));
}

function carouselItem(
  overrides: Partial<DatabaseUnifiedQueueItemRow> = {}
): DatabaseUnifiedQueueItemRow {
  return {
    id: ITEM_ID,
    workspace_id: '33333333-3333-4333-a333-333333333333',
    destination_id: '44444444-4444-4444-a444-444444444444',
    platform: 'facebook',
    kind: 'carousel',
    platform_format: null,
    caption: 'Three photos',
    title: null,
    first_comment: null,
    media_item_id: null,
    media_url: 'https://media.test/photo-0.jpg',
    media_storage_key: 'users/u/post-media/0/photo.jpg',
    link_url: null,
    platform_options: {},
    scheduled_time: null,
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
    created_at: '2026-12-15T00:00:00.000Z',
    updated_at: '2026-12-15T00:00:00.000Z',
    carousel_media: mediaRows(3),
    ...overrides,
  } as unknown as DatabaseUnifiedQueueItemRow;
}

function destination(): DatabaseDestinationRow {
  return {
    id: '44444444-4444-4444-a444-444444444444',
    external_destination_id: '110103338715385',
    status: 'active',
  } as unknown as DatabaseDestinationRow;
}

const tokens = {
  accessToken: 'user-token',
  refreshToken: null,
  destinationToken: 'page-token',
  tokenExpiresAt: null,
};

function carouselClient(result: {
  publishedPhotoCount: number;
  failedPhotoIndexes: number[];
}): { client: IFacebookPublishClient; calls: string[] } {
  const calls: string[] = [];
  const client = {
    publishCarousel: async () => {
      calls.push('publishCarousel');
      return { postId: 'post-1', ...result };
    },
    setAiGenerated: async () => {
      calls.push('setAiGenerated');
    },
    postComment: async () => {
      calls.push('postComment');
      return { commentId: 'comment-1' };
    },
  } as unknown as IFacebookPublishClient;
  return { client, calls };
}

describe('FacebookPublisher carousel (spec 323)', () => {
  it('publishes the ordered list and settles published with no warning', async () => {
    const { client, calls } = carouselClient({
      publishedPhotoCount: 3,
      failedPhotoIndexes: [],
    });
    const publisher = new FacebookPublisher(client);
    const outcome = await publisher.publish(carouselItem(), destination(), tokens);
    expect(outcome.status).toBe('published');
    expect(outcome.externalPostId).toBe('post-1');
    expect(outcome.commentWarning).toBeUndefined();
    expect(outcome.detail).toBeUndefined();
    expect(calls).toEqual(['publishCarousel']);
  });

  it('passes photo URLs in position order even if the list arrives shuffled', async () => {
    let seen: string[] = [];
    const client = {
      publishCarousel: async (params: { photoUrls: string[] }) => {
        seen = params.photoUrls;
        return { postId: 'post-1', publishedPhotoCount: 3, failedPhotoIndexes: [] };
      },
    } as unknown as IFacebookPublishClient;
    const shuffled = [...mediaRows(3)].reverse();
    const publisher = new FacebookPublisher(client);
    await publisher.publish(
      carouselItem({ carousel_media: shuffled }),
      destination(),
      tokens
    );
    expect(seen).toEqual([
      'https://media.test/photo-0.jpg',
      'https://media.test/photo-1.jpg',
      'https://media.test/photo-2.jpg',
    ]);
  });

  it('partial publish settles published-with-warning with detail', async () => {
    const { client } = carouselClient({
      publishedPhotoCount: 2,
      failedPhotoIndexes: [1],
    });
    const publisher = new FacebookPublisher(client);
    const outcome = await publisher.publish(carouselItem(), destination(), tokens);
    expect(outcome.status).toBe('published');
    expect(outcome.externalPostId).toBe('post-1');
    expect(outcome.commentWarning).toContain('Published with 2 of 3 photos');
    expect(outcome.detail).toEqual({
      carousel: {
        publishedPhotoCount: 2,
        failedPhotoIndexes: [1],
        totalPhotoCount: 3,
      },
    });
  });

  it('a single survivor still publishes, with the warning', async () => {
    const { client } = carouselClient({
      publishedPhotoCount: 1,
      failedPhotoIndexes: [0, 2],
    });
    const publisher = new FacebookPublisher(client);
    const outcome = await publisher.publish(carouselItem(), destination(), tokens);
    expect(outcome.status).toBe('published');
    expect(outcome.commentWarning).toContain('Published with 1 of 3 photos');
  });

  it('fails loud when the media list is missing — never the primary photo alone', async () => {
    const { client, calls } = carouselClient({
      publishedPhotoCount: 3,
      failedPhotoIndexes: [],
    });
    const publisher = new FacebookPublisher(client);
    const outcome = await publisher.publish(
      carouselItem({ carousel_media: undefined, retry_count: 3 }),
      destination(),
      tokens
    );
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.message).toContain('Refusing to publish');
    expect(calls).toEqual([]);
  });

  it('fails loud when the media list is short (1 photo)', async () => {
    const { client, calls } = carouselClient({
      publishedPhotoCount: 1,
      failedPhotoIndexes: [],
    });
    const publisher = new FacebookPublisher(client);
    const outcome = await publisher.publish(
      carouselItem({ carousel_media: mediaRows(1), retry_count: 3 }),
      destination(),
      tokens
    );
    expect(outcome.status).toBe('failed');
    expect(calls).toEqual([]);
  });

  it('auth abort classifies auth and expires the account', async () => {
    const authError = Object.assign(new Error('Access token has expired.'), {
      code: 190,
      errorSubcode: 463,
    });
    const client = {
      publishCarousel: async () => {
        throw authError;
      },
    } as unknown as IFacebookPublishClient;
    const publisher = new FacebookPublisher(client);
    const outcome = await publisher.publish(carouselItem(), destination(), tokens);
    expect(outcome.status).toBe('failed');
    expect(outcome.error?.kind).toBe('auth');
    expect(outcome.error?.code).toBe('190');
    expect(outcome.targetAccountStatus).toBe('expired');
  });

  it('AI label and first comment flow after the carousel publish, in order', async () => {
    const { client, calls } = carouselClient({
      publishedPhotoCount: 3,
      failedPhotoIndexes: [],
    });
    const publisher = new FacebookPublisher(client);
    const outcome = await publisher.publish(
      carouselItem({
        first_comment: 'First!',
        platform_options: { isAiGenerated: true },
      }),
      destination(),
      tokens
    );
    expect(outcome.status).toBe('published');
    expect(outcome.externalCommentId).toBe('comment-1');
    expect(calls).toEqual(['publishCarousel', 'setAiGenerated', 'postComment']);
  });
});
