/**
 * Spec 293: `setAiGenerated` applies the AI-generated self-disclosure
 * to an existing Page post — `POST /{post-id}` with
 * `is_ai_generated: true` on Graph API v27.0 only. All Facebook /
 * media endpoints are mocked through `fetchFn`; no network, no real
 * Facebook, no tokens.
 */
import { describe, expect, it } from 'vitest';
import { FacebookGraphError, FacebookPublishClient } from './fb-client.js';

const POST_ID = '110103338715385_123456789';
const TOKEN = 'page-token';
const V27_URL = `https://graph.facebook.com/v27.0/${encodeURIComponent(POST_ID)}`;
const V26_URL = `https://graph.facebook.com/v26.0/${encodeURIComponent(POST_ID)}`;

interface RecordedCall {
  url: string;
  method: string;
  body: string | undefined;
  authorization: string | undefined;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeClient(responder: (call: number) => Response): {
  client: FacebookPublishClient;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  let count = 0;
  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    count += 1;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? init.body : undefined,
      authorization: headers.Authorization,
    });
    return responder(count);
  };
  return {
    client: new FacebookPublishClient({ fetchFn: fetchFn as typeof fetch }),
    calls,
  };
}

describe('FacebookPublishClient.setAiGenerated', () => {
  it('POSTs is_ai_generated=true to the v27 post endpoint, never v26', async () => {
    const { client, calls } = makeClient(() => jsonResponse({ success: true }));
    await client.setAiGenerated({ postId: POST_ID, accessToken: TOKEN });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(V27_URL);
    expect(calls[0]?.url).not.toBe(V26_URL);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]?.body).toBe(JSON.stringify({ is_ai_generated: true }));
  });

  it('retries a transient 429 and succeeds', async () => {
    const { client, calls } = makeClient((call) =>
      call === 1
        ? jsonResponse({ error: { message: 'Rate limited', code: 4 } }, 429)
        : jsonResponse({ success: true })
    );
    await client.setAiGenerated({ postId: POST_ID, accessToken: TOKEN });
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.url === V27_URL)).toBe(true);
  });

  it('throws a FacebookGraphError with the ai-label phase on a permanent 400', async () => {
    const { client } = makeClient(() =>
      jsonResponse(
        { error: { message: 'Invalid post', code: 100 } },
        400
      )
    );
    let thrown: unknown;
    try {
      await client.setAiGenerated({ postId: POST_ID, accessToken: TOKEN });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(FacebookGraphError);
    expect((thrown as FacebookGraphError).diagnostic?.phase).toBe('ai-label');
    expect((thrown as FacebookGraphError).diagnostic?.httpStatus).toBe(400);
  });

  it('does not retry a permanent 400', async () => {
    const { client, calls } = makeClient(() =>
      jsonResponse({ error: { message: 'Invalid post', code: 100 } }, 400)
    );
    await expect(
      client.setAiGenerated({ postId: POST_ID, accessToken: TOKEN })
    ).rejects.toBeInstanceOf(FacebookGraphError);
    expect(calls).toHaveLength(1);
  });
});
