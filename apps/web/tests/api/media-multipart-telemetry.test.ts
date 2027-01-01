import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { signSessionToken } from '@fbuploadpro/contracts';
import { POST as initiatePost } from '../../src/app/api/tenant/[subdomain]/media/multipart/initiate/route';
import { POST as completePost } from '../../src/app/api/tenant/[subdomain]/media/multipart/complete/route';
import { POST as abortPost } from '../../src/app/api/tenant/[subdomain]/media/multipart/abort/route';
import { POST as telemetryPost } from '../../src/app/api/tenant/[subdomain]/media/multipart/telemetry/route';
import { logUploadTelemetry } from '../../src/app/api/tenant/[subdomain]/media/multipart/multipart-lib';

/**
 * Spec 366 — upload telemetry. Every multipart stage leaves a
 * server-visible `[upload-telemetry]` record (initiate / complete /
 * abort from their routes, part_failure from the client report),
 * carrying sizes/counts/error class but never the filename, object
 * key, or raw upload id. The client report route is authenticated,
 * key-ownership-checked, and schema-bounded.
 */

vi.mock('@/lib/storage', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    createB2S3Client: () => ({ send: vi.fn() }),
  };
});

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn(async () => 'https://mock-r2.fbuploadpro.com/upload/thumbnail'),
}));

const TEST_SECRET = 'test-session-secret-at-least-32-chars-long!!';
const PART_BYTES = 5 * 1024 * 1024;

describe('Multipart upload telemetry (spec 366)', () => {
  const userId = '11111111-1111-4111-a111-111111111111';
  let validSessionCookie: string;
  let infoSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    process.env.SESSION_SECRET = TEST_SECRET;
    process.env.B2_APPLICATION_KEY_ID = 'b2-key-id';
    process.env.B2_APPLICATION_KEY = 'b2-key';
    process.env.B2_BUCKET_NAME = 'test-bucket';
    process.env.B2_REGION = 'eu-central-003';
    process.env.R2_PUBLIC_URL = 'https://media.fbuploadpro.com';
    infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (method === 'POST' && url.includes('uploads=')) {
          return new Response(
            '<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><UploadId>mock-upload-id</UploadId></InitiateMultipartUploadResult>',
            { status: 200, headers: { 'content-type': 'application/xml' } }
          );
        }
        if (method === 'GET' && url.includes('uploadId=')) {
          const parts = [1, 2, 3]
            .map(
              (n) =>
                `<Part><PartNumber>${n}</PartNumber><ETag>"e${n}"</ETag><Size>${n === 3 ? 1024 : PART_BYTES}</Size></Part>`
            )
            .join('');
          return new Response(
            `<?xml version="1.0" encoding="UTF-8"?><ListPartsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated>${parts}</ListPartsResult>`,
            { status: 200, headers: { 'content-type': 'application/xml' } }
          );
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
    vi.restoreAllMocks();
  });

  const params = { params: Promise.resolve({ subdomain: 'acme' }) };
  const ownKey = `users/${userId}/media/some-id/clip.mp4`;

  function request(path: string, body: Record<string, unknown>, cookie = validSessionCookie) {
    return new NextRequest(`http://localhost:3000/api/tenant/acme/media/multipart/${path}`, {
      method: 'POST',
      headers: cookie ? { cookie } : {},
      body: JSON.stringify(body),
    });
  }

  function telemetryLines(): Array<Record<string, unknown>> {
    return (infoSpy.mock.calls as unknown[][])
      .filter(([tag]) => tag === '[upload-telemetry]')
      .map(([, line]) => JSON.parse(line as string) as Record<string, unknown>);
  }

  it('logs initiate with file size and workspace, without filename or raw upload id', async () => {
    const res = await initiatePost(
      request('initiate', { fileName: 'clip.mp4', fileSize: 12_582_912, mimeType: 'video/mp4' }),
      params
    );
    expect(res.status).toBe(200);
    const lines = telemetryLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      stage: 'initiate',
      tenant_id: 'acme',
      user_id: userId,
      file_size_bytes: 12_582_912,
      purpose: 'library',
    });
    const raw = JSON.stringify(lines[0]);
    expect(raw).not.toContain('clip.mp4');
    expect(raw).not.toContain('mock-upload-id');
    expect(lines[0].upload_ref).toMatch(/^[0-9a-f]{12}$/);
  });

  it('logs complete with actual bytes and part count', async () => {
    const res = await completePost(
      request('complete', { key: ownKey, uploadId: 'mock-upload-id', expectedPartCount: 3 }),
      params
    );
    expect(res.status).toBe(200);
    const lines = telemetryLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      stage: 'complete',
      tenant_id: 'acme',
      user_id: userId,
      file_size_bytes: PART_BYTES * 2 + 1024,
      part_count: 3,
    });
    expect(JSON.stringify(lines[0])).not.toContain('clip.mp4');
  });

  it('logs abort', async () => {
    const res = await abortPost(
      request('abort', { key: ownKey, uploadId: 'mock-upload-id' }),
      params
    );
    expect(res.status).toBe(200);
    expect(telemetryLines()).toHaveLength(1);
    expect(telemetryLines()[0]).toMatchObject({ stage: 'abort', tenant_id: 'acme' });
  });

  it('records a client-reported part failure', async () => {
    const res = await telemetryPost(
      request('telemetry', {
        key: ownKey,
        uploadId: 'mock-upload-id',
        fileSize: 12_582_912,
        partSize: PART_BYTES,
        partNumber: 1,
        partCount: 3,
        errorClass: 'network',
      }),
      params
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const lines = telemetryLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      stage: 'part_failure',
      tenant_id: 'acme',
      user_id: userId,
      file_size_bytes: 12_582_912,
      part_size_bytes: PART_BYTES,
      part_number: 1,
      part_count: 3,
      error_class: 'network',
    });
    expect(JSON.stringify(lines[0])).not.toContain('clip.mp4');
  });

  it('rejects an unauthenticated part-failure report', async () => {
    const res = await telemetryPost(
      request(
        'telemetry',
        {
          key: ownKey,
          uploadId: 'mock-upload-id',
          fileSize: 100,
          partSize: 100,
          partNumber: 1,
          partCount: 1,
          errorClass: 'network',
        },
        ''
      ),
      params
    );
    expect(res.status).toBe(401);
    expect(telemetryLines()).toHaveLength(0);
  });

  it('rejects a report for another user\'s key (403, nothing logged)', async () => {
    const res = await telemetryPost(
      request('telemetry', {
        key: 'users/someone-else/media/x/clip.mp4',
        uploadId: 'mock-upload-id',
        fileSize: 100,
        partSize: 100,
        partNumber: 1,
        partCount: 1,
        errorClass: 'network',
      }),
      params
    );
    expect(res.status).toBe(403);
    expect(telemetryLines()).toHaveLength(0);
  });

  it('rejects out-of-bounds payloads (free-text error class, oversized counts)', async () => {
    for (const body of [
      { errorClass: 'my connection died lol' },
      { partNumber: 10_001 },
      { fileSize: 524288001 },
      { partSize: 16 * 1024 * 1024 + 1 },
      { httpStatus: 999 },
    ]) {
      const res = await telemetryPost(
        request('telemetry', {
          key: ownKey,
          uploadId: 'mock-upload-id',
          fileSize: 100,
          partSize: 100,
          partNumber: 1,
          partCount: 1,
          errorClass: 'network',
          ...body,
        }),
        params
      );
      expect(res.status).toBe(400);
    }
    expect(telemetryLines()).toHaveLength(0);
  });

  it('telemetry helper never throws into the caller, even if logging fails', () => {
    infoSpy.mockImplementation(() => {
      throw new Error('log sink down');
    });
    expect(() =>
      logUploadTelemetry({
        stage: 'abort',
        subdomain: 'acme',
        userId,
        uploadId: 'mock-upload-id',
      })
    ).not.toThrow();
    // The failure itself is logged loud, not swallowed.
    expect(console.error).toHaveBeenCalledWith(
      '[upload-telemetry] failed to record telemetry event',
      expect.any(Error)
    );
  });
});
