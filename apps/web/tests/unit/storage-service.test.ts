import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { MockStorageProvider, getMockStorageProvider } from '../helpers/mock-storage';
import {
  B2StorageProvider,
  getStorageService,
  type B2Config,
} from '../../src/lib/storage';

describe('Storage Service Providers', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('MockStorageProvider', () => {
    it('generates presigned upload URLs and computes public URLs', async () => {
      const mock = new MockStorageProvider();
      const result = await mock.getPresignedUploadUrl({
        key: 'users/123/media/abc/video.mp4',
        contentType: 'video/mp4',
        expiresInSeconds: 600,
      });

      expect(result.expiresInSeconds).toBe(600);
      expect(result.uploadUrl).toContain('mock-r2.fbuploadpro.com');
      expect(result.uploadUrl).toContain(encodeURIComponent('users/123/media/abc/video.mp4'));
      expect(result.publicUrl).toBe('https://media.fbuploadpro.com/users/123/media/abc/video.mp4');
      expect(mock.requestedUploadKeys.has('users/123/media/abc/video.mp4')).toBe(true);
    });

    it('encodes non-ASCII keys in public URLs like the real provider (spec 257)', async () => {
      const mock = new MockStorageProvider();
      const result = await mock.getPresignedUploadUrl({
        key: 'users/123/media/abc/कलयुग_का_महासंग्राम.mp4',
        contentType: 'video/mp4',
        expiresInSeconds: 600,
      });

      expect(result.publicUrl).toBe(
        'https://media.fbuploadpro.com/users/123/media/abc/%E0%A4%95%E0%A4%B2%E0%A4%AF%E0%A5%81%E0%A4%97_%E0%A4%95%E0%A4%BE_%E0%A4%AE%E0%A4%B9%E0%A4%BE%E0%A4%B8%E0%A4%82%E0%A4%97%E0%A5%8D%E0%A4%B0%E0%A4%BE%E0%A4%AE.mp4'
      );
    });

    it('uploads objects via putObject and tracks uploadedObjects', async () => {
      const mock = new MockStorageProvider();
      const key = 'users/123/media/abc/downloaded.mp4';
      const payload = new Uint8Array([1, 2, 3, 4, 5]);

      const result = await mock.putObject({
        key,
        body: payload,
        contentType: 'video/mp4',
      });

      expect(result.key).toBe(key);
      expect(result.publicUrl).toBe('https://media.fbuploadpro.com/users/123/media/abc/downloaded.mp4');
      expect(result.byteLength).toBe(5);
      expect(mock.uploadedObjects.get(key)).toEqual({
        contentType: 'video/mp4',
        byteLength: 5,
        // Added with the media/posting separation: the mock tracks
        // upload time so listObjects can report lastModified for
        // the staged-upload sweep's age check.
        uploadedAt: expect.any(Date),
      });

      await mock.deleteObject(key);
      expect(mock.uploadedObjects.has(key)).toBe(false);
    });

    it('deletes objects and updates tracked keys', async () => {
      const mock = new MockStorageProvider();
      const key = 'users/123/media/abc/image.png';

      await mock.getPresignedUploadUrl({ key, contentType: 'image/png' });
      expect(mock.requestedUploadKeys.has(key)).toBe(true);

      await mock.deleteObject(key);
      expect(mock.deletedKeys.has(key)).toBe(true);
      expect(mock.requestedUploadKeys.has(key)).toBe(false);

      mock.reset();
      expect(mock.deletedKeys.size).toBe(0);
    });
  });

  describe('B2StorageProvider', () => {
    const fakeConfig: B2Config = {
      applicationKeyId: 'b2_key_id',
      applicationKey: 'b2_application_key',
      bucketName: 'fbuploadpro-media-prod',
      region: 'eu-central-003',
    };
    const publicBase = 'https://media.customdomain.com';

    it('computes public URLs correctly using the shared public base', () => {
      const provider = new B2StorageProvider(fakeConfig, publicBase);
      const url = provider.getPublicUrl('users/tenant-1/media/file.mp4');
      expect(url).toBe('https://media.customdomain.com/users/tenant-1/media/file.mp4');
    });

    it('percent-encodes non-ASCII path segments and preserves slashes (spec 257)', () => {
      const provider = new B2StorageProvider(fakeConfig, publicBase);
      const url = provider.getPublicUrl(
        'users/tenant-1/publish-now-temp/aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa/कलयुग_का_महासंग्राम.mp4'
      );
      expect(url).toBe(
        'https://media.customdomain.com/users/tenant-1/publish-now-temp/aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa/%E0%A4%95%E0%A4%B2%E0%A4%AF%E0%A5%81%E0%A4%97_%E0%A4%95%E0%A4%BE_%E0%A4%AE%E0%A4%B9%E0%A4%BE%E0%A4%B8%E0%A4%82%E0%A4%97%E0%A5%8D%E0%A4%B0%E0%A4%BE%E0%A4%AE.mp4'
      );
    });

    it('percent-encodes spaces while leaving ASCII keys byte-identical', () => {
      const provider = new B2StorageProvider(fakeConfig, publicBase);
      expect(provider.getPublicUrl('users/tenant-1/media/My Photo (1).jpg')).toBe(
        'https://media.customdomain.com/users/tenant-1/media/My%20Photo%20(1).jpg'
      );
      expect(provider.getPublicUrl('users/tenant-1/media/file.mp4')).toBe(
        'https://media.customdomain.com/users/tenant-1/media/file.mp4'
      );
    });

    it('invokes client PutObjectCommand upon putObject', async () => {
      const mockSend = vi.fn().mockResolvedValue({});
      const fakeS3Client = { send: mockSend } as any;
      const body = new Uint8Array([10, 20, 30, 40]);

      const provider = new B2StorageProvider(fakeConfig, publicBase, fakeS3Client);
      const res = await provider.putObject({
        key: 'users/tenant-1/media/file.mp4',
        body,
        contentType: 'video/mp4',
      });

      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(res).toEqual({
        key: 'users/tenant-1/media/file.mp4',
        publicUrl: 'https://media.customdomain.com/users/tenant-1/media/file.mp4',
        byteLength: 4,
      });
    });

    it('deletes via the signed-fetch transport, never the SDK (spec 281 §7.2)', async () => {
      const mockSend = vi.fn().mockResolvedValue({});
      const fakeS3Client = { send: mockSend } as any;
      const transportDelete = vi.fn().mockResolvedValue(undefined);
      const fakeTransport = { deleteObject: transportDelete } as any;

      const provider = new B2StorageProvider(fakeConfig, publicBase, fakeS3Client, fakeTransport);
      await provider.deleteObject('users/tenant-1/media/file.mp4');

      expect(transportDelete).toHaveBeenCalledTimes(1);
      expect(transportDelete).toHaveBeenCalledWith('users/tenant-1/media/file.mp4');
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('a transport delete failure fails loud', async () => {
      const fakeS3Client = { send: vi.fn() } as any;
      const fakeTransport = {
        deleteObject: vi.fn().mockRejectedValue(new Error('InternalError')),
      } as any;

      const provider = new B2StorageProvider(fakeConfig, publicBase, fakeS3Client, fakeTransport);
      await expect(provider.deleteObject('users/tenant-1/media/file.mp4')).rejects.toThrow(
        'InternalError'
      );
    });

    it('copies server-side with segments encoded and slashes literal', async () => {
      const mockSend = vi.fn().mockResolvedValue({});
      const fakeS3Client = { send: mockSend } as any;

      const provider = new B2StorageProvider(fakeConfig, publicBase, fakeS3Client);
      await provider.copyObject({
        sourceKey: 'users/tenant-1/media/1/My Photo (1).jpg',
        destinationKey: 'users/tenant-1/post-media/uuid/My_Photo__1_.jpg',
      });

      expect(mockSend).toHaveBeenCalledTimes(1);
      const command = mockSend.mock.calls[0][0] as {
        input: Record<string, unknown>;
      };
      expect(command.input).toEqual({
        Bucket: 'fbuploadpro-media-prod',
        CopySource: 'fbuploadpro-media-prod/users/tenant-1/media/1/My%20Photo%20(1).jpg',
        Key: 'users/tenant-1/post-media/uuid/My_Photo__1_.jpg',
      });
    });

    it('lists objects mapped, filtered, and defaulted', async () => {
      const modified = new Date('2026-01-01T00:00:00.000Z');
      const mockSend = vi
        .fn()
        .mockResolvedValueOnce({
          Contents: [
            { Key: 'users/tenant-1/post-staging/a/old.mp4', LastModified: modified },
            { Key: undefined },
            { Key: 'users/tenant-1/post-staging/b/no-date.mp4' },
          ],
        })
        .mockResolvedValueOnce({ Contents: [] });
      const fakeS3Client = { send: mockSend } as any;

      const provider = new B2StorageProvider(fakeConfig, publicBase, fakeS3Client);
      const listed = await provider.listObjects({
        prefix: 'users/tenant-1/post-staging/',
      });

      expect(listed).toEqual([
        { key: 'users/tenant-1/post-staging/a/old.mp4', lastModified: modified },
        { key: 'users/tenant-1/post-staging/b/no-date.mp4', lastModified: null },
      ]);
      const first = mockSend.mock.calls[0][0] as { input: Record<string, unknown> };
      expect(first.input).toEqual({
        Bucket: 'fbuploadpro-media-prod',
        Prefix: 'users/tenant-1/post-staging/',
        MaxKeys: 1000,
      });

      const empty = await provider.listObjects({
        prefix: 'users/tenant-1/post-staging/',
        maxKeys: 5,
      });
      expect(empty).toEqual([]);
      const second = mockSend.mock.calls[1][0] as { input: Record<string, unknown> };
      expect(second.input.MaxKeys).toBe(5);
    });
  });

  describe('getStorageService Factory', () => {
    const setB2Env = () => {
      process.env.B2_APPLICATION_KEY_ID = 'b2_key_id';
      process.env.B2_APPLICATION_KEY = 'b2_application_key';
      process.env.B2_BUCKET_NAME = 'fbuploadpro-media-prod';
      process.env.B2_REGION = 'eu-central-003';
      process.env.R2_PUBLIC_URL = 'https://media.vinsmokemedia.online';
    };

    // R2 credential vars are retired (spec 281): setting them must
    // change nothing — there is no R2 provider left to select.
    const setR2Env = () => {
      process.env.R2_ACCOUNT_ID = 'prod_acc';
      process.env.R2_ACCESS_KEY_ID = 'prod_key';
      process.env.R2_SECRET_ACCESS_KEY = 'prod_secret';
      process.env.R2_BUCKET_NAME = 'prod_bucket';
      process.env.R2_PUBLIC_URL = 'https://cdn.example.com';
    };

    const clearStorageEnv = () => {
      delete process.env.R2_ACCOUNT_ID;
      delete process.env.R2_ACCESS_KEY_ID;
      delete process.env.R2_SECRET_ACCESS_KEY;
      delete process.env.R2_BUCKET_NAME;
      delete process.env.R2_PUBLIC_URL;
      delete process.env.B2_APPLICATION_KEY_ID;
      delete process.env.B2_APPLICATION_KEY;
      delete process.env.B2_BUCKET_NAME;
      delete process.env.B2_REGION;
    };

    it('returns MockStorageProvider when no backend is configured in development/test', () => {
      clearStorageEnv();
      (process.env as any).NODE_ENV = 'test';

      const service = getStorageService();
      expect(service).toBeInstanceOf(MockStorageProvider);
    });

    it('throws in production when no backend is configured, naming the B2 vars', () => {
      clearStorageEnv();
      (process.env as any).NODE_ENV = 'production';

      expect(() => getStorageService()).toThrow(
        /No storage backend is configured in production.*Backblaze B2/
      );
    });

    it('throws in production when B2 is configured but the public base is missing', () => {
      clearStorageEnv();
      (process.env as any).NODE_ENV = 'production';
      setB2Env();
      delete process.env.R2_PUBLIC_URL;

      expect(() => getStorageService()).toThrow(/R2_PUBLIC_URL is missing/);
    });

    it('returns B2StorageProvider when B2 is configured (spec 259)', () => {
      clearStorageEnv();
      (process.env as any).NODE_ENV = 'production';
      setB2Env();

      const service = getStorageService();
      expect(service).toBeInstanceOf(B2StorageProvider);
    });

    it('returns B2StorageProvider in development when B2 is configured', () => {
      clearStorageEnv();
      (process.env as any).NODE_ENV = 'test';
      setB2Env();

      const service = getStorageService();
      expect(service).toBeInstanceOf(B2StorageProvider);
    });

    it('ignores R2 vars set alongside B2 (spec 281: no fallback)', () => {
      clearStorageEnv();
      (process.env as any).NODE_ENV = 'production';
      setR2Env();
      setB2Env();

      const service = getStorageService();
      expect(service).toBeInstanceOf(B2StorageProvider);
    });

    it('R2 vars alone select nothing — mock in test, throw in production', () => {
      clearStorageEnv();
      (process.env as any).NODE_ENV = 'test';
      setR2Env();

      expect(getStorageService()).toBeInstanceOf(MockStorageProvider);

      (process.env as any).NODE_ENV = 'production';
      expect(() => getStorageService()).toThrow(/Backblaze B2/);
    });
  });
});
