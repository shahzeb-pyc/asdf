import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  S3SignedFetchTransport,
  S3FetchError,
  resolveS3FetchBackend,
  resolveR2FetchBackend,
  createS3FetchTransport,
  headObjectWithR2Fallback,
  getObjectWithR2Fallback,
} from '../../src/lib/storage-signed-fetch';

/**
 * Signed-fetch S3 transport (spec 273).
 *
 * Every test drives the transport through a fake `fetch` — no live
 * B2/R2 call ever leaves the test. Each test fails if the transport
 * is removed or regressed to the SDK: the Authorization header
 * assertions fail without signing, the retry assertions fail
 * without the retry loop, and the XML assertions fail without the
 * response parsing.
 */

const B2_ENDPOINT = {
  endpoint: 'https://s3.eu-central-003.backblazeb2.com',
  region: 'eu-central-003',
  accessKeyId: 'test-key-id',
  secretAccessKey: 'test-secret-key',
};
const R2_ENDPOINT = {
  endpoint: 'https://test-account.r2.cloudflarestorage.com',
  region: 'auto',
  accessKeyId: 'test-key-id',
  secretAccessKey: 'test-secret-key',
};
const BUCKET = 'test-bucket';
const KEY = 'users/user-1/media/media-1/Screenshot_2026-11-29_183650.png';

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function makeFetchRecorder(scripted: Array<{ status: number; headers?: Record<string, string>; body?: string }>) {
  const calls: RecordedCall[] = [];
  let index = 0;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const step = scripted[Math.min(index, scripted.length - 1)];
    index += 1;
    const headers = new Headers();
    headers.set('content-type', 'application/xml');
    for (const [name, value] of Object.entries(step.headers ?? {})) {
      headers.set(name, value);
    }
    calls.push({
      url,
      method: init?.method ?? 'GET',
      headers: { ...(init?.headers as Record<string, string>) },
      body: init?.body,
    });
    // 204/304 are null-body statuses: the Response constructor
    // rejects a body with them, so pass null explicitly.
    const body =
      step.status === 204 || step.status === 304 ? null : (step.body ?? '');
    return new Response(body, { status: step.status, headers });
  });
  return { fetchMock, calls };
}

const CREATE_XML =
  '<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>test-bucket</Bucket><Key>k</Key><UploadId>mock-upload-id</UploadId></InitiateMultipartUploadResult>';

function listPartsXml(parts: Array<{ n: number; etag: string; size: number }>): string {
  const inner = parts
    .map(
      (p) =>
        `<Part><PartNumber>${p.n}</PartNumber><ETag>${p.etag}</ETag><Size>${p.size}</Size></Part>`
    )
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><ListPartsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated>${inner}</ListPartsResult>`;
}

const NO_SUCH_UPLOAD_XML =
  '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchUpload</Code><Message>The specified multipart upload does not exist.</Message></Error>';

describe('S3SignedFetchTransport', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('HEAD 200 returns content-length/type and signs the request (SigV4 header, path-style B2 URL)', async () => {
    const { fetchMock, calls } = makeFetchRecorder([
      { status: 200, headers: { 'content-length': '51570', 'content-type': 'image/png' } },
    ]);
    const transport = new S3SignedFetchTransport(B2_ENDPOINT, BUCKET, fetchMock as unknown as typeof fetch);

    const meta = await transport.headObject(KEY);

    expect(meta).toEqual({ contentLength: 51570, contentType: 'image/png' });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('HEAD');
    expect(calls[0].url).toBe(`https://s3.eu-central-003.backblazeb2.com/${BUCKET}/${KEY}`);
    expect(calls[0].headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=test-key-id\//);
    expect(calls[0].headers.authorization).toContain('SignedHeaders=host;');
  });

  it('HEAD percent-encodes the key in the URL (space becomes %20)', async () => {
    const { fetchMock, calls } = makeFetchRecorder([
      { status: 200, headers: { 'content-length': '10', 'content-type': 'image/png' } },
    ]);
    const transport = new S3SignedFetchTransport(B2_ENDPOINT, BUCKET, fetchMock as unknown as typeof fetch);

    await transport.headObject('users/user-1/media/media-1/My File.png');

    expect(calls[0].url).toBe(
      `https://s3.eu-central-003.backblazeb2.com/${BUCKET}/users/user-1/media/media-1/My%20File.png`
    );
    expect(calls[0].headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
  });

  it('HEAD 404 returns null and is not retried', async () => {
    const { fetchMock, calls } = makeFetchRecorder([{ status: 404, body: '' }]);
    const transport = new S3SignedFetchTransport(B2_ENDPOINT, BUCKET, fetchMock as unknown as typeof fetch);

    const meta = await transport.headObject(KEY);

    expect(meta).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('HEAD 503 then 200 succeeds after one retry', async () => {
    const { fetchMock, calls } = makeFetchRecorder([
      { status: 503, body: '' },
      { status: 200, headers: { 'content-length': '51570', 'content-type': 'image/png' } },
    ]);
    const transport = new S3SignedFetchTransport(B2_ENDPOINT, BUCKET, fetchMock as unknown as typeof fetch);

    const meta = await transport.headObject(KEY);

    expect(meta).toEqual({ contentLength: 51570, contentType: 'image/png' });
    expect(calls).toHaveLength(2);
  });

  it('HEAD 503 three times throws after 3 attempts', async () => {
    const { fetchMock, calls } = makeFetchRecorder([
      { status: 503, body: '' },
      { status: 503, body: '' },
      { status: 503, body: '' },
    ]);
    const transport = new S3SignedFetchTransport(B2_ENDPOINT, BUCKET, fetchMock as unknown as typeof fetch);

    await expect(transport.headObject(KEY)).rejects.toBeInstanceOf(S3FetchError);
    expect(calls).toHaveLength(3);
  });

  it('Retry-After is honoured: a 1s Retry-After delays the retry by ~1s', async () => {
    const { fetchMock, calls } = makeFetchRecorder([
      { status: 503, headers: { 'retry-after': '1' }, body: '' },
      { status: 200, headers: { 'content-length': '51570', 'content-type': 'image/png' } },
    ]);
    const transport = new S3SignedFetchTransport(B2_ENDPOINT, BUCKET, fetchMock as unknown as typeof fetch);

    const started = Date.now();
    const meta = await transport.headObject(KEY);
    const elapsed = Date.now() - started;

    expect(meta).toEqual({ contentLength: 51570, contentType: 'image/png' });
    expect(calls).toHaveLength(2);
    expect(elapsed).toBeGreaterThanOrEqual(900);
  });

  it('a fetch throw is retried, then succeeds', async () => {
    const calls: RecordedCall[] = [];
    let attempts = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      attempts += 1;
      calls.push({
        url,
        method: init?.method ?? 'GET',
        headers: { ...(init?.headers as Record<string, string>) },
        body: init?.body,
      });
      if (attempts === 1) {
        throw new TypeError('fetch failed');
      }
      return new Response('', {
        status: 200,
        headers: { 'content-length': '51570', 'content-type': 'image/png' },
      });
    });
    const transport = new S3SignedFetchTransport(B2_ENDPOINT, BUCKET, fetchMock as unknown as typeof fetch);

    const meta = await transport.headObject(KEY);

    expect(meta).toEqual({ contentLength: 51570, contentType: 'image/png' });
    expect(calls).toHaveLength(2);
  });

  it('a 403 is not retried and throws immediately', async () => {
    const { fetchMock, calls } = makeFetchRecorder([{ status: 403, body: '' }]);
    const transport = new S3SignedFetchTransport(B2_ENDPOINT, BUCKET, fetchMock as unknown as typeof fetch);

    await expect(transport.headObject(KEY)).rejects.toBeInstanceOf(S3FetchError);
    expect(calls).toHaveLength(1);
  });

  it('createMultipartUpload POSTs ?uploads and returns the upload id', async () => {
    const { fetchMock, calls } = makeFetchRecorder([{ status: 200, body: CREATE_XML }]);
    const transport = new S3SignedFetchTransport(B2_ENDPOINT, BUCKET, fetchMock as unknown as typeof fetch);

    const uploadId = await transport.createMultipartUpload(KEY, 'video/mp4');

    expect(uploadId).toBe('mock-upload-id');
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toContain(`/${BUCKET}/${KEY}?uploads=`);
    expect(calls[0].headers['content-type']).toBe('video/mp4');
    expect(calls[0].headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
  });

  it('createMultipartUpload returns null when the 200 carries no upload id', async () => {
    const { fetchMock } = makeFetchRecorder([{ status: 200, body: '<InitiateMultipartUploadResult/>' }]);
    const transport = new S3SignedFetchTransport(B2_ENDPOINT, BUCKET, fetchMock as unknown as typeof fetch);

    await expect(transport.createMultipartUpload(KEY, 'video/mp4')).resolves.toBeNull();
  });

  it('listParts parses parts with quoted ETags and sizes', async () => {
    const { fetchMock, calls } = makeFetchRecorder([
      {
        status: 200,
        body: listPartsXml([
          { n: 1, etag: '"aaa111"', size: 5242880 },
          { n: 2, etag: '"bbb222"', size: 1024 },
        ]),
      },
    ]);
    const transport = new S3SignedFetchTransport(B2_ENDPOINT, BUCKET, fetchMock as unknown as typeof fetch);

    const parts = await transport.listParts(KEY, 'mock-upload-id');

    expect(parts).toEqual([
      { partNumber: 1, etag: '"aaa111"', size: 5242880 },
      { partNumber: 2, etag: '"bbb222"', size: 1024 },
    ]);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url).toContain('uploadId=mock-upload-id');
    expect(calls[0].url).toContain('max-parts=1000');
  });

  it('listParts throws on a truncated listing', async () => {
    const { fetchMock } = makeFetchRecorder([
      {
        status: 200,
        body: '<?xml version="1.0" encoding="UTF-8"?><ListPartsResult><IsTruncated>true</IsTruncated></ListPartsResult>',
      },
    ]);
    const transport = new S3SignedFetchTransport(B2_ENDPOINT, BUCKET, fetchMock as unknown as typeof fetch);

    await expect(transport.listParts(KEY, 'mock-upload-id')).rejects.toThrow(/truncated/);
  });

  it('listParts 404 with a NoSuchUpload code throws an error named NoSuchUpload', async () => {
    const { fetchMock } = makeFetchRecorder([{ status: 404, body: NO_SUCH_UPLOAD_XML }]);
    const transport = new S3SignedFetchTransport(B2_ENDPOINT, BUCKET, fetchMock as unknown as typeof fetch);

    const error = await transport
      .listParts(KEY, 'mock-upload-id')
      .then(
        () => null,
        (err: unknown) => err
      );

    expect(error).toBeInstanceOf(S3FetchError);
    expect((error as Error).name).toBe('NoSuchUpload');
    expect((error as S3FetchError).status).toBe(404);
  });

  it('completeMultipartUpload POSTs the parts XML sorted by part number', async () => {
    const { fetchMock, calls } = makeFetchRecorder([
      {
        status: 200,
        body: '<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><ETag>"final"</ETag></CompleteMultipartUploadResult>',
      },
    ]);
    const transport = new S3SignedFetchTransport(B2_ENDPOINT, BUCKET, fetchMock as unknown as typeof fetch);

    await transport.completeMultipartUpload(KEY, 'mock-upload-id', [
      { partNumber: 2, etag: '"bbb222"', size: 1024 },
      { partNumber: 1, etag: '"aaa111"', size: 5242880 },
    ]);

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toContain('uploadId=mock-upload-id');
    expect(calls[0].body).toBe(
      '<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"aaa111"</ETag></Part><Part><PartNumber>2</PartNumber><ETag>"bbb222"</ETag></Part></CompleteMultipartUpload>'
    );
  });

  it('abortMultipartUpload DELETEs the upload id', async () => {
    const { fetchMock, calls } = makeFetchRecorder([{ status: 204, body: '' }]);
    const transport = new S3SignedFetchTransport(B2_ENDPOINT, BUCKET, fetchMock as unknown as typeof fetch);

    await transport.abortMultipartUpload(KEY, 'mock-upload-id');

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('DELETE');
    expect(calls[0].url).toContain('uploadId=mock-upload-id');
  });

  it('uses the R2 endpoint and auto region when only R2 is configured', async () => {
    const { fetchMock, calls } = makeFetchRecorder([
      { status: 200, headers: { 'content-length': '1' } },
    ]);
    const r2Transport = new S3SignedFetchTransport(R2_ENDPOINT, BUCKET, fetchMock as unknown as typeof fetch);

    await r2Transport.headObject(KEY);

    expect(calls[0].url).toBe(`https://test-account.r2.cloudflarestorage.com/${BUCKET}/${KEY}`);
    expect(calls[0].headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
  });
});

describe('resolveS3FetchBackend / createS3FetchTransport', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    for (const name of [
      'R2_ACCOUNT_ID',
      'R2_ACCESS_KEY_ID',
      'R2_SECRET_ACCESS_KEY',
      'R2_BUCKET_NAME',
      'R2_PUBLIC_URL',
      'B2_APPLICATION_KEY_ID',
      'B2_APPLICATION_KEY',
      'B2_BUCKET_NAME',
      'B2_REGION',
    ]) {
      delete process.env[name];
    }
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('resolves B2 first when both backends are configured', () => {
    process.env.R2_ACCOUNT_ID = 'test-account';
    process.env.R2_ACCESS_KEY_ID = 'r2-key';
    process.env.R2_SECRET_ACCESS_KEY = 'r2-secret';
    process.env.R2_BUCKET_NAME = 'r2-bucket';
    process.env.R2_PUBLIC_URL = 'https://media.fbuploadpro.com';
    process.env.B2_APPLICATION_KEY_ID = 'b2-key-id';
    process.env.B2_APPLICATION_KEY = 'b2-key';
    process.env.B2_BUCKET_NAME = 'fbuploadpro-media-prod';
    process.env.B2_REGION = 'eu-central-003';

    const resolved = resolveS3FetchBackend();

    expect(resolved?.endpoint.endpoint).toBe('https://s3.eu-central-003.backblazeb2.com');
    expect(resolved?.endpoint.region).toBe('eu-central-003');
    expect(resolved?.endpoint.accessKeyId).toBe('b2-key-id');
    expect(resolved?.bucketName).toBe('fbuploadpro-media-prod');
    expect(resolved?.publicUrl).toBe('https://media.fbuploadpro.com');
  });

  it('resolves R2 with the auto signing region when only R2 is configured', () => {
    process.env.R2_ACCOUNT_ID = 'test-account';
    process.env.R2_ACCESS_KEY_ID = 'r2-key';
    process.env.R2_SECRET_ACCESS_KEY = 'r2-secret';
    process.env.R2_BUCKET_NAME = 'r2-bucket';
    process.env.R2_PUBLIC_URL = 'https://media.fbuploadpro.com';

    const resolved = resolveS3FetchBackend();

    expect(resolved?.endpoint.endpoint).toBe('https://test-account.r2.cloudflarestorage.com');
    expect(resolved?.endpoint.region).toBe('auto');
    expect(resolved?.bucketName).toBe('r2-bucket');
  });

  it('returns null when neither backend is configured', () => {
    expect(resolveS3FetchBackend()).toBeNull();
    expect(createS3FetchTransport()).toBeNull();
  });

  it('createS3FetchTransport builds a transport bound to the resolved bucket', () => {
    process.env.R2_ACCOUNT_ID = 'test-account';
    process.env.R2_ACCESS_KEY_ID = 'r2-key';
    process.env.R2_SECRET_ACCESS_KEY = 'r2-secret';
    process.env.R2_BUCKET_NAME = 'r2-bucket';
    process.env.R2_PUBLIC_URL = 'https://media.fbuploadpro.com';

    const resolved = createS3FetchTransport();

    expect(resolved?.bucketName).toBe('r2-bucket');
    expect(resolved?.publicUrl).toBe('https://media.fbuploadpro.com');
    expect(resolved?.transport).toBeInstanceOf(S3SignedFetchTransport);
  });
});

describe('headObjectWithR2Fallback / getObjectWithR2Fallback (spec 278)', () => {
  // The billing screenshot checks resolve the active write backend
  // first (B2 since the flip) and fall back to R2 on 404, because
  // pre-flip screenshots live in R2 only. Every test drives the
  // helpers through a fake fetch — no live B2/R2 call ever leaves
  // the test — and each test fails if the fallback is removed: the
  // R2-fallback cases would answer null and the B2-hit case would
  // hit the wrong endpoint.
  const savedEnv = { ...process.env };
  const B2_URL = `https://s3.eu-central-003.backblazeb2.com/fbuploadpro-media-prod/${KEY}`;
  const R2_URL = `https://test-account.r2.cloudflarestorage.com/r2-bucket/${KEY}`;

  function setBothBackends() {
    process.env.R2_ACCOUNT_ID = 'test-account';
    process.env.R2_ACCESS_KEY_ID = 'r2-key';
    process.env.R2_SECRET_ACCESS_KEY = 'r2-secret';
    process.env.R2_BUCKET_NAME = 'r2-bucket';
    process.env.R2_PUBLIC_URL = 'https://media.fbuploadpro.com';
    process.env.B2_APPLICATION_KEY_ID = 'b2-key-id';
    process.env.B2_APPLICATION_KEY = 'b2-key';
    process.env.B2_BUCKET_NAME = 'fbuploadpro-media-prod';
    process.env.B2_REGION = 'eu-central-003';
  }

  function setR2Only() {
    process.env.R2_ACCOUNT_ID = 'test-account';
    process.env.R2_ACCESS_KEY_ID = 'r2-key';
    process.env.R2_SECRET_ACCESS_KEY = 'r2-secret';
    process.env.R2_BUCKET_NAME = 'r2-bucket';
    process.env.R2_PUBLIC_URL = 'https://media.fbuploadpro.com';
  }

  beforeEach(() => {
    for (const name of [
      'R2_ACCOUNT_ID',
      'R2_ACCESS_KEY_ID',
      'R2_SECRET_ACCESS_KEY',
      'R2_BUCKET_NAME',
      'R2_PUBLIC_URL',
      'B2_APPLICATION_KEY_ID',
      'B2_APPLICATION_KEY',
      'B2_BUCKET_NAME',
      'B2_REGION',
    ]) {
      delete process.env[name];
    }
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('resolveR2FetchBackend returns the R2 endpoint when configured, null when not', () => {
    expect(resolveR2FetchBackend()).toBeNull();
    setR2Only();
    const resolved = resolveR2FetchBackend();
    expect(resolved?.endpoint.endpoint).toBe('https://test-account.r2.cloudflarestorage.com');
    expect(resolved?.bucketName).toBe('r2-bucket');
  });

  it('headObject hits B2 only when the object is there (post-flip screenshot)', async () => {
    setBothBackends();
    const { fetchMock, calls } = makeFetchRecorder([
      { status: 200, headers: { 'content-length': '1234', 'content-type': 'image/png' } },
    ]);

    const meta = await headObjectWithR2Fallback(KEY, fetchMock as unknown as typeof fetch);

    expect(meta).toEqual({ contentLength: 1234, contentType: 'image/png' });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('HEAD');
    expect(calls[0].url).toBe(B2_URL);
  });

  it('headObject falls back to R2 when B2 answers 404 (pre-flip screenshot)', async () => {
    setBothBackends();
    const { fetchMock, calls } = makeFetchRecorder([
      { status: 404 },
      { status: 200, headers: { 'content-length': '1234', 'content-type': 'image/png' } },
    ]);

    const meta = await headObjectWithR2Fallback(KEY, fetchMock as unknown as typeof fetch);

    expect(meta).toEqual({ contentLength: 1234, contentType: 'image/png' });
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe(B2_URL);
    expect(calls[1].url).toBe(R2_URL);
  });

  it('headObject returns null when both backends answer 404', async () => {
    setBothBackends();
    const { fetchMock, calls } = makeFetchRecorder([{ status: 404 }, { status: 404 }]);

    const meta = await headObjectWithR2Fallback(KEY, fetchMock as unknown as typeof fetch);

    expect(meta).toBeNull();
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe(B2_URL);
    expect(calls[1].url).toBe(R2_URL);
  });

  it('headObject probes R2 exactly once when R2 is the write backend', async () => {
    setR2Only();
    const { fetchMock, calls } = makeFetchRecorder([{ status: 404 }]);

    const meta = await headObjectWithR2Fallback(KEY, fetchMock as unknown as typeof fetch);

    expect(meta).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(R2_URL);
  });

  it('headObject throws without touching R2 when B2 fails non-404', async () => {
    setBothBackends();
    const { fetchMock, calls } = makeFetchRecorder([
      { status: 503 },
      { status: 503 },
      { status: 503 },
    ]);

    await expect(
      headObjectWithR2Fallback(KEY, fetchMock as unknown as typeof fetch)
    ).rejects.toThrow();
    // Three attempts against B2 (the retry loop), none against R2.
    expect(calls).toHaveLength(3);
    expect(calls.every((call) => call.url === B2_URL)).toBe(true);
  });

  it('headObject returns null without any fetch when no backend is configured', async () => {
    const { fetchMock, calls } = makeFetchRecorder([{ status: 200 }]);

    const meta = await headObjectWithR2Fallback(KEY, fetchMock as unknown as typeof fetch);

    expect(meta).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('getObject returns the B2 bytes when the object is there', async () => {
    setBothBackends();
    const { fetchMock, calls } = makeFetchRecorder([
      { status: 200, headers: { 'content-type': 'image/png' }, body: 'PNGDATA' },
    ]);

    const object = await getObjectWithR2Fallback(KEY, fetchMock as unknown as typeof fetch);

    expect(object).not.toBeNull();
    expect(new TextDecoder().decode(object!.body)).toBe('PNGDATA');
    expect(object!.contentType).toBe('image/png');
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url).toBe(B2_URL);
  });

  it('getObject falls back to R2 when B2 answers 404', async () => {
    setBothBackends();
    const { fetchMock, calls } = makeFetchRecorder([
      { status: 404 },
      { status: 200, headers: { 'content-type': 'image/png' }, body: 'PNGDATA' },
    ]);

    const object = await getObjectWithR2Fallback(KEY, fetchMock as unknown as typeof fetch);

    expect(object).not.toBeNull();
    expect(new TextDecoder().decode(object!.body)).toBe('PNGDATA');
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe(B2_URL);
    expect(calls[1].url).toBe(R2_URL);
  });

  it('getObject returns null when both backends answer 404', async () => {
    setBothBackends();
    const { fetchMock, calls } = makeFetchRecorder([{ status: 404 }, { status: 404 }]);

    const object = await getObjectWithR2Fallback(KEY, fetchMock as unknown as typeof fetch);

    expect(object).toBeNull();
    expect(calls).toHaveLength(2);
  });
});
