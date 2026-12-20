/**
 * Spec 358 media-path fixture: the REAL FacebookPublisher +
 * FacebookPublishClient against a stubbed fetch with per-endpoint
 * latencies, so per-type publish service time decomposes into the
 * Graph calls that compose it (reel start / file_url ingest wait /
 * finish / post-publish tail; carousel parallel photo uploads /
 * feed post / tail; image / tail).
 *
 * Every latency is an ASSUMPTION supplied by the caller — no live
 * per-type duration existed before spec 358 (publish_logs.duration_ms
 * was hardcoded NULL), so nothing here is a live measurement. Graph
 * is stubbed; no real post is published; no bytes move.
 */
import type {
  DatabaseDestinationRow,
  DatabaseUnifiedQueueItemRow,
} from '@fbuploadpro/contracts';
import { FacebookPublishClient } from '../src/fb-client.js';
import { FacebookPublisher } from '../src/publishers/facebook.js';

export interface MediaLatencies {
  /** Reel upload-session start. */
  reelStartMs: number;
  /** file_url POST: Facebook fetching + ingesting the hosted file. */
  reelFileUrlMs: number;
  /** Reel finish/publish. */
  reelFinishMs: number;
  /** One carousel unpublished-photo upload (Facebook fetches hosted photo). */
  carouselPhotoMs: number;
  /** Carousel feed post. */
  carouselFeedMs: number;
  /** Single hosted-photo publish. */
  photoMs: number;
  /** AI-label edit (post-publish tail). */
  aiLabelMs: number;
  /** First comment (post-publish tail). */
  firstCommentMs: number;
}

export interface MediaCall {
  route:
    | 'reel-start'
    | 'reel-file-url'
    | 'reel-finish'
    | 'carousel-photo'
    | 'carousel-feed'
    | 'photo'
    | 'ai-label'
    | 'first-comment';
  startedAt: number;
  endedAt: number;
}

export interface MediaFixture {
  publisher: FacebookPublisher;
  calls: MediaCall[];
  /** Peak simultaneously in-flight stubbed Graph calls. */
  peakConcurrent: () => number;
}

function sleep(ms: number): Promise<void> {
  return ms > 0
    ? new Promise((resolve) => setTimeout(resolve, ms))
    : Promise.resolve();
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function makeMediaFixture(
  latencies: MediaLatencies,
  options?: { aiLabelFails?: boolean; firstCommentFails?: boolean }
): MediaFixture {
  const calls: MediaCall[] = [];
  let inFlight = 0;
  let peak = 0;
  let photoSeq = 0;

  async function routed(
    route: MediaCall['route'],
    latencyMs: number,
    respond: () => Response
  ): Promise<Response> {
    const startedAt = performance.now();
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try {
      await sleep(latencyMs);
      return respond();
    } finally {
      inFlight -= 1;
      calls.push({ route, startedAt, endedAt: performance.now() });
    }
  }

  const fetchFn = async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const url = String(input);
    const body =
      typeof init?.body === 'string'
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};
    const headers = (init?.headers ?? {}) as Record<string, string>;

    if (url.includes('/video_reels')) {
      if (body.upload_phase === 'start') {
        return routed('reel-start', latencies.reelStartMs, () =>
          json({
            video_id: 'vid_1',
            upload_url: 'https://rupload.test/video-upload/vid_1',
          })
        );
      }
      return routed('reel-finish', latencies.reelFinishMs, () =>
        json({ post_id: 'post_reel_1' })
      );
    }
    if (url.includes('rupload.test')) {
      if (headers.file_url) {
        return routed('reel-file-url', latencies.reelFileUrlMs, () =>
          json({ success: true })
        );
      }
      throw new Error(`unexpected rupload call without file_url: ${url}`);
    }
    if (url.endsWith('/photos')) {
      if (body.published === false) {
        photoSeq += 1;
        const id = `photo_${photoSeq}`;
        return routed('carousel-photo', latencies.carouselPhotoMs, () =>
          json({ id })
        );
      }
      return routed('photo', latencies.photoMs, () =>
        json({ id: 'photo_single', post_id: 'post_photo_1' })
      );
    }
    if (url.endsWith('/feed')) {
      return routed('carousel-feed', latencies.carouselFeedMs, () =>
        json({ id: 'post_carousel_1' })
      );
    }
    if (url.endsWith('/comments')) {
      return routed('first-comment', latencies.firstCommentMs, () =>
        options?.firstCommentFails
          ? json(
              { error: { code: 100, message: 'comment refused' } },
              400
            )
          : json({ id: 'comment_1' })
      );
    }
    if (body.is_ai_generated === true) {
      return routed('ai-label', latencies.aiLabelMs, () =>
        options?.aiLabelFails
          ? json({ error: { code: 100, message: 'label refused' } }, 400)
          : json({ success: true })
      );
    }
    throw new Error(`media fixture: unrouted fetch ${url}`);
  };

  const client = new FacebookPublishClient({
    baseUrl: 'https://graph.test/v26.0',
    fetchFn,
  });
  return {
    publisher: new FacebookPublisher(client),
    calls,
    peakConcurrent: () => peak,
  };
}

export function mediaItem(
  format: 'reel' | 'carousel' | 'image',
  options?: { aiLabel?: boolean; firstComment?: boolean; photoCount?: number }
): DatabaseUnifiedQueueItemRow {
  const photoCount = options?.photoCount ?? 5;
  return {
    id: '11111111-1111-4111-8111-111111111111',
    workspace_id: '44444444-4444-4444-8444-444444444444',
    destination_id: '22222222-2222-4222-8222-222222222222',
    platform: 'facebook',
    kind: format === 'reel' ? 'video' : format,
    platform_format: format,
    caption: 'Fixture caption',
    first_comment: options?.firstComment ? 'First!' : null,
    media_url: 'https://media.example.invalid/file.mp4',
    platform_options: options?.aiLabel ? { isAiGenerated: true } : {},
    retry_count: 0,
    max_retries: 3,
    carousel_media:
      format === 'carousel'
        ? Array.from({ length: photoCount }, (_, position) => ({
            id: `media_${position}`,
            queue_item_id: '11111111-1111-4111-8111-111111111111',
            position,
            media_url: `https://media.example.invalid/${position}.jpg`,
            media_storage_key: null,
            thumbnail_url: null,
            created_at: new Date().toISOString(),
          }))
        : undefined,
  } as unknown as DatabaseUnifiedQueueItemRow;
}

export const MEDIA_DESTINATION = {
  id: '22222222-2222-4222-8222-222222222222',
  external_destination_id: 'page_123',
} as unknown as DatabaseDestinationRow;

export const MEDIA_TOKENS = {
  accessToken: 'user_token',
  refreshToken: null,
  destinationToken: 'page_token',
  tokenExpiresAt: null,
};
