import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { signSessionToken } from '@fbuploadpro/contracts';
import { POST as initiatePost } from '../../src/app/api/tenant/[subdomain]/media/multipart/initiate/route';
import { POST as completePost } from '../../src/app/api/tenant/[subdomain]/media/multipart/complete/route';

/**
 * Server-side 500 MB cap for multipart uploads.
 *
 * The live multipart calls go through the signed-fetch transport
 * (spec 273), so `fetch` is stubbed here instead of the S3 client:
 * initiate mints an upload id, complete lists whatever parts the
 * test configures. The thumbnail presign is faked at the presigner
 * seam, and the client mock only builds the presign client.
 */

const listedParts: Array<{ PartNumber: number; ETag: string; Size?: number }> = [];

const fetchCalls: Array<{ url: string; method: string; body: unknown }> = [];

function listPartsXml(): string {
  const inner = listedParts
    .map(
      (p) =>
        `<Part><PartNumber>${p.PartNumber}</PartNumber><ETag>${p.ETag}</ETag><Size>${p.Size ?? 0}</Size></Part>`
    )
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><ListPartsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated>${inner}</ListPartsResult>`;
}

function called(method: string, marker: string): boolean {
  return fetchCalls.some((c) => c.method === method && c.url.includes(marker));
}

vi.mock('@/lib/storage', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    createR2S3Client: () => ({ send: vi.fn() }),
  };
});

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn(async () => 'https://mock-r2.fbuploadpro.com/upload/thumbnail'),
}));

const TEST_SECRET = 'super-secret-session-signing-key-minimum-32-chars-long';
const MAX_BYTES = 524288000; // 500 MB, must match the initiate schema max

describe('Multipart 500 MB server-side cap', () => {
  const userId = '11111111-1111-4111-a111-111111111111';
  let validSessionCookie: string;

  beforeEach(async () => {
    process.env.SESSION_SECRET = TEST_SECRET;
    process.env.R2_ACCOUNT_ID = 'test-account';
    process.env.R2_ACCESS_KEY_ID = 'test-key';
    process.env.R2_SECRET_ACCESS_KEY = 'test-secret';
    process.env.R2_BUCKET_NAME = 'test-bucket';
    process.env.R2_PUBLIC_URL = 'https://media.fbuploadpro.com';
    listedParts.length = 0;
    fetchCalls.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        fetchCalls.push({ url, method: init?.method ?? 'GET', body: init?.body });
        const method = init?.method ?? 'GET';
        if (method === 'POST' && url.includes('uploads=')) {
          return new Response(
            '<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><UploadId>mock-upload-id</UploadId></InitiateMultipartUploadResult>',
            { status: 200, headers: { 'content-type': 'application/xml' } }
          );
        }
        if (method === 'GET' && url.includes('uploadId=')) {
          return new Response(listPartsXml(), {
            status: 200,
            headers: { 'content-type': 'application/xml' },
          });
        }
        if (method === 'POST' && url.includes('uploadId=')) {
          return new Response(
            '<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><ETag>"final"</ETag></CompleteMultipartUploadResult>',
            { status: 200, headers: { 'content-type': 'application/xml' } }
          );
        }
        if (method === 'DELETE' && url.includes('uploadId=')) {
          return new Response(null, { status: 204 });
        }
        return new Response('', { status: 500 });
      })
    );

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
  });

  function initiateRequest(body: Record<string, unknown>): NextRequest {
    return new NextRequest('http://localhost:3000/api/tenant/acme/media/multipart/initiate', {
      method: 'POST',
      headers: { cookie: validSessionCookie },
      body: JSON.stringify(body),
    });
  }

  function completeRequest(body: Record<string, unknown>): NextRequest {
    return new NextRequest('http://localhost:3000/api/tenant/acme/media/multipart/complete', {
      method: 'POST',
      headers: { cookie: validSessionCookie },
      body: JSON.stringify(body),
    });
  }

  const params = { params: Promise.resolve({ subdomain: 'acme' }) };

  it('rejects a declared fileSize over 500 MB at initiate, before any upload is created', async () => {
    const res = await initiatePost(
      initiateRequest({
        fileName: 'huge.mp4',
        fileSize: MAX_BYTES + 1, // 500 MB + 1 byte
        mimeType: 'video/mp4',
      }),
      params
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('INVALID_REQUEST');
    expect(called('POST', 'uploads=')).toBe(false);
  });

  it('accepts a declared fileSize of exactly 500 MB at initiate', async () => {
    const res = await initiatePost(
      initiateRequest({
        fileName: 'big.mp4',
        fileSize: MAX_BYTES,
        mimeType: 'video/mp4',
      }),
      params
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.uploadId).toBe('mock-upload-id');
    expect(called('POST', 'uploads=')).toBe(true);
  });

  it('mints post-staging keys for purpose post-staging and library keys by default', async () => {
    const staged = await initiatePost(
      initiateRequest({
        fileName: 'clip.mp4',
        fileSize: 20 * 1024 * 1024,
        mimeType: 'video/mp4',
        purpose: 'post-staging',
      }),
      params
    );
    expect(staged.status).toBe(200);
    const stagedBody = await staged.json();
    expect(stagedBody.mediaKey).toMatch(
      new RegExp(`^users/${userId}/post-staging/[^/]+/clip\\.mp4$`)
    );
    expect(stagedBody.thumbnailKey).toMatch(
      new RegExp(`^users/${userId}/post-staging/[^/]+/thumbnail\\.webp$`)
    );

    const library = await initiatePost(
      initiateRequest({
        fileName: 'clip.mp4',
        fileSize: 20 * 1024 * 1024,
        mimeType: 'video/mp4',
      }),
      params
    );
    expect(library.status).toBe(200);
    const libraryBody = await library.json();
    expect(libraryBody.mediaKey).toMatch(
      new RegExp(`^users/${userId}/media/[^/]+/clip\\.mp4$`)
    );
  });

  it('rejects actual uploaded bytes over 500 MB at complete and aborts instead of assembling', async () => {
    listedParts.push(
      { PartNumber: 1, ETag: 'etag-1', Size: MAX_BYTES },
      { PartNumber: 2, ETag: 'etag-2', Size: 1 }
    );
    const res = await completePost(
      completeRequest({
        key: `users/${userId}/media/some-id/big.mp4`,
        uploadId: 'mock-upload-id',
        expectedPartCount: 2,
      }),
      params
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('Multipart upload exceeds the 500 MB limit');
    expect(called('DELETE', 'uploadId=')).toBe(true);
    expect(called('POST', 'uploadId=')).toBe(false);
  });

  it('assembles actual uploaded bytes of exactly 500 MB at complete', async () => {
    listedParts.push({ PartNumber: 1, ETag: 'etag-1', Size: MAX_BYTES });
    const res = await completePost(
      completeRequest({
        key: `users/${userId}/media/some-id/big.mp4`,
        uploadId: 'mock-upload-id',
        expectedPartCount: 1,
      }),
      params
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.key).toBe(`users/${userId}/media/some-id/big.mp4`);
    expect(called('POST', 'uploadId=')).toBe(true);
    expect(called('DELETE', 'uploadId=')).toBe(false);
  });

  it('rejects a declared size under the cap when the actual bytes exceed it (declared size is not trusted)', async () => {
    listedParts.push(
      { PartNumber: 1, ETag: 'etag-1', Size: 300 * 1024 * 1024 },
      { PartNumber: 2, ETag: 'etag-2', Size: 300 * 1024 * 1024 }
    );
    const res = await completePost(
      completeRequest({
        key: `users/${userId}/media/some-id/sneaky.mp4`,
        uploadId: 'mock-upload-id',
        expectedPartCount: 2,
      }),
      params
    );

    expect(res.status).toBe(400);
    expect(called('DELETE', 'uploadId=')).toBe(true);
    expect(called('POST', 'uploadId=')).toBe(false);
  });
});
