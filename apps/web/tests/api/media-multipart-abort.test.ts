import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { signSessionToken } from '@fbuploadpro/contracts';
import { POST as abortPost } from '../../src/app/api/tenant/[subdomain]/media/multipart/abort/route';

/**
 * Multipart abort route (spec 273).
 *
 * Abort is best effort by design: an already-gone upload (404 /
 * NoSuchUpload) or a storage failure still answers ok, so cancel
 * never surfaces a storage error to the user. The live call goes
 * through the signed-fetch transport, so `fetch` is stubbed here.
 */

const TEST_SECRET = 'super-secret-session-signing-key-minimum-32-chars-long';
const NO_SUCH_UPLOAD_XML =
  '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchUpload</Code><Message>The specified multipart upload does not exist.</Message></Error>';

const fetchCalls: Array<{ url: string; method: string }> = [];

function stubFetch(scripted: Array<{ status: number; body?: string }>) {
  let index = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      fetchCalls.push({ url, method: init?.method ?? 'GET' });
      const step = scripted[Math.min(index, scripted.length - 1)];
      index += 1;
      const body = step?.status === 204 ? null : (step?.body ?? '');
      return new Response(body, {
        status: step?.status ?? 200,
        headers: { 'content-type': 'application/xml' },
      });
    })
  );
}

describe('Multipart abort', () => {
  const userId = '11111111-1111-4111-a111-111111111111';
  let validSessionCookie: string;

  beforeEach(async () => {
    process.env.SESSION_SECRET = TEST_SECRET;
    process.env.R2_ACCOUNT_ID = 'test-account';
    process.env.R2_ACCESS_KEY_ID = 'test-key';
    process.env.R2_SECRET_ACCESS_KEY = 'test-secret';
    process.env.R2_BUCKET_NAME = 'test-bucket';
    process.env.R2_PUBLIC_URL = 'https://media.fbuploadpro.com';
    fetchCalls.length = 0;
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const token = await signSessionToken(
      {
        userId,
        email: 'alexander@gmail.com',
        name: 'Alex Acme',
        subdomain: 'acme',
        role: 'user',
        status: 'active',
      },
      TEST_SECRET
    );
    validSessionCookie = `fbup_session=${token}`;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function abortRequest(): NextRequest {
    return new NextRequest('http://localhost:3000/api/tenant/acme/media/multipart/abort', {
      method: 'POST',
      headers: { cookie: validSessionCookie },
      body: JSON.stringify({
        key: `users/${userId}/media/some-id/clip.mp4`,
        uploadId: 'mock-upload-id',
      }),
    });
  }

  const params = { params: Promise.resolve({ subdomain: 'acme' }) };

  it('aborts via a signed DELETE and answers ok', async () => {
    stubFetch([{ status: 204 }]);

    const res = await abortPost(abortRequest(), params);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].method).toBe('DELETE');
    expect(fetchCalls[0].url).toContain('uploadId=mock-upload-id');
    expect(fetchCalls[0].url).toBe(
      `https://test-account.r2.cloudflarestorage.com/test-bucket/users/${userId}/media/some-id/clip.mp4?uploadId=mock-upload-id`
    );
  });

  it('still answers ok when the upload is already gone (404 NoSuchUpload)', async () => {
    stubFetch([{ status: 404, body: NO_SUCH_UPLOAD_XML }]);

    const res = await abortPost(abortRequest(), params);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(fetchCalls).toHaveLength(1);
  });

  it('still answers ok when storage fails after retries (best effort)', async () => {
    stubFetch([{ status: 500 }, { status: 500 }, { status: 500 }]);

    const res = await abortPost(abortRequest(), params);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    // The transport retried the 500 twice before giving up.
    expect(fetchCalls).toHaveLength(3);
  });

  it('returns 503 when no storage backend is configured', async () => {
    delete process.env.R2_ACCOUNT_ID;
    delete process.env.R2_ACCESS_KEY_ID;
    delete process.env.R2_SECRET_ACCESS_KEY;
    delete process.env.R2_BUCKET_NAME;
    delete process.env.R2_PUBLIC_URL;
    stubFetch([{ status: 204 }]);

    const res = await abortPost(abortRequest(), params);

    expect(res.status).toBe(503);
    expect(fetchCalls).toHaveLength(0);
  });
});
