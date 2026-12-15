/**
 * Spec 323 §6: the shared Facebook multi-photo (carousel) publish
 * helper. All Graph traffic is a fake fetch — no network, no real
 * Facebook, no tokens. Backoff runs on fake timers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAROUSEL_MAX_PHOTOS,
  CAROUSEL_MIN_PHOTOS,
  FacebookMultiPhotoError,
  publishFacebookCarouselPost,
  setFacebookAiGeneratedLabel,
  type CarouselPhotoInput,
} from './facebook-multi-photo.js';

const PAGE_ID = 'page_123';
const TOKEN = 'page-token';
const BASE = 'https://graph.facebook.com/v26.0';

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function graphError(code: number, subcode?: number, status = 400): Response {
  return jsonResponse(
    {
      error: {
        message: `Graph error ${code}`,
        type: 'OAuthException',
        code,
        ...(subcode !== undefined ? { error_subcode: subcode } : {}),
        fbtrace_id: 'trace-1',
      },
    },
    status
  );
}

/**
 * Fake fetch driven by a responder keyed on the call sequence.
 * `photoResponder` answers `/{page}/photos` calls (1-based count),
 * `feedResponder` answers the `/{page}/feed` call.
 */
function makeFetch(handlers: {
  photo: (call: number, init: RequestInit) => Response | Promise<Response>;
  feed?: (init: RequestInit) => Response | Promise<Response>;
}): { fetchFn: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  let photoCount = 0;
  const fetchFn = async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body,
    });
    if (url.endsWith('/photos')) {
      photoCount += 1;
      return handlers.photo(photoCount, init ?? {});
    }
    if (url.endsWith('/feed')) {
      if (!handlers.feed) throw new Error('unexpected feed call');
      return handlers.feed(init ?? {});
    }
    throw new Error(`unexpected URL ${url}`);
  };
  return { fetchFn: fetchFn as typeof fetch, calls };
}

function urlPhotos(count: number): CarouselPhotoInput[] {
  return Array.from({ length: count }, (_, i) => ({
    kind: 'url' as const,
    url: `https://cdn.example.com/photo-${i}.jpg`,
  }));
}

async function run<T>(promise: Promise<T>): Promise<T> {
  // Attach handlers before advancing timers so a rejection during
  // the advance is never unhandled.
  const settled = promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  );
  await vi.runAllTimersAsync();
  const result = await settled;
  if (!result.ok) throw result.error;
  return result.value;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('publishFacebookCarouselPost', () => {
  it('uploads URL photos unpublished, then posts attached_media in input order', async () => {
    const { fetchFn, calls } = makeFetch({
      photo: (call) => jsonResponse({ id: `photo-${call}` }),
      feed: () => jsonResponse({ id: 'post-1' }),
    });
    const result = await run(
      publishFacebookCarouselPost(
        { pageId: PAGE_ID, accessToken: TOKEN, caption: 'Hello', photos: urlPhotos(3) },
        { fetch: fetchFn }
      )
    );
    expect(result).toEqual({
      postId: 'post-1',
      publishedPhotoCount: 3,
      failedPhotoIndexes: [],
    });
    expect(calls).toHaveLength(4);
    for (let i = 0; i < 3; i += 1) {
      expect(calls[i]?.url).toBe(`${BASE}/${PAGE_ID}/photos`);
      expect(calls[i]?.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(JSON.parse(String(calls[i]?.body))).toEqual({
        url: `https://cdn.example.com/photo-${i}.jpg`,
        published: false,
      });
    }
    expect(calls[3]?.url).toBe(`${BASE}/${PAGE_ID}/feed`);
    expect(JSON.parse(String(calls[3]?.body))).toEqual({
      message: 'Hello',
      attached_media: [
        { media_fbid: 'photo-1' },
        { media_fbid: 'photo-2' },
        { media_fbid: 'photo-3' },
      ],
    });
  });

  it('uploads byte photos as multipart source with published=false', async () => {
    const { fetchFn, calls } = makeFetch({
      photo: (call) => jsonResponse({ id: `photo-${call}` }),
      feed: () => jsonResponse({ id: 'post-2' }),
    });
    const photos: CarouselPhotoInput[] = [
      { kind: 'bytes', bytes: new Uint8Array([1, 2, 3]), contentType: 'image/jpeg' },
      { kind: 'url', url: 'https://cdn.example.com/photo-1.jpg' },
    ];
    const result = await run(
      publishFacebookCarouselPost(
        { pageId: PAGE_ID, accessToken: TOKEN, caption: '', photos },
        { fetch: fetchFn }
      )
    );
    expect(result.publishedPhotoCount).toBe(2);
    const form = calls[0]?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get('published')).toBe('false');
    const source = form.get('source') as Blob;
    expect(source).toBeInstanceOf(Blob);
    expect(source.type).toBe('image/jpeg');
    expect(source.size).toBe(3);
    // The URL photo in the same post still rides the JSON shape.
    expect(JSON.parse(String(calls[1]?.body))).toEqual({
      url: 'https://cdn.example.com/photo-1.jpg',
      published: false,
    });
  });

  it('retries a transient upload failure, then drops the photo and publishes survivors', async () => {
    // Photo 2 (index 1) fails with a 5xx on every attempt.
    const { fetchFn, calls } = makeFetch({
      photo: (call) => {
        if (call === 1) return jsonResponse({ id: 'photo-a' });
        if (call <= 4) return jsonResponse({ error: { message: 'boom' } }, 500);
        return jsonResponse({ id: 'photo-c' });
      },
      feed: () => jsonResponse({ id: 'post-3' }),
    });
    const result = await run(
      publishFacebookCarouselPost(
        { pageId: PAGE_ID, accessToken: TOKEN, caption: 'x', photos: urlPhotos(3) },
        { fetch: fetchFn }
      )
    );
    expect(result).toEqual({
      postId: 'post-3',
      publishedPhotoCount: 2,
      failedPhotoIndexes: [1],
    });
    // 1 + 3 attempts + 1 upload, then the feed post.
    expect(calls).toHaveLength(6);
    expect(JSON.parse(String(calls[5]?.body)).attached_media).toEqual([
      { media_fbid: 'photo-a' },
      { media_fbid: 'photo-c' },
    ]);
  });

  it('retries a network failure and a generic code 1, then succeeds', async () => {
    let photoCalls = 0;
    const { fetchFn } = makeFetch({
      photo: () => {
        photoCalls += 1;
        if (photoCalls === 1) throw new TypeError('fetch failed');
        if (photoCalls === 2) return graphError(1);
        return jsonResponse({ id: `photo-${photoCalls}` });
      },
      feed: () => jsonResponse({ id: 'post-4' }),
    });
    const result = await run(
      publishFacebookCarouselPost(
        { pageId: PAGE_ID, accessToken: TOKEN, caption: 'x', photos: urlPhotos(2) },
        { fetch: fetchFn }
      )
    );
    expect(result.publishedPhotoCount).toBe(2);
    expect(result.failedPhotoIndexes).toEqual([]);
  });

  it('drops a photo with a permanent per-photo error without retrying it', async () => {
    const { fetchFn, calls } = makeFetch({
      photo: (call) =>
        call === 1 ? graphError(100) : jsonResponse({ id: `photo-${call}` }),
      feed: () => jsonResponse({ id: 'post-5' }),
    });
    const result = await run(
      publishFacebookCarouselPost(
        { pageId: PAGE_ID, accessToken: TOKEN, caption: 'x', photos: urlPhotos(3) },
        { fetch: fetchFn }
      )
    );
    expect(result.failedPhotoIndexes).toEqual([0]);
    expect(result.publishedPhotoCount).toBe(2);
    // No retry of the permanent failure: 3 uploads + 1 feed.
    expect(calls).toHaveLength(4);
  });

  it('publishes a single survivor through attached_media', async () => {
    const { fetchFn, calls } = makeFetch({
      photo: (call) =>
        call === 1 ? jsonResponse({ id: 'only' }) : graphError(100),
      feed: () => jsonResponse({ id: 'post-6' }),
    });
    const result = await run(
      publishFacebookCarouselPost(
        { pageId: PAGE_ID, accessToken: TOKEN, caption: 'x', photos: urlPhotos(2) },
        { fetch: fetchFn }
      )
    );
    expect(result).toEqual({
      postId: 'post-6',
      publishedPhotoCount: 1,
      failedPhotoIndexes: [1],
    });
    expect(JSON.parse(String(calls[2]?.body)).attached_media).toEqual([
      { media_fbid: 'only' },
    ]);
  });

  it('throws loud with the last photo error when 0 photos survive, never calling feed', async () => {
    const { fetchFn, calls } = makeFetch({
      photo: () => graphError(100),
      feed: () => jsonResponse({ id: 'never' }),
    });
    await expect(
      run(
        publishFacebookCarouselPost(
          { pageId: PAGE_ID, accessToken: TOKEN, caption: 'x', photos: urlPhotos(2) },
          { fetch: fetchFn }
        )
      )
    ).rejects.toMatchObject({ name: 'FacebookMultiPhotoError', code: 100 });
    expect(calls.every((call) => call.url.endsWith('/photos'))).toBe(true);
  });

  it('aborts the whole publish on an auth error, attempting no further photos', async () => {
    const { fetchFn, calls } = makeFetch({
      photo: (call) =>
        call === 1 ? jsonResponse({ id: 'photo-a' }) : graphError(190, 463),
      feed: () => jsonResponse({ id: 'never' }),
    });
    const thrown = await run(
      publishFacebookCarouselPost(
        { pageId: PAGE_ID, accessToken: TOKEN, caption: 'x', photos: urlPhotos(3) },
        { fetch: fetchFn }
      )
    ).catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(FacebookMultiPhotoError);
    const error = thrown as FacebookMultiPhotoError;
    expect(error.code).toBe(190);
    expect(error.errorSubcode).toBe(463);
    expect(error.isAuthError).toBe(true);
    expect(error.message).toContain('Graph error 190');
    // Photo 3 was never attempted; no feed post.
    expect(calls).toHaveLength(2);
  });

  it('aborts on a rate limit after retries instead of shrinking the post', async () => {
    const { fetchFn, calls } = makeFetch({
      photo: () => graphError(4, undefined, 429),
      feed: () => jsonResponse({ id: 'never' }),
    });
    const thrown = await run(
      publishFacebookCarouselPost(
        { pageId: PAGE_ID, accessToken: TOKEN, caption: 'x', photos: urlPhotos(2) },
        { fetch: fetchFn }
      )
    ).catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(FacebookMultiPhotoError);
    expect((thrown as FacebookMultiPhotoError).isRateLimit).toBe(true);
    // 3 attempts on the first photo, then abort — photo 2 untouched.
    expect(calls).toHaveLength(3);
  });

  it('aborts on a permanent policy error (identity checkpoint)', async () => {
    const { fetchFn, calls } = makeFetch({
      photo: () => graphError(368, 4854002),
      feed: () => jsonResponse({ id: 'never' }),
    });
    const thrown = await run(
      publishFacebookCarouselPost(
        { pageId: PAGE_ID, accessToken: TOKEN, caption: 'x', photos: urlPhotos(2) },
        { fetch: fetchFn }
      )
    ).catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(FacebookMultiPhotoError);
    expect((thrown as FacebookMultiPhotoError).isPermanentPolicyError).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('never retries the feed post (single-attempt commit point)', async () => {
    const { fetchFn, calls } = makeFetch({
      photo: (call) => jsonResponse({ id: `photo-${call}` }),
      feed: () => jsonResponse({ error: { message: 'boom' } }, 500),
    });
    await expect(
      run(
        publishFacebookCarouselPost(
          { pageId: PAGE_ID, accessToken: TOKEN, caption: 'x', photos: urlPhotos(2) },
          { fetch: fetchFn }
        )
      )
    ).rejects.toMatchObject({ httpStatus: 500 });
    expect(calls.filter((call) => call.url.endsWith('/feed'))).toHaveLength(1);
  });

  it('refuses photo counts outside 2–10 before any Graph call', async () => {
    const { fetchFn, calls } = makeFetch({
      photo: () => jsonResponse({ id: 'photo' }),
      feed: () => jsonResponse({ id: 'post' }),
    });
    for (const count of [CAROUSEL_MIN_PHOTOS - 1, CAROUSEL_MAX_PHOTOS + 1]) {
      await expect(
        run(
          publishFacebookCarouselPost(
            {
              pageId: PAGE_ID,
              accessToken: TOKEN,
              caption: 'x',
              photos: urlPhotos(count),
            },
            { fetch: fetchFn }
          )
        )
      ).rejects.toThrow(/carousel post needs/);
    }
    expect(calls).toHaveLength(0);
  });

  it('honours an injected baseUrl', async () => {
    const { fetchFn, calls } = makeFetch({
      photo: (call) => jsonResponse({ id: `photo-${call}` }),
      feed: () => jsonResponse({ id: 'post-7' }),
    });
    await run(
      publishFacebookCarouselPost(
        { pageId: PAGE_ID, accessToken: TOKEN, caption: 'x', photos: urlPhotos(2) },
        { fetch: fetchFn, baseUrl: 'https://mock.example.com/v26.0/' }
      )
    );
    expect(calls[0]?.url).toBe(`https://mock.example.com/v26.0/${PAGE_ID}/photos`);
  });
});

describe('setFacebookAiGeneratedLabel', () => {
  it('POSTs is_ai_generated=true to the v27 post endpoint', async () => {
    const calls: RecordedCall[] = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body,
      });
      return jsonResponse({ success: true });
    }) as typeof fetch;
    await run(
      setFacebookAiGeneratedLabel(
        { postId: '110103338715385_123', accessToken: TOKEN },
        { fetch: fetchFn }
      )
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      'https://graph.facebook.com/v27.0/110103338715385_123'
    );
    expect(calls[0]?.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]?.body).toBe(JSON.stringify({ is_ai_generated: true }));
  });

  it('retries a transient 429 and succeeds', async () => {
    let count = 0;
    const fetchFn = (async () => {
      count += 1;
      return count === 1 ? graphError(4, undefined, 429) : jsonResponse({ success: true });
    }) as typeof fetch;
    await run(
      setFacebookAiGeneratedLabel({ postId: 'p1', accessToken: TOKEN }, { fetch: fetchFn })
    );
    expect(count).toBe(2);
  });

  it('throws with Graph code and ai-label phase on a permanent failure, without retrying', async () => {
    let count = 0;
    const fetchFn = (async () => {
      count += 1;
      return graphError(100);
    }) as typeof fetch;
    const thrown = await run(
      setFacebookAiGeneratedLabel({ postId: 'p1', accessToken: TOKEN }, { fetch: fetchFn })
    ).catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(FacebookMultiPhotoError);
    const error = thrown as FacebookMultiPhotoError;
    expect(error.code).toBe(100);
    expect(error.diagnostic?.phase).toBe('ai-label');
    expect(error.diagnostic?.httpStatus).toBe(400);
    expect(count).toBe(1);
  });
});
