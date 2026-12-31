/**
 * Spec 362 — publish timeout: verify on Facebook before any retry.
 *
 * Production bug: Facebook accepted attempt 1, the response timed
 * out, the queue retry posted a duplicate (Mysteries Mapped
 * 2026-12-21/26). An outcome-unknown publish failure must now check
 * Facebook itself: found -> settle that post id, exactly one publish
 * call. Spec 364: not found inside the attempt (~20s) is NOT
 * absence — a long feed video lists later (2026-12-30 duplicate) —
 * so absent/inconclusive arms a durable delayed recheck
 * (FacebookPublishRecheckRequiredError); only the delayed recheck,
 * after a real delay, may declare provable absence.
 *
 * All endpoints mocked through `fetchFn`; verification delays zero.
 */
import { describe, expect, it } from 'vitest';
import { InternalError } from '@fbuploadpro/contracts';
import {
  FacebookGraphError,
  FacebookPublishClient,
  FacebookPublishOutcomeUnknownError,
  FacebookPublishRecheckRequiredError,
} from './fb-client.js';

const PAGE_ID = '110103338715385';
const TOKEN = 'page-token';
const CAPTION = 'The 1947 Airliner That Sent STENDEC';
const VIDEO_ID = '9988776655';
const UPLOAD_URL = 'https://rupload.facebook.com/video-upload/v27.0/9988776655';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function timeoutError(): Error {
  const err = new Error('The operation was aborted due to timeout');
  err.name = 'TimeoutError';
  return err;
}

function nowIso(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

interface Harness {
  client: FacebookPublishClient;
  calls: Array<{ url: string; method: string; body: string | undefined }>;
}

function harness(
  handler: (url: string, method: string, body: string | undefined) => Response | Promise<Response>
): Harness {
  const calls: Harness['calls'] = [];
  const fetchFn = async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ url, method, body });
    return handler(url, method, body);
  };
  return {
    client: new FacebookPublishClient({ fetchFn, verifyDelaysMs: [0, 0, 0] }),
    calls,
  };
}

/** Reel flow where finish times out; listings answer per scenario. */
function reelTimeoutHarness(listings: {
  videoReels: () => Response;
  videos: () => Response;
}): Harness {
  return harness((url, method, body) => {
    if (method === 'POST' && url.endsWith('/video_reels') && body?.includes('"start"')) {
      return json({ video_id: VIDEO_ID, upload_url: UPLOAD_URL });
    }
    if (url === UPLOAD_URL) return json({ success: true });
    if (method === 'POST' && url.endsWith('/video_reels') && body?.includes('"finish"')) {
      throw timeoutError();
    }
    if (method === 'GET' && url.includes('/video_reels?')) return listings.videoReels();
    if (method === 'GET' && url.includes('/videos?')) return listings.videos();
    throw new InternalError(`unexpected call ${method} ${url}`);
  });
}

const finishCalls = (h: Harness) =>
  h.calls.filter((c) => c.method === 'POST' && c.body?.includes('"finish"'));
const verifyReads = (h: Harness) => h.calls.filter((c) => c.method === 'GET');

describe('spec 362 timeout verification — reel', () => {
  it('timeout after Facebook accepts: settles found post, one finish call', async () => {
    const h = reelTimeoutHarness({
      videoReels: () =>
        json({
          data: [{ id: VIDEO_ID, description: CAPTION, created_time: nowIso() }],
        }),
      videos: () => json({ data: [] }),
    });
    const result = await h.client.publishReel({
      pageId: PAGE_ID,
      accessToken: TOKEN,
      videoUrl: 'https://media.test/reel.mp4',
      caption: CAPTION,
    });
    expect(result.postId).toBe(VIDEO_ID);
    expect(finishCalls(h)).toHaveLength(1);
  });

  it('timeout, not listed immediately: recheck required, no plain retry', async () => {
    const h = reelTimeoutHarness({
      videoReels: () => json({ data: [] }),
      videos: () => json({ data: [] }),
    });
    const err = await h.client
      .publishReel({
        pageId: PAGE_ID,
        accessToken: TOKEN,
        videoUrl: 'https://media.test/reel.mp4',
        caption: CAPTION,
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FacebookPublishRecheckRequiredError);
    const recheck = err as FacebookPublishRecheckRequiredError;
    expect(recheck.kind).toBe('reel');
    expect(recheck.caption).toBe(CAPTION);
    expect(recheck.knownVideoId).toBe(VIDEO_ID);
    expect(verifyReads(h).length).toBeGreaterThan(0);
    expect(finishCalls(h)).toHaveLength(1);
  });

  it('verification reads failing immediately: recheck required, never blind republish', async () => {
    const h = reelTimeoutHarness({
      videoReels: () => json({ error: { message: 'boom', code: 2 } }, 500),
      videos: () => json({ error: { message: 'boom', code: 2 } }, 500),
    });
    await expect(
      h.client.publishReel({
        pageId: PAGE_ID,
        accessToken: TOKEN,
        videoUrl: 'https://media.test/reel.mp4',
        caption: CAPTION,
      })
    ).rejects.toBeInstanceOf(FacebookPublishRecheckRequiredError);
    expect(finishCalls(h)).toHaveLength(1);
  });

  it('early absent read then reads fail: recheck required, never blind republish', async () => {
    // Round 1 reads clean and absent (post not yet listed); rounds 2-3
    // fail as Graph degrades — the exact timeout conditions. Absence
    // may only be declared after the full backoff, so this is
    // inconclusive: spec 364 arms the delayed recheck instead of
    // failing the post outright or retrying blind.
    let reelReads = 0;
    let videoReads = 0;
    const h = reelTimeoutHarness({
      videoReels: () =>
        ++reelReads === 1
          ? json({ data: [] })
          : json({ error: { message: 'boom', code: 2 } }, 500),
      videos: () =>
        ++videoReads === 1
          ? json({ data: [] })
          : json({ error: { message: 'boom', code: 2 } }, 500),
    });
    await expect(
      h.client.publishReel({
        pageId: PAGE_ID,
        accessToken: TOKEN,
        videoUrl: 'https://media.test/reel.mp4',
        caption: CAPTION,
      })
    ).rejects.toBeInstanceOf(FacebookPublishRecheckRequiredError);
    expect(finishCalls(h)).toHaveLength(1);
  });

  it('caption match outside the attempt window does not count as found', async () => {
    const h = reelTimeoutHarness({
      videoReels: () =>
        json({
          data: [
            {
              id: '111222333',
              description: CAPTION,
              created_time: nowIso(-24 * 3600 * 1000),
            },
          ],
        }),
      videos: () => json({ data: [] }),
    });
    await expect(
      h.client.publishReel({
        pageId: PAGE_ID,
        accessToken: TOKEN,
        videoUrl: 'https://media.test/reel.mp4',
        caption: CAPTION,
      })
    ).rejects.toBeInstanceOf(FacebookPublishRecheckRequiredError);
  });
});

describe('spec 362 timeout verification — feed formats', () => {
  it('text post timeout, caption found in posts: settles found id', async () => {
    const h = harness((url, method) => {
      if (method === 'POST' && url.endsWith('/feed')) throw timeoutError();
      if (method === 'GET' && url.includes('/posts?')) {
        return json({
          data: [{ id: 'page_123', message: CAPTION, created_time: nowIso() }],
        });
      }
      throw new InternalError(`unexpected call ${method} ${url}`);
    });
    const result = await h.client.publishTextPost({
      pageId: PAGE_ID,
      accessToken: TOKEN,
      message: CAPTION,
    });
    expect(result.postId).toBe('page_123');
    expect(h.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('photo HTTP 5xx with no Graph code, caption found: settles found id', async () => {
    const h = harness((url, method) => {
      if (method === 'POST' && url.endsWith('/photos')) {
        return new Response('Bad Gateway', { status: 502 });
      }
      if (method === 'GET' && url.includes('/posts?')) {
        return json({
          data: [{ id: 'page_456', message: CAPTION, created_time: nowIso() }],
        });
      }
      throw new InternalError(`unexpected call ${method} ${url}`);
    });
    const result = await h.client.publishPhoto({
      pageId: PAGE_ID,
      accessToken: TOKEN,
      imageUrl: 'https://media.test/photo.jpg',
      caption: CAPTION,
    });
    expect(result.postId).toBe('page_456');
  });

  it('empty-caption photo timeout: loud unknown, no verification reads', async () => {
    const h = harness((url, method) => {
      if (method === 'POST' && url.endsWith('/photos')) throw timeoutError();
      throw new InternalError(`unexpected call ${method} ${url}`);
    });
    await expect(
      h.client.publishPhoto({
        pageId: PAGE_ID,
        accessToken: TOKEN,
        imageUrl: 'https://media.test/photo.jpg',
        caption: '',
      })
    ).rejects.toBeInstanceOf(FacebookPublishOutcomeUnknownError);
    expect(verifyReads(h)).toHaveLength(0);
  });

  it('Graph-coded error is a known outcome: no verification, unchanged throw', async () => {
    const h = harness((url, method) => {
      if (method === 'POST' && url.endsWith('/feed')) {
        return json(
          { error: { message: 'Invalid OAuth access token', code: 190 } },
          400
        );
      }
      throw new InternalError(`unexpected call ${method} ${url}`);
    });
    const err = await h.client
      .publishTextPost({ pageId: PAGE_ID, accessToken: TOKEN, message: CAPTION })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FacebookGraphError);
    expect((err as FacebookGraphError).code).toBe(190);
    expect(verifyReads(h)).toHaveLength(0);
  });

  it('photo story finish timeout: loud unknown, never blind republish', async () => {
    const h = harness((url, method, body) => {
      if (method === 'POST' && url.endsWith('/photos')) {
        return json({ id: 'photo_1' });
      }
      if (method === 'POST' && url.endsWith('/photo_stories')) {
        throw timeoutError();
      }
      throw new InternalError(`unexpected call ${method} ${url} ${body ?? ''}`);
    });
    await expect(
      h.client.publishPhotoStory({
        pageId: PAGE_ID,
        accessToken: TOKEN,
        imageUrl: 'https://media.test/story.jpg',
      })
    ).rejects.toBeInstanceOf(FacebookPublishOutcomeUnknownError);
    expect(
      h.calls.filter((c) => c.url.endsWith('/photo_stories'))
    ).toHaveLength(1);
  });
});

describe('spec 364 delayed recheck — verifyPublishedPost', () => {
  const attemptStartedAtMs = Date.now() - 2 * 3600 * 1000;
  const attemptIso = new Date(attemptStartedAtMs).toISOString();

  it('accepted but listed only after the delay: delayed recheck finds it', async () => {
    // The 2026-12-30 duplicate shape: immediate reads saw nothing,
    // the post lists later with created_time at the attempt. The
    // delayed recheck must find it so no retry ever republishes.
    const h = harness((url, method) => {
      if (method === 'GET' && url.includes('/videos?')) {
        return json({
          data: [{ id: '1865548498103913', description: CAPTION, created_time: attemptIso }],
        });
      }
      if (method === 'GET' && url.includes('/video_reels?')) {
        return json({ data: [] });
      }
      throw new InternalError(`unexpected call ${method} ${url}`);
    });
    const found = await h.client.verifyPublishedPost({
      pageId: PAGE_ID,
      accessToken: TOKEN,
      kind: 'reel',
      caption: CAPTION,
      knownVideoId: null,
      attemptStartedAtMs,
    });
    expect(found?.postId).toBe('1865548498103913');
    // No publish call of any kind during a recheck.
    expect(h.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('truly absent after the delay: null, retry may proceed', async () => {
    const h = harness((url, method) => {
      if (method === 'GET') return json({ data: [] });
      throw new InternalError(`unexpected call ${method} ${url}`);
    });
    const found = await h.client.verifyPublishedPost({
      pageId: PAGE_ID,
      accessToken: TOKEN,
      kind: 'feed',
      caption: CAPTION,
      knownVideoId: null,
      attemptStartedAtMs,
    });
    expect(found).toBeNull();
  });

  it('delayed recheck reads failing: loud unknown, never absent', async () => {
    const h = harness((url, method) => {
      if (method === 'GET') return json({ error: { message: 'boom', code: 2 } }, 500);
      throw new InternalError(`unexpected call ${method} ${url}`);
    });
    await expect(
      h.client.verifyPublishedPost({
        pageId: PAGE_ID,
        accessToken: TOKEN,
        kind: 'feed',
        caption: CAPTION,
        knownVideoId: null,
        attemptStartedAtMs,
      })
    ).rejects.toBeInstanceOf(FacebookPublishOutcomeUnknownError);
  });

  it('delayed early absent then reads fail: inconclusive, not absent', async () => {
    let reads = 0;
    const h = harness((url, method) => {
      if (method === 'GET') {
        reads += 1;
        return reads === 1
          ? json({ data: [] })
          : json({ error: { message: 'boom', code: 2 } }, 500);
      }
      throw new InternalError(`unexpected call ${method} ${url}`);
    });
    await expect(
      h.client.verifyPublishedPost({
        pageId: PAGE_ID,
        accessToken: TOKEN,
        kind: 'feed',
        caption: CAPTION,
        knownVideoId: null,
        attemptStartedAtMs,
      })
    ).rejects.toBeInstanceOf(FacebookPublishOutcomeUnknownError);
  });
});
