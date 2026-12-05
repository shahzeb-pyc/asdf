import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { S3Client } from '@aws-sdk/client-s3';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import {
  B2StorageProvider,
  S3StorageProvider,
  createB2S3Client,
  deleteStorageKeysBounded,
  getWriteBackendConfig,
  isStorageNotFoundError,
  writeBackendBucket,
  type B2Config,
} from '../../src/lib/storage';
import { getMultipartBackend } from '../../src/app/api/tenant/[subdomain]/media/multipart/multipart-lib';
import { probeHealth } from '../../src/app/api/health/route';
import type { DatabaseClient } from '@fbuploadpro/contracts';

/**
 * Single-backend behaviour (spec 281): B2 is the only provider.
 * Every test runs against in-memory fake S3 clients and a fake
 * signed-fetch transport — no live B2 is ever touched.
 */

const B2_REGION = 'eu-central-003';
const PUBLIC_BASE = 'https://media.vinsmokemedia.online';

const b2Config: B2Config = {
  applicationKeyId: 'b2_key_id',
  applicationKey: 'b2_application_key',
  bucketName: 'fbuploadpro-media-prod',
  region: B2_REGION,
};

function notFoundError(): Error {
  const err = new Error('NoSuchKey') as Error & {
    $metadata: { httpStatusCode: number };
  };
  err.name = 'NoSuchKey';
  err.$metadata = { httpStatusCode: 404 };
  return err;
}

function serverError(): Error {
  const err = new Error('InternalError') as Error & {
    $metadata: { httpStatusCode: number };
  };
  err.name = 'InternalError';
  err.$metadata = { httpStatusCode: 500 };
  return err;
}

interface StoredObject {
  body: Uint8Array;
  contentType?: string | undefined;
  lastModified: Date;
}

interface FakeCall {
  name: string;
  input: Record<string, unknown>;
}

/** Minimal in-memory S3 stand-in: one bucket's objects + a call log. */
class FakeS3Client {
  readonly store = new Map<string, StoredObject>();
  readonly calls: FakeCall[] = [];
  failGetWith: Error | null = null;

  constructor(readonly bucketName: string) {}

  seed(key: string, body: Uint8Array, contentType = 'video/mp4', lastModified = new Date()): void {
    this.store.set(key, { body, contentType, lastModified });
  }

  async send(command: { input: Record<string, unknown> }): Promise<Record<string, unknown>> {
    const name = command.constructor.name;
    const input = command.input;
    this.calls.push({ name, input });
    switch (name) {
      case 'PutObjectCommand': {
        this.store.set(input.Key as string, {
          body: input.Body as Uint8Array,
          contentType: input.ContentType as string | undefined,
          lastModified: new Date(),
        });
        return {};
      }
      case 'GetObjectCommand': {
        if (this.failGetWith) throw this.failGetWith;
        const entry = this.store.get(input.Key as string);
        if (!entry) throw notFoundError();
        return {
          Body: { transformToByteArray: async () => entry.body },
          ContentType: entry.contentType,
        };
      }
      case 'CopyObjectCommand': {
        const copySource = input.CopySource as string;
        const slash = copySource.indexOf('/');
        const sourceKey = copySource
          .slice(slash + 1)
          .split('/')
          .map((segment) => decodeURIComponent(segment))
          .join('/');
        const entry = this.store.get(sourceKey);
        if (!entry) throw notFoundError();
        this.store.set(input.Key as string, { ...entry, lastModified: new Date() });
        return {};
      }
      case 'ListObjectsV2Command': {
        const prefix = (input.Prefix as string | undefined) ?? '';
        const contents = [...this.store.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([Key, value]) => ({ Key, LastModified: value.lastModified }));
        return { Contents: contents };
      }
      case 'HeadObjectCommand': {
        const entry = this.store.get(input.Key as string);
        if (!entry) throw notFoundError();
        return { ContentLength: entry.body.byteLength, ContentType: entry.contentType };
      }
      default:
        throw new Error(`FakeS3Client: unexpected command ${name}`);
    }
  }
}

/** Fake signed-fetch transport: records deletes, never touches a network. */
class FakeTransport {
  readonly deletedKeys: string[] = [];
  failWith: Error | null = null;

  async deleteObject(key: string): Promise<void> {
    if (this.failWith) throw this.failWith;
    this.deletedKeys.push(key);
  }
}

function buildB2(): {
  provider: B2StorageProvider;
  client: FakeS3Client;
  transport: FakeTransport;
} {
  const client = new FakeS3Client(b2Config.bucketName);
  const transport = new FakeTransport();
  const provider = new B2StorageProvider(
    b2Config,
    PUBLIC_BASE,
    client as never,
    transport as never
  );
  return { provider, client, transport };
}

async function clientHostname(client: S3Client): Promise<string> {
  const endpoint = (await client.config.endpoint?.()) as { hostname: string } | undefined;
  if (!endpoint) throw new Error('S3 client has no endpoint resolver');
  return endpoint.hostname;
}

describe('B2StorageProvider (spec 281)', () => {
  it('writes go to the B2 bucket', async () => {
    const { provider, client } = buildB2();
    const body = new Uint8Array([1, 2, 3]);

    const result = await provider.putObject({ key: 'users/u1/media/a.mp4', body, contentType: 'video/mp4' });

    expect(result.key).toBe('users/u1/media/a.mp4');
    expect(result.publicUrl).toBe(`${PUBLIC_BASE}/users/u1/media/a.mp4`);
    expect(client.store.get('users/u1/media/a.mp4')?.body).toEqual(body);
  });

  it('presigned upload URL host is the B2 endpoint', async () => {
    // Real client (not the fake): presigning reads the client's
    // endpoint config, which the in-memory fake does not carry.
    const provider = new B2StorageProvider(b2Config, PUBLIC_BASE);
    const result = await provider.getPresignedUploadUrl({
      key: 'users/u1/media/a.mp4',
      contentType: 'video/mp4',
    });
    // B2 presigns virtual-hosted style: the bucket is a subdomain of
    // the S3 endpoint host.
    expect(new URL(result.uploadUrl).hostname).toBe(
      'fbuploadpro-media-prod.s3.eu-central-003.backblazeb2.com'
    );
    expect(result.publicUrl).toBe(`${PUBLIC_BASE}/users/u1/media/a.mp4`);
  });

  it('getPublicUrl is the shared public base', () => {
    const { provider } = buildB2();
    expect(provider.getPublicUrl('users/u1/media/a.mp4')).toBe(
      `${PUBLIC_BASE}/users/u1/media/a.mp4`
    );
  });

  it('copy: source on B2 takes the server-side path', async () => {
    const { provider, client } = buildB2();
    const bytes = new Uint8Array([4, 5, 6]);
    client.seed('users/u1/media/new.mp4', bytes, 'video/mp4');

    await provider.copyObject({
      sourceKey: 'users/u1/media/new.mp4',
      destinationKey: 'users/u1/post-media/x/new.mp4',
    });

    expect(client.store.get('users/u1/post-media/x/new.mp4')?.body).toEqual(bytes);
    expect(client.calls.map((call) => call.name)).toEqual(['CopyObjectCommand']);
  });

  it('copy: source on neither backend fails loud', async () => {
    const { provider } = buildB2();
    await expect(
      provider.copyObject({ sourceKey: 'users/u1/media/gone.mp4', destinationKey: 'users/u1/post-media/x/gone.mp4' })
    ).rejects.toThrow('NoSuchKey');
  });

  it('delete goes through the signed-fetch transport, never the SDK', async () => {
    const { provider, client, transport } = buildB2();
    client.seed('users/u1/media/a.mp4', new Uint8Array([1]));

    await provider.deleteObject('users/u1/media/a.mp4');

    expect(transport.deletedKeys).toEqual(['users/u1/media/a.mp4']);
    expect(client.calls.map((call) => call.name)).not.toContain('DeleteObjectCommand');
  });

  it('delete: a transport failure fails loud', async () => {
    const { provider, transport } = buildB2();
    transport.failWith = serverError();
    await expect(provider.deleteObject('users/u1/media/a.mp4')).rejects.toThrow('InternalError');
  });

  it('delete: a provider built without a transport throws instead of silently keeping the object', async () => {
    const client = new FakeS3Client(b2Config.bucketName);
    const provider = new S3StorageProvider(
      { bucketName: b2Config.bucketName, publicUrl: PUBLIC_BASE },
      client as never
    );
    await expect(provider.deleteObject('users/u1/media/a.mp4')).rejects.toThrow(
      /no signed-fetch transport/
    );
  });

  it('listObjects returns the B2 entries for the prefix', async () => {
    const { provider, client } = buildB2();
    const date = new Date('2026-11-26T00:00:00.000Z');
    client.seed('users/u1/post-staging/a.mp4', new Uint8Array([1]), 'video/mp4', date);
    client.seed('users/u1/post-staging/b.mp4', new Uint8Array([2]), 'video/mp4', date);
    client.seed('users/u1/other/c.mp4', new Uint8Array([3]), 'video/mp4', date);

    const listed = await provider.listObjects({ prefix: 'users/u1/post-staging/' });

    expect(listed.map((entry) => entry.key).sort()).toEqual([
      'users/u1/post-staging/a.mp4',
      'users/u1/post-staging/b.mp4',
    ]);
    expect(listed[0]).toEqual({ key: 'users/u1/post-staging/a.mp4', lastModified: date });
  });

  it('isStorageNotFoundError recognises every NotFound spelling', () => {
    expect(isStorageNotFoundError(notFoundError())).toBe(true);
    expect(isStorageNotFoundError({ name: 'NotFound' })).toBe(true);
    expect(isStorageNotFoundError({ Code: 'NoSuchKey' })).toBe(true);
    expect(isStorageNotFoundError({ $metadata: { httpStatusCode: 404 } })).toBe(true);
    expect(isStorageNotFoundError(serverError())).toBe(false);
    expect(isStorageNotFoundError(new Error('boom'))).toBe(false);
    expect(isStorageNotFoundError(null)).toBe(false);
  });
});

describe('deleteStorageKeysBounded (spec 281 §7.3)', () => {
  it('caps in-flight deletes at 10', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const storage = {
      deleteObject: async (_key: string) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
      },
    };
    const keys = Array.from({ length: 25 }, (_, i) => `users/u1/media/${i}.mp4`);

    const result = await deleteStorageKeysBounded(storage, keys);

    expect(result.succeeded).toHaveLength(25);
    expect(result.failed).toEqual([]);
    expect(maxInFlight).toBeLessThanOrEqual(10);
    // Parallelism is real, not serial: more than one in flight.
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it('reports per-key failures without failing fast', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const deleted: string[] = [];
      const storage = {
        deleteObject: async (key: string) => {
          if (key === 'users/u1/media/bad.mp4') throw new Error('boom');
          deleted.push(key);
        },
      };
      const result = await deleteStorageKeysBounded(storage, [
        'users/u1/media/a.mp4',
        'users/u1/media/bad.mp4',
        'users/u1/media/c.mp4',
      ]);
      expect(result.succeeded).toEqual(['users/u1/media/a.mp4', 'users/u1/media/c.mp4']);
      expect(result.failed).toEqual(['users/u1/media/bad.mp4']);
      expect(deleted).toEqual(['users/u1/media/a.mp4', 'users/u1/media/c.mp4']);
      expect(consoleSpy).toHaveBeenCalled();
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('an empty key list deletes nothing and succeeds', async () => {
    const storage = { deleteObject: vi.fn() };
    const result = await deleteStorageKeysBounded(storage, []);
    expect(result).toEqual({ succeeded: [], failed: [] });
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });
});

describe('Write-backend config (spec 281)', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  const setB2Env = () => {
    process.env.B2_APPLICATION_KEY_ID = 'b2_key_id';
    process.env.B2_APPLICATION_KEY = 'b2_application_key';
    process.env.B2_BUCKET_NAME = 'fbuploadpro-media-prod';
    process.env.B2_REGION = B2_REGION;
    process.env.R2_PUBLIC_URL = PUBLIC_BASE;
  };

  const clearStorageEnv = () => {
    delete process.env.R2_PUBLIC_URL;
    delete process.env.B2_APPLICATION_KEY_ID;
    delete process.env.B2_APPLICATION_KEY;
    delete process.env.B2_BUCKET_NAME;
    delete process.env.B2_REGION;
  };

  it('getWriteBackendConfig returns the B2 config when B2 is configured', async () => {
    clearStorageEnv();
    setB2Env();

    const backend = getWriteBackendConfig();
    expect(backend).not.toBeNull();
    expect(backend?.config.bucketName).toBe('fbuploadpro-media-prod');
    expect(backend?.publicUrl).toBe(PUBLIC_BASE);
    expect(writeBackendBucket(backend!)).toEqual({
      bucketName: 'fbuploadpro-media-prod',
      publicUrl: PUBLIC_BASE,
    });
    const client = createB2S3Client(backend!.config);
    expect(await clientHostname(client)).toBe('s3.eu-central-003.backblazeb2.com');
    client.destroy();
  });

  it('getWriteBackendConfig returns null when no backend is configured', () => {
    clearStorageEnv();
    expect(getWriteBackendConfig()).toBeNull();
  });

  it('getWriteBackendConfig returns null when B2 is configured but the public base is missing', () => {
    clearStorageEnv();
    setB2Env();
    delete process.env.R2_PUBLIC_URL;
    expect(getWriteBackendConfig()).toBeNull();
  });

  it('multipart backend uses B2 when configured', async () => {
    clearStorageEnv();
    setB2Env();

    const result = getMultipartBackend();
    expect('client' in result).toBe(true);
    expect('transport' in result).toBe(true);
    if (!('client' in result)) return;
    expect(result.config.bucketName).toBe('fbuploadpro-media-prod');
    expect(result.config.publicUrl).toBe(PUBLIC_BASE);
    expect(await clientHostname(result.client)).toBe('s3.eu-central-003.backblazeb2.com');
  });

  it('multipart backend returns 503 when no backend is configured', async () => {
    clearStorageEnv();
    const result = getMultipartBackend();
    expect('client' in result).toBe(false);
    if ('client' in result) return;
    expect(result.status).toBe(503);
  });
});

describe('Health storage check with B2 only (spec 259)', () => {
  // 64 hex chars, deliberately not the dev fallback key.
  const VALID_TOKEN_KEY =
    'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2';
  const healthyDb = () => ({ query: vi.fn().mockResolvedValue({ rows: [{ '?column?': 1 }] }) });

  const baseEnv: Record<string, string | undefined> = {
    NODE_ENV: 'production',
    SESSION_SECRET: 'session-secret-value-that-is-long-enough-123456',
    NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key-value',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key-value',
    TOKEN_ENCRYPTION_KEY: VALID_TOKEN_KEY,
    B2_APPLICATION_KEY_ID: 'b2_key_id',
    B2_APPLICATION_KEY: 'b2_application_key',
    B2_BUCKET_NAME: 'fbuploadpro-media-prod',
    B2_REGION: B2_REGION,
  };

  it('reports config healthy with B2 configured and no R2 vars', async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: true });
    const res = await probeHealth(healthyDb() as unknown as DatabaseClient, 2000, {
      env: { ...baseEnv },
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(res.statusCode).toBe(200);
    expect(res.payload.checks.config).toBe(true);
  });

  it('reports config unhealthy when B2 is incomplete and R2 is absent', async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: true });
    const env = { ...baseEnv };
    delete env.B2_BUCKET_NAME;
    const res = await probeHealth(healthyDb() as unknown as DatabaseClient, 2000, {
      env,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(res.statusCode).toBe(503);
    expect(res.payload.checks.config).toBe(false);
  });
});

describe('R2-removal regression (spec 281 §10)', () => {
  // Banned identifiers: every R2 integration point the spec removes.
  // R2_PUBLIC_URL is deliberately NOT in this list — it is the shared
  // public base (spec §6.4), not a credential, and it stays.
  const BANNED = [
    'getR2Config',
    'createR2S3Client',
    'R2StorageProvider',
    'DualStorageProvider',
    'R2ConfigSchema',
    'R2Config',
    'resolveR2FetchBackend',
    'headObjectWithR2Fallback',
    'getObjectWithR2Fallback',
    'R2_ACCOUNT_ID',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'R2_BUCKET_NAME',
    'R2_MEDIA_DEV_URL',
    'R2_BUFFER_DEV_URL',
    'createWriteBackendClient',
  ];

  function readFilesRecursively(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        out.push(...readFilesRecursively(full));
      } else if (/\.(ts|tsx)$/.test(entry)) {
        out.push(full);
      }
    }
    return out;
  }

  it('no banned R2 identifier remains in apps/web/src', () => {
    const srcDir = fileURLToPath(new URL('../../src', import.meta.url));
    const files = readFilesRecursively(srcDir);
    expect(files.length).toBeGreaterThan(0);
    const hits: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      for (const banned of BANNED) {
        if (content.includes(banned)) {
          hits.push(`${file}: ${banned}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });
});
