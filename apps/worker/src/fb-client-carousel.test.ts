/**
 * Spec 323: `FacebookPublishClient.publishCarousel` delegates to
 * the shared contracts helper with this client's fetch/base, and
 * `setAiGenerated` delegates to the shared AI-label helper while
 * keeping the v27 URL (including an injected mock base). All
 * Graph traffic is mocked through `fetchFn`.
 */
import { describe, expect, it } from 'vitest';
import { FacebookGraphError, FacebookPublishClient } from './fb-client.js';

const PAGE_ID = 'page_123';
const TOKEN = 'page-token';

interface RecordedCall {
  url: string;
  body: string | undefined;
  authorization: string | undefined;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeClient(
  responder: (url: string, call: number) => Response,
  options?: { baseUrl?: string }
): { client: FacebookPublishClient; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  let count = 0;
  const fetchFn = async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    count += 1;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url: String(input),
      body: typeof init?.body === 'string' ? init.body : undefined,
      authorization: headers.Authorization,
    });
    return responder(String(input), count);
  };
  return {
    client: new FacebookPublishClient({
      fetchFn: fetchFn as typeof fetch,
      ...(options?.baseUrl ? { baseUrl: options.baseUrl } : {}),
    }),
    calls,
  };
}

describe('FacebookPublishClient.publishCarousel', () => {
  it('uploads photos unpublished by URL, then posts attached_media in order', async () => {
    const { client, calls } = makeClient((url, call) =>
      url.endsWith('/feed')
        ? jsonResponse({ id: 'post-1' })
        : jsonResponse({ id: `photo-${call}` })
    );
    const result = await client.publishCarousel({
      pageId: PAGE_ID,
      accessToken: TOKEN,
      caption: 'Hello',
      photoUrls: ['https://cdn/a.jpg', 'https://cdn/b.jpg'],
    });
    expect(result).toEqual({
      postId: 'post-1',
      publishedPhotoCount: 2,
      failedPhotoIndexes: [],
    });
    expect(calls.map((c) => c.url)).toEqual([
      `https://graph.facebook.com/v26.0/${PAGE_ID}/photos`,
      `https://graph.facebook.com/v26.0/${PAGE_ID}/photos`,
      `https://graph.facebook.com/v26.0/${PAGE_ID}/feed`,
    ]);
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({
      url: 'https://cdn/a.jpg',
      published: false,
    });
    expect(JSON.parse(calls[2]?.body ?? '{}')).toEqual({
      message: 'Hello',
      attached_media: [{ media_fbid: 'photo-1' }, { media_fbid: 'photo-2' }],
    });
    expect(calls.every((c) => c.authorization === `Bearer ${TOKEN}`)).toBe(true);
  });

  it('drops a permanently failing photo and reports its index', async () => {
    const { client } = makeClient((url, call) => {
      if (url.endsWith('/feed')) return jsonResponse({ id: 'post-2' });
      if (call === 2) {
        return jsonResponse(
          { error: { message: 'bad photo', code: 100 } },
          400
        );
      }
      return jsonResponse({ id: `photo-${call}` });
    });
    const result = await client.publishCarousel({
      pageId: PAGE_ID,
      accessToken: TOKEN,
      caption: 'x',
      photoUrls: ['https://cdn/a.jpg', 'https://cdn/b.jpg', 'https://cdn/c.jpg'],
    });
    expect(result.publishedPhotoCount).toBe(2);
    expect(result.failedPhotoIndexes).toEqual([1]);
  });

  it('auth failure throws FacebookGraphError with code and phase', async () => {
    const { client, calls } = makeClient(() =>
      jsonResponse(
        {
          error: {
            message: 'Access token has expired.',
            code: 190,
            error_subcode: 463,
          },
        },
        400
      )
    );
    const thrown = await client
      .publishCarousel({
        pageId: PAGE_ID,
        accessToken: TOKEN,
        caption: 'x',
        photoUrls: ['https://cdn/a.jpg', 'https://cdn/b.jpg'],
      })
      .catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(FacebookGraphError);
    const error = thrown as FacebookGraphError;
    expect(error.code).toBe(190);
    expect(error.errorSubcode).toBe(463);
    expect(error.isAuthError).toBe(true);
    expect(error.diagnostic?.phase).toBe('carousel-photo-upload');
    // Abort: the second photo was never attempted.
    expect(calls).toHaveLength(1);
  });

  it('honours an injected baseUrl for uploads and feed', async () => {
    const { client, calls } = makeClient(
      (url, call) =>
        url.endsWith('/feed')
          ? jsonResponse({ id: 'post-3' })
          : jsonResponse({ id: `photo-${call}` }),
      { baseUrl: 'https://mock.example.com/v26.0' }
    );
    await client.publishCarousel({
      pageId: PAGE_ID,
      accessToken: TOKEN,
      caption: 'x',
      photoUrls: ['https://cdn/a.jpg', 'https://cdn/b.jpg'],
    });
    expect(calls[0]?.url).toBe(`https://mock.example.com/v26.0/${PAGE_ID}/photos`);
    expect(calls[2]?.url).toBe(`https://mock.example.com/v26.0/${PAGE_ID}/feed`);
  });
});

describe('FacebookPublishClient.setAiGenerated delegation', () => {
  it('rewrites the helper v27 URL onto an injected mock base', async () => {
    const { client, calls } = makeClient(
      () => jsonResponse({ success: true }),
      { baseUrl: 'https://mock.example.com/v26.0' }
    );
    await client.setAiGenerated({ postId: 'post-9', accessToken: TOKEN });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://mock.example.com/v27.0/post-9');
    expect(calls[0]?.body).toBe(JSON.stringify({ is_ai_generated: true }));
  });
});
