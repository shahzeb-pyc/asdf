import { describe, expect, it, vi } from 'vitest';

import {
  CAROUSEL_MAX_PHOTOS,
  CAROUSEL_MIN_PHOTOS,
  FacebookMultiPhotoError,
  publishFacebookCarouselPost,
  setFacebookAiGeneratedLabel,
  type CarouselPhotoInput,
} from '../../src/publishing/facebook-multi-photo.js';

/**
 * Spec 328 shared carousel helper: parallel unpublished uploads,
 * shown order preserved in attached_media, retryable pre-publish
 * uploads, single-attempt feed post, partial-publish semantics.
 */

const noSleep = async () => undefined;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function bytesPhoto(): CarouselPhotoInput {
  return { kind: 'bytes', bytes: new Uint8Array([1, 2, 3]), contentType: 'image/jpeg' };
}

describe('publishFacebookCarouselPost', () => {
  it('exports the agreed photo bounds', () => {
    expect(CAROUSEL_MIN_PHOTOS).toBe(2);
    expect(CAROUSEL_MAX_PHOTOS).toBe(10);
  });

  it('uploads unpublished in parallel and preserves shown order despite completion order', async () => {
    const delays = [30, 0, 10];
    let uploadCount = 0;
    const feedBodies: unknown[] = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/photos')) {
        const index = uploadCount++;
        await new Promise((resolve) => setTimeout(resolve, delays[index]));
        const form = init?.body as FormData;
        expect(form.get('published')).toBe('false');
        expect(form.get('source')).toBeInstanceOf(Blob);
        return jsonResponse({ id: `photo-${index}` });
      }
      feedBodies.push(JSON.parse(String(init?.body)));
      return jsonResponse({ id: 'post-1' });
    });
    const result = await publishFacebookCarouselPost(
      {
        pageId: 'page-1',
        accessToken: 'token',
        caption: 'Hello',
        photos: [bytesPhoto(), bytesPhoto(), bytesPhoto()],
      },
      { fetch: fetchFn as typeof fetch, sleep: noSleep }
    );
    expect(result).toEqual({
      postId: 'post-1',
      publishedPhotoCount: 3,
      failedPhotoIndexes: [],
    });
    expect(feedBodies).toEqual([
      {
        message: 'Hello',
        attached_media: [
          { media_fbid: 'photo-0' },
          { media_fbid: 'photo-1' },
          { media_fbid: 'photo-2' },
        ],
      },
    ]);
  });

  it('supports URL photos (Schedule form) with published:false', async () => {
    const bodies: unknown[] = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (url.endsWith('/photos')) return jsonResponse({ id: `p${bodies.length}` });
      return jsonResponse({ id: 'post-url' });
    });
    const result = await publishFacebookCarouselPost(
      {
        pageId: 'page-1',
        accessToken: 'token',
        caption: '',
        photos: [
          { kind: 'url', url: 'https://example.com/a.jpg' },
          { kind: 'url', url: 'https://example.com/b.jpg' },
        ],
      },
      { fetch: fetchFn as typeof fetch, sleep: noSleep }
    );
    expect(result.postId).toBe('post-url');
    expect(bodies[0]).toEqual({ url: 'https://example.com/a.jpg', published: false });
    expect(bodies[1]).toEqual({ url: 'https://example.com/b.jpg', published: false });
  });

  it('retries a transient upload failure, then the photo survives', async () => {
    let attempts = 0;
    const fetchFn = vi.fn(async (url: string) => {
      if (url.endsWith('/photos')) {
        attempts++;
        if (attempts === 1) {
          return jsonResponse(
            { error: { message: 'rate limited', code: 613 } },
            400
          );
        }
        return jsonResponse({ id: `photo-${attempts}` });
      }
      return jsonResponse({ id: 'post-2' });
    });
    const result = await publishFacebookCarouselPost(
      {
        pageId: 'page-1',
        accessToken: 'token',
        caption: 'x',
        photos: [bytesPhoto(), bytesPhoto()],
      },
      { fetch: fetchFn as typeof fetch, sleep: noSleep }
    );
    expect(result.publishedPhotoCount).toBe(2);
    expect(result.failedPhotoIndexes).toEqual([]);
    expect(attempts).toBe(3);
  });

  it('publishes with survivors and reports exact failed indexes', async () => {
    let uploadCount = 0;
    const feedBodies: Array<{ attached_media: Array<{ media_fbid: string }> }> = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/photos')) {
        const index = uploadCount++;
        if (index === 1 || index === 3) {
          return jsonResponse(
            { error: { message: 'bad photo', code: 100, error_subcode: 123 } },
            400
          );
        }
        return jsonResponse({ id: `photo-${index}` });
      }
      feedBodies.push(JSON.parse(String(init?.body)));
      return jsonResponse({ id: 'post-partial' });
    });
    const result = await publishFacebookCarouselPost(
      {
        pageId: 'page-1',
        accessToken: 'token',
        caption: 'x',
        photos: [bytesPhoto(), bytesPhoto(), bytesPhoto(), bytesPhoto()],
      },
      { fetch: fetchFn as typeof fetch, sleep: noSleep }
    );
    expect(result).toEqual({
      postId: 'post-partial',
      publishedPhotoCount: 2,
      failedPhotoIndexes: [1, 3],
    });
    expect(feedBodies[0]?.attached_media).toEqual([
      { media_fbid: 'photo-0' },
      { media_fbid: 'photo-2' },
    ]);
  });

  it('publishes even when only one photo survives', async () => {
    let uploadCount = 0;
    const fetchFn = vi.fn(async (url: string) => {
      if (url.endsWith('/photos')) {
        const index = uploadCount++;
        if (index > 0) {
          return jsonResponse({ error: { message: 'no', code: 100 } }, 400);
        }
        return jsonResponse({ id: 'only-photo' });
      }
      return jsonResponse({ id: 'post-single' });
    });
    const result = await publishFacebookCarouselPost(
      {
        pageId: 'page-1',
        accessToken: 'token',
        caption: 'x',
        photos: [bytesPhoto(), bytesPhoto(), bytesPhoto()],
      },
      { fetch: fetchFn as typeof fetch, sleep: noSleep }
    );
    expect(result.publishedPhotoCount).toBe(1);
    expect(result.failedPhotoIndexes).toEqual([1, 2]);
  });

  it('fails without a feed call when zero photos survive, surfacing restriction', async () => {
    const fetchFn = vi.fn(async (url: string) => {
      if (url.endsWith('/feed')) throw new Error('feed must not be called');
      return jsonResponse(
        {
          error: {
            message: 'restricted',
            code: 1,
            error_subcode: 2424009,
            fbtrace_id: 'trace-1',
          },
        },
        400
      );
    });
    await expect(
      publishFacebookCarouselPost(
        {
          pageId: 'page-1',
          accessToken: 'token',
          caption: 'x',
          photos: [bytesPhoto(), bytesPhoto()],
        },
        { fetch: fetchFn as typeof fetch, sleep: noSleep }
      )
    ).rejects.toMatchObject({
      code: 1,
      subcode: 2424009,
      step: 'photos',
      fbtraceId: 'trace-1',
    });
    // Permanent/restricted errors are never retried: one attempt each.
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('feed failure is single-attempt (no retry that could double-post)', async () => {
    let feedAttempts = 0;
    const fetchFn = vi.fn(async (url: string) => {
      if (url.endsWith('/photos')) return jsonResponse({ id: 'photo-x' });
      feedAttempts++;
      return jsonResponse({ error: { message: 'boom' } }, 500);
    });
    await expect(
      publishFacebookCarouselPost(
        {
          pageId: 'page-1',
          accessToken: 'token',
          caption: 'x',
          photos: [bytesPhoto(), bytesPhoto()],
        },
        { fetch: fetchFn as typeof fetch, sleep: noSleep }
      )
    ).rejects.toBeInstanceOf(FacebookMultiPhotoError);
    expect(feedAttempts).toBe(1);
  });

  it('network failure on the feed post is not retried', async () => {
    let feedAttempts = 0;
    const fetchFn = vi.fn(async (url: string) => {
      if (url.endsWith('/photos')) return jsonResponse({ id: 'photo-x' });
      feedAttempts++;
      throw new Error('socket reset');
    });
    await expect(
      publishFacebookCarouselPost(
        {
          pageId: 'page-1',
          accessToken: 'token',
          caption: 'x',
          photos: [bytesPhoto(), bytesPhoto()],
        },
        { fetch: fetchFn as typeof fetch, sleep: noSleep }
      )
    ).rejects.toMatchObject({ step: 'feed' });
    expect(feedAttempts).toBe(1);
  });
});

describe('setFacebookAiGeneratedLabel', () => {
  it('posts is_ai_generated on Graph v27', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init?.body)) });
      return jsonResponse({ success: true });
    });
    await setFacebookAiGeneratedLabel(
      { postId: '123_456', accessToken: 'token' },
      { fetch: fetchFn as typeof fetch, sleep: noSleep }
    );
    expect(calls).toEqual([
      {
        url: 'https://graph.facebook.com/v27.0/123_456',
        body: { is_ai_generated: true },
      },
    ]);
  });

  it('retries transient label failures and throws on permanent failure', async () => {
    let attempts = 0;
    const flaky = vi.fn(async () => {
      attempts++;
      if (attempts === 1) return jsonResponse({ error: { message: 'busy' } }, 503);
      return jsonResponse({ success: true });
    });
    await setFacebookAiGeneratedLabel(
      { postId: 'p1', accessToken: 'token' },
      { fetch: flaky as typeof fetch, sleep: noSleep }
    );
    expect(attempts).toBe(2);

    const permanent = vi.fn(async () =>
      jsonResponse({ error: { message: 'nope', code: 100 } }, 400)
    );
    await expect(
      setFacebookAiGeneratedLabel(
        { postId: 'p1', accessToken: 'token' },
        { fetch: permanent as typeof fetch, sleep: noSleep }
      )
    ).rejects.toMatchObject({ step: 'ai-label', code: 100 });
    expect(permanent).toHaveBeenCalledTimes(1);
  });
});
