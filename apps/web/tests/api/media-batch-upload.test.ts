import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { signSessionToken, type DatabaseClient } from '@fbuploadpro/contracts';
import { handleCreateBatchUploadUrls } from '../../src/app/api/tenant/[subdomain]/media/upload-url/batch/route';
import { handleConfirmBatchUpload } from '../../src/app/api/tenant/[subdomain]/media/confirm/batch/route';
import { handleConfirmUpload } from '../../src/app/api/tenant/[subdomain]/media/confirm/route';
import type { MediaStorageVerifier } from '../../src/app/api/tenant/[subdomain]/media/upload-lib';
import { MockStorageProvider } from '../helpers/mock-storage';
import { _resetRateLimiter } from '../../src/lib/rate-limiter';

const TEST_SECRET = 'test-session-secret-for-batch-upload-333';
const userId = '11111111-1111-4111-a111-111111111111';
const otherUserId = '99999999-9999-4999-a999-999999999999';
const BAD_FOLDER_ID = '66666666-6666-4666-a666-666666666666';

function mediaId(n: number): string {
  return `22222222-2222-4222-a222-${String(n).padStart(12, '0')}`;
}

type Row = Record<string, unknown>;

/**
 * In-memory media_items fake over the SQL surface the routes use:
 * SELECT … WHERE id = ANY($1) and multi-row INSERT … ON CONFLICT
 * (id) DO NOTHING. A row pointing at BAD_FOLDER_ID throws, standing
 * in for a foreign-key failure on one item of a bulk insert.
 */
class FakeMediaDb {
  rows = new Map<string, Row>();
  insertCalls = 0;

  query = vi.fn(async (sql: string, params: unknown[] = []): Promise<Row[]> => {
    if (sql.includes('SELECT * FROM media_items')) {
      const ids = params[0] as string[];
      return ids
        .map((id) => this.rows.get(id))
        .filter((row): row is Row => row !== undefined);
    }
    if (sql.includes('INSERT INTO media_items')) {
      this.insertCalls += 1;
      const columns = 16;
      // Atomic like Postgres: validate every row before inserting any.
      for (let i = 0; i < params.length; i += columns) {
        if (params[i + 2] === BAD_FOLDER_ID) {
          throw new Error('insert or update on table "media_items" violates foreign key constraint');
        }
      }
      const inserted: Row[] = [];
      for (let i = 0; i < params.length; i += columns) {
        const p = params.slice(i, i + columns);
        const id = p[0] as string;
        if (this.rows.has(id)) continue; // ON CONFLICT DO NOTHING
        const row: Row = {
          id,
          user_id: p[1],
          folder_id: p[2],
          name: p[3],
          file_size: String(p[4]),
          mime_type: p[5],
          media_type: p[6],
          storage_key: p[7],
          url: p[8],
          thumbnail_key: p[9],
          thumbnail_url: p[10],
          duration_seconds: p[11] === null ? null : String(p[11]),
          aspect_ratio: p[12],
          caption_text: p[13],
          width: p[14],
          height: p[15],
          created_at: new Date('2026-12-17T12:00:00Z'),
          updated_at: new Date('2026-12-17T12:00:00Z'),
        };
        this.rows.set(id, row);
        inserted.push(row);
      }
      return inserted;
    }
    return [];
  });

  withTransaction = vi.fn(
    async (
      callback: (tx: {
        query: (sql: string, params?: unknown[]) => Promise<{ rows: Row[]; rowCount: number }>;
      }) => Promise<Row[]>
    ): Promise<Row[]> =>
      callback({
        query: async (sql: string, params?: unknown[]) => {
          const rows = await this.query(sql, params);
          return { rows, rowCount: rows.length };
        },
      })
  );

  asClient(): DatabaseClient {
    return this as unknown as DatabaseClient;
  }
}

describe('Batch media upload (spec 333)', () => {
  let cookie: string;
  let db: FakeMediaDb;

  beforeEach(async () => {
    _resetRateLimiter();
    process.env.SESSION_SECRET = TEST_SECRET;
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
    cookie = `fbup_session=${token}`;
    db = new FakeMediaDb();
  });

  function mintRequest(items: unknown[], authed = true): NextRequest {
    return new NextRequest('http://localhost:3000/api/tenant/acme/media/upload-url/batch', {
      method: 'POST',
      headers: authed ? { cookie } : {},
      body: JSON.stringify({ items }),
    });
  }

  function confirmRequest(items: unknown[], authed = true): NextRequest {
    return new NextRequest('http://localhost:3000/api/tenant/acme/media/confirm/batch', {
      method: 'POST',
      headers: authed ? { cookie } : {},
      body: JSON.stringify({ items }),
    });
  }

  function confirmItem(n: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const id = mediaId(n);
    return {
      mediaId: id,
      name: `photo-${n}.jpg`,
      fileSize: 1000,
      mimeType: 'image/jpeg',
      mediaType: 'image',
      storageKey: `users/${userId}/media/${id}/photo-${n}.jpg`,
      url: `https://media.fbuploadpro.com/users/${userId}/media/${id}/photo-${n}.jpg`,
      ...overrides,
    };
  }

  /** Verifier: every key exists at 1000 bytes unless listed missing/throwing. */
  function makeVerifier(missing: Set<string> = new Set()): MediaStorageVerifier {
    return {
      verifyObject: vi.fn(async (key: string) => {
        if (key.includes('explode')) throw new Error('storage unavailable');
        if (missing.has(key)) return null;
        return { contentLength: 1000, contentType: 'image/jpeg' };
      }),
      getPublicUrl: (key: string) => `https://media.fbuploadpro.com/${key}`,
    };
  }

  const ampleQuota = () =>
    vi.fn(async () => ({ quotaBytes: 10_000_000, usedBytes: 0 }));

  describe('batch mint', () => {
    it('rejects unauthenticated requests with 401', async () => {
      const res = await handleCreateBatchUploadUrls(
        mintRequest([{ fileName: 'a.jpg', fileSize: 10, mimeType: 'image/jpeg' }], false),
        'acme',
        new MockStorageProvider()
      );
      expect(res.status).toBe(401);
    });

    it('mints a URL pair per item, in order, with one quota check', async () => {
      const quota = ampleQuota();
      const res = await handleCreateBatchUploadUrls(
        mintRequest([
          { clientKey: 'first', fileName: 'a.jpg', fileSize: 100, mimeType: 'image/jpeg' },
          { clientKey: 'second', fileName: 'b.mp4', fileSize: 200, mimeType: 'video/mp4' },
          { fileName: 'c.png', fileSize: 300, mimeType: 'image/png' },
        ]),
        'acme',
        new MockStorageProvider(),
        quota
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results).toHaveLength(3);
      expect(body.results.map((r: { clientKey: string | null }) => r.clientKey)).toEqual([
        'first',
        'second',
        null,
      ]);
      expect(body.results.every((r: { ok: boolean }) => r.ok)).toBe(true);
      const ids = new Set(body.results.map((r: { mediaId: string }) => r.mediaId));
      expect(ids.size).toBe(3);
      expect(body.results[0].mediaKey).toContain(`users/${userId}/media/`);
      expect(quota).toHaveBeenCalledTimes(1);
    });

    it('applies the quota gate to the summed declared bytes, once', async () => {
      // Each file fits alone; the batch sum does not.
      const quota = vi.fn(async () => ({ quotaBytes: 250, usedBytes: 0 }));
      const res = await handleCreateBatchUploadUrls(
        mintRequest([
          { fileName: 'a.jpg', fileSize: 100, mimeType: 'image/jpeg' },
          { fileName: 'b.jpg', fileSize: 100, mimeType: 'image/jpeg' },
          { fileName: 'c.jpg', fileSize: 100, mimeType: 'image/jpeg' },
        ]),
        'acme',
        new MockStorageProvider(),
        quota
      );
      expect(res.status).toBe(413);
      expect(quota).toHaveBeenCalledTimes(1);
    });

    it('rejects empty and oversized batches at the contract boundary', async () => {
      const empty = await handleCreateBatchUploadUrls(
        mintRequest([]),
        'acme',
        new MockStorageProvider(),
        ampleQuota()
      );
      expect(empty.status).toBe(400);

      const oversized = await handleCreateBatchUploadUrls(
        mintRequest(
          Array.from({ length: 51 }, (_, i) => ({
            fileName: `f${i}.jpg`,
            fileSize: 10,
            mimeType: 'image/jpeg',
          }))
        ),
        'acme',
        new MockStorageProvider(),
        ampleQuota()
      );
      expect(oversized.status).toBe(400);
    });

    it('reports a per-item mint failure without hiding the rest (207)', async () => {
      class FlakyStorage extends MockStorageProvider {
        override getPresignedUploadUrl(params: { key: string; contentType: string; expiresInSeconds?: number }) {
          if (params.key.includes('boom')) return Promise.reject(new Error('signing failed'));
          return super.getPresignedUploadUrl(params);
        }
      }
      const res = await handleCreateBatchUploadUrls(
        mintRequest([
          { clientKey: 'good', fileName: 'good.jpg', fileSize: 100, mimeType: 'image/jpeg' },
          { clientKey: 'bad', fileName: 'boom.jpg', fileSize: 100, mimeType: 'image/jpeg' },
        ]),
        'acme',
        new FlakyStorage(),
        ampleQuota()
      );
      expect(res.status).toBe(207);
      const body = await res.json();
      expect(body.results[0].ok).toBe(true);
      expect(body.results[1]).toMatchObject({ ok: false, clientKey: 'bad' });
    });
  });

  describe('batch confirm', () => {
    it('confirms a whole batch in one bulk insert', async () => {
      const quota = ampleQuota();
      const res = await handleConfirmBatchUpload(
        confirmRequest([confirmItem(1), confirmItem(2), confirmItem(3)]),
        'acme',
        db.asClient(),
        makeVerifier(),
        quota
      );
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.results).toHaveLength(3);
      expect(
        body.results.every(
          (r: { ok: boolean; alreadyExisted: boolean }) => r.ok && !r.alreadyExisted
        )
      ).toBe(true);
      expect(body.results[0].item.fileSize).toBe(1000);
      expect(db.rows.size).toBe(3);
      expect(db.insertCalls).toBe(1);
      expect(quota).toHaveBeenCalledTimes(1);
    });

    it('partial failure: bad items are reported per item, the rest land (207)', async () => {
      const missingKey = `users/${userId}/media/${mediaId(2)}/photo-2.jpg`;
      const res = await handleConfirmBatchUpload(
        confirmRequest([
          confirmItem(1),
          confirmItem(2), // object missing in storage
          confirmItem(3, {
            storageKey: `users/${otherUserId}/media/${mediaId(3)}/photo-3.jpg`,
          }), // someone else's key — never probed
          confirmItem(4, {
            name: 'explode.jpg',
            storageKey: `users/${userId}/media/${mediaId(4)}/explode.jpg`,
          }), // verifier throws
          confirmItem(5),
        ]),
        'acme',
        db.asClient(),
        makeVerifier(new Set([missingKey])),
        ampleQuota()
      );
      expect(res.status).toBe(207);
      const body = await res.json();
      expect(body.results.map((r: { ok: boolean }) => r.ok)).toEqual([
        true,
        false,
        false,
        false,
        true,
      ]);
      expect(body.results[1].error).toBe('INVALID_REQUEST');
      expect(body.results[3].error).toBe('INTERNAL_ERROR');
      expect(db.rows.size).toBe(2);
      expect(db.rows.has(mediaId(1))).toBe(true);
      expect(db.rows.has(mediaId(5))).toBe(true);
    });

    it('idempotent re-confirm: same batch twice, same results, no duplicates', async () => {
      const items = [confirmItem(1), confirmItem(2)];
      const first = await handleConfirmBatchUpload(
        confirmRequest(items),
        'acme',
        db.asClient(),
        makeVerifier(),
        ampleQuota()
      );
      expect(first.status).toBe(201);

      // Second run with quota exactly full: existing rows must not be
      // charged again, and nothing may 500.
      const fullQuota = vi.fn(async () => ({ quotaBytes: 2000, usedBytes: 2000 }));
      const second = await handleConfirmBatchUpload(
        confirmRequest(items),
        'acme',
        db.asClient(),
        makeVerifier(),
        fullQuota
      );
      expect(second.status).toBe(201);
      const body = await second.json();
      expect(
        body.results.every(
          (r: { ok: boolean; alreadyExisted: boolean }) => r.ok && r.alreadyExisted
        )
      ).toBe(true);
      expect(body.results.map((r: { item: { id: string } }) => r.item.id)).toEqual([
        mediaId(1),
        mediaId(2),
      ]);
      expect(db.rows.size).toBe(2);
    });

    it('quota gate: over-limit batch refused whole, nothing inserted', async () => {
      // 3 × 1000 verified bytes against 2500 available.
      const quota = vi.fn(async () => ({ quotaBytes: 2500, usedBytes: 0 }));
      const res = await handleConfirmBatchUpload(
        confirmRequest([confirmItem(1), confirmItem(2), confirmItem(3)]),
        'acme',
        db.asClient(),
        makeVerifier(),
        quota
      );
      expect(res.status).toBe(413);
      expect(db.rows.size).toBe(0);
      expect(quota).toHaveBeenCalledTimes(1);
    });

    it('quota gate: no active period refuses with 403', async () => {
      const quota = vi.fn(async () => ({ quotaBytes: 0, usedBytes: 0 }));
      const res = await handleConfirmBatchUpload(
        confirmRequest([confirmItem(1)]),
        'acme',
        db.asClient(),
        makeVerifier(),
        quota
      );
      expect(res.status).toBe(403);
      expect(db.rows.size).toBe(0);
    });

    it('rejects duplicate mediaIds and oversized batches at the contract boundary', async () => {
      const duplicate = await handleConfirmBatchUpload(
        confirmRequest([confirmItem(1), confirmItem(1)]),
        'acme',
        db.asClient(),
        makeVerifier(),
        ampleQuota()
      );
      expect(duplicate.status).toBe(400);

      const oversized = await handleConfirmBatchUpload(
        confirmRequest(Array.from({ length: 51 }, (_, i) => confirmItem(i + 1))),
        'acme',
        db.asClient(),
        makeVerifier(),
        ampleQuota()
      );
      expect(oversized.status).toBe(400);
      expect(db.rows.size).toBe(0);
    });

    it('never reveals a row owned by someone else', async () => {
      db.rows.set(mediaId(1), {
        id: mediaId(1),
        user_id: otherUserId,
        folder_id: null,
        name: 'theirs.jpg',
        file_size: '1000',
        mime_type: 'image/jpeg',
        media_type: 'image',
        storage_key: `users/${otherUserId}/media/${mediaId(1)}/theirs.jpg`,
        url: 'https://media.fbuploadpro.com/theirs.jpg',
        thumbnail_key: null,
        thumbnail_url: null,
        duration_seconds: null,
        aspect_ratio: 'unknown',
        caption_text: null,
        width: null,
        height: null,
        created_at: new Date('2026-12-17T12:00:00Z'),
        updated_at: new Date('2026-12-17T12:00:00Z'),
      });
      const res = await handleConfirmBatchUpload(
        confirmRequest([confirmItem(1), confirmItem(2)]),
        'acme',
        db.asClient(),
        makeVerifier(),
        ampleQuota()
      );
      expect(res.status).toBe(207);
      const body = await res.json();
      expect(body.results[0].ok).toBe(false);
      expect(body.results[0].item).toBeUndefined();
      expect(body.results[1].ok).toBe(true);
    });

    it('bulk insert failure falls back per item: good rows land, bad one reported', async () => {
      const res = await handleConfirmBatchUpload(
        confirmRequest([
          confirmItem(1),
          confirmItem(2, { folderId: BAD_FOLDER_ID }),
          confirmItem(3),
        ]),
        'acme',
        db.asClient(),
        makeVerifier(),
        ampleQuota()
      );
      expect(res.status).toBe(207);
      const body = await res.json();
      expect(body.results.map((r: { ok: boolean }) => r.ok)).toEqual([true, false, true]);
      expect(db.rows.size).toBe(2);
    });
  });

  describe('single confirm idempotency (shared insert helper)', () => {
    it('re-confirming the same mediaId returns the existing row, not a 500', async () => {
      const makeSingle = () =>
        new NextRequest('http://localhost:3000/api/tenant/acme/media/confirm', {
          method: 'POST',
          headers: { cookie },
          body: JSON.stringify(confirmItem(1)),
        });
      const first = await handleConfirmUpload(
        makeSingle(),
        'acme',
        db.asClient(),
        makeVerifier(),
        ampleQuota()
      );
      expect(first.status).toBe(201);

      const second = await handleConfirmUpload(
        makeSingle(),
        'acme',
        db.asClient(),
        makeVerifier(),
        ampleQuota()
      );
      expect(second.status).toBe(201);
      const body = await second.json();
      expect(body.id).toBe(mediaId(1));
      expect(db.rows.size).toBe(1);
    });
  });
});
