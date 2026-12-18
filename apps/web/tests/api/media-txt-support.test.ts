import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { signSessionToken, type DatabaseClient } from '@fbuploadpro/contracts';
import { handleCreateUploadUrl } from '../../src/app/api/tenant/[subdomain]/media/upload-url/route';
import { handleCreateBatchUploadUrls } from '../../src/app/api/tenant/[subdomain]/media/upload-url/batch/route';
import { handleConfirmUpload } from '../../src/app/api/tenant/[subdomain]/media/confirm/route';
import { handleConfirmBatchUpload } from '../../src/app/api/tenant/[subdomain]/media/confirm/batch/route';
import { handleListMedia } from '../../src/app/api/tenant/[subdomain]/media/route';
import {
  handleGetMediaTextContent,
  type TextObjectReader,
} from '../../src/app/api/tenant/[subdomain]/media/[mediaId]/content/route';
import type { MediaStorageVerifier } from '../../src/app/api/tenant/[subdomain]/media/upload-lib';
import { toUnifiedQueueItemView } from '../../src/lib/publishing/destination-queue';
import { buildMediaListScope } from '../../src/components/media/media-data';
import { isPostableMediaItem } from '../../src/components/pages/dedicated/create-posts/create-posts-types';
import { MockStorageProvider } from '../helpers/mock-storage';
import { _resetRateLimiter } from '../../src/lib/rate-limiter';

const TEST_SECRET = 'test-secret-for-txt-support-337-padding';
const userId = '11111111-1111-4111-a111-111111111111';
const mediaId = '22222222-2222-4222-a222-222222222222';

type Row = Record<string, unknown>;

/** In-memory media_items fake over the SQL surface the routes use. */
class FakeMediaDb {
  rows = new Map<string, Row>();
  capturedSql: string[] = [];
  capturedParams: unknown[][] = [];

  query = vi.fn(async (sql: string, params: unknown[] = []): Promise<Row[]> => {
    this.capturedSql.push(sql);
    this.capturedParams.push(params);
    if (sql.includes('SELECT COUNT(*)')) {
      return [{ total: this.rows.size }];
    }
    if (sql.includes('SELECT * FROM media_items') && sql.includes('ANY')) {
      const ids = params[0] as string[];
      return ids
        .map((id) => this.rows.get(id))
        .filter((row): row is Row => row !== undefined);
    }
    if (sql.includes('SELECT id, media_type, storage_key, file_size')) {
      const [id, owner] = params as [string, string];
      const row = this.rows.get(id);
      return row && row.user_id === owner ? [row] : [];
    }
    if (sql.includes('FROM media_items')) {
      return [...this.rows.values()];
    }
    if (sql.includes('INSERT INTO media_items')) {
      const columns = 16;
      const inserted: Row[] = [];
      for (let i = 0; i < params.length; i += columns) {
        const p = params.slice(i, i + columns);
        const id = p[0] as string;
        if (this.rows.has(id)) continue;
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
          duration_seconds: p[11],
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
}

function textRow(overrides: Row = {}): Row {
  return {
    id: mediaId,
    user_id: userId,
    folder_id: null,
    name: 'captions.txt',
    file_size: '2048',
    mime_type: 'text/plain',
    media_type: 'text',
    storage_key: `users/${userId}/media/${mediaId}/captions.txt`,
    url: `https://media.fbuploadpro.com/users/${userId}/media/${mediaId}/captions.txt`,
    thumbnail_key: null,
    thumbnail_url: null,
    duration_seconds: null,
    aspect_ratio: 'unknown',
    caption_text: 'captions',
    width: null,
    height: null,
    created_at: new Date('2026-12-17T12:00:00Z'),
    updated_at: new Date('2026-12-17T12:00:00Z'),
    ...overrides,
  };
}

describe('Spec 337 .txt file support', () => {
  let cookie: string;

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
  });

  const ampleQuota = () =>
    vi.fn(async () => ({ quotaBytes: 10_000_000, usedBytes: 0 }));

  function post(path: string, body: unknown): NextRequest {
    return new NextRequest(`http://localhost:3000/api/tenant/acme${path}`, {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify(body),
    });
  }

  function verifier(contentType = 'text/plain'): MediaStorageVerifier {
    return {
      verifyObject: vi.fn(async () => ({ contentLength: 2048, contentType })),
      getPublicUrl: (key: string) => `https://media.fbuploadpro.com/${key}`,
    };
  }

  function confirmBody(overrides: Record<string, unknown> = {}) {
    return {
      mediaId,
      name: 'captions.txt',
      fileSize: 2048,
      mimeType: 'text/plain',
      mediaType: 'text',
      storageKey: `users/${userId}/media/${mediaId}/captions.txt`,
      url: `https://media.fbuploadpro.com/users/${userId}/media/${mediaId}/captions.txt`,
      ...overrides,
    };
  }

  it('mints a library upload URL for a .txt file', async () => {
    const res = await handleCreateUploadUrl(
      post('/media/upload-url', {
        fileName: 'captions.txt',
        fileSize: 2048,
        mimeType: 'text/plain',
      }),
      'acme',
      new MockStorageProvider(),
      ampleQuota()
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.mediaKey).toContain('/captions.txt');
  });

  it('refuses .txt for post-staging (purpose leak guard)', async () => {
    const res = await handleCreateUploadUrl(
      post('/media/upload-url', {
        fileName: 'captions.txt',
        fileSize: 2048,
        mimeType: 'text/plain',
        purpose: 'post-staging',
      }),
      'acme',
      new MockStorageProvider(),
      ampleQuota()
    );
    expect(res.status).toBe(400);
  });

  it('mints .txt in batch for the library and refuses it for post-staging', async () => {
    const ok = await handleCreateBatchUploadUrls(
      post('/media/upload-url/batch', {
        items: [{ fileName: 'a.txt', fileSize: 10, mimeType: 'text/plain' }],
      }),
      'acme',
      new MockStorageProvider(),
      ampleQuota()
    );
    expect(ok.status).toBe(200);

    const refused = await handleCreateBatchUploadUrls(
      post('/media/upload-url/batch', {
        items: [
          {
            fileName: 'a.txt',
            fileSize: 10,
            mimeType: 'text/plain',
            purpose: 'post-staging',
          },
        ],
      }),
      'acme',
      new MockStorageProvider(),
      ampleQuota()
    );
    expect(refused.status).toBe(400);
  });

  it('confirms a .txt upload as mediaType text', async () => {
    const db = new FakeMediaDb();
    const res = await handleConfirmUpload(
      post('/media/confirm', confirmBody()),
      'acme',
      db as unknown as DatabaseClient,
      verifier(),
      ampleQuota()
    );
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.mediaType).toBe('text');
    expect(json.mimeType).toBe('text/plain');
  });

  it('refuses a mismatched text pairing at confirm', async () => {
    const db = new FakeMediaDb();
    const res = await handleConfirmUpload(
      post('/media/confirm', confirmBody({ mediaType: 'image' })),
      'acme',
      db as unknown as DatabaseClient,
      verifier(),
      ampleQuota()
    );
    expect(res.status).toBe(400);
    expect(db.rows.size).toBe(0);
  });

  it('confirms .txt in batch', async () => {
    const db = new FakeMediaDb();
    const res = await handleConfirmBatchUpload(
      post('/media/confirm/batch', { items: [confirmBody()] }),
      'acme',
      db as unknown as DatabaseClient,
      verifier(),
      ampleQuota()
    );
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.results[0].ok).toBe(true);
    expect(json.results[0].item.mediaType).toBe('text');
  });

  it('lists a page containing a text row without failing validation', async () => {
    const db = new FakeMediaDb();
    db.rows.set(mediaId, textRow());
    const req = new NextRequest('http://localhost:3000/api/tenant/acme/media', {
      headers: { cookie },
    });
    const res = await handleListMedia(
      req,
      'acme',
      db as unknown as DatabaseClient
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.items).toHaveLength(1);
    expect(json.items[0].mediaType).toBe('text');
  });

  it('excludeMediaType=text reaches the query (picker scope)', async () => {
    const db = new FakeMediaDb();
    db.rows.set(mediaId, textRow());
    const req = new NextRequest(
      'http://localhost:3000/api/tenant/acme/media?excludeMediaType=text',
      { headers: { cookie } }
    );
    const res = await handleListMedia(
      req,
      'acme',
      db as unknown as DatabaseClient
    );
    expect(res.status).toBe(200);
    const listSql = db.capturedSql.find((sql) => sql.includes('SELECT *'));
    expect(listSql).toContain('media_type <>');
    expect(db.capturedParams.flat()).toContain('text');
  });

  it('picker scope builder excludes text; postable guard rejects text', () => {
    const scope = buildMediaListScope({
      currentFolderId: null,
      searchQuery: '',
      mediaTypeFilter: 'all',
      sortOption: 'created_at:desc',
      excludeText: true,
    });
    expect(scope.excludeMediaType).toBe('text');
    expect(isPostableMediaItem({ mediaType: 'text' })).toBe(false);
    expect(isPostableMediaItem({ mediaType: 'image' })).toBe(true);
  });

  describe('text content endpoint', () => {
    function reader(body: string, totalBytes: number): TextObjectReader {
      return {
        readHead: vi.fn(async () => ({
          body: new TextEncoder().encode(body),
          totalBytes,
        })),
      };
    }

    function get(): NextRequest {
      return new NextRequest(
        `http://localhost:3000/api/tenant/acme/media/${mediaId}/content`,
        { headers: { cookie } }
      );
    }

    it('returns decoded content with truncation reported', async () => {
      const db = new FakeMediaDb();
      db.rows.set(mediaId, textRow({ file_size: '999999' }));
      const res = await handleGetMediaTextContent(
        get(),
        'acme',
        mediaId,
        db as unknown as DatabaseClient,
        reader('hello captions', 999999)
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.content).toBe('hello captions');
      expect(json.truncated).toBe(true);
      expect(json.fileSize).toBe(999999);
    });

    it('refuses non-text items and hides other users\u2019 items', async () => {
      const db = new FakeMediaDb();
      db.rows.set(
        mediaId,
        textRow({ media_type: 'image', mime_type: 'image/jpeg' })
      );
      const notText = await handleGetMediaTextContent(
        get(),
        'acme',
        mediaId,
        db as unknown as DatabaseClient,
        reader('x', 1)
      );
      expect(notText.status).toBe(400);

      db.rows.set(
        mediaId,
        textRow({ user_id: '99999999-9999-4999-a999-999999999999' })
      );
      const foreign = await handleGetMediaTextContent(
        get(),
        'acme',
        mediaId,
        db as unknown as DatabaseClient,
        reader('x', 1)
      );
      expect(foreign.status).toBe(404);
    });
  });

  it('queue view fails loud on a text media row instead of coercing to image', () => {
    const row = {
      id: '33333333-3333-4333-a333-333333333333',
      workspace_id: '44444444-4444-4444-a444-444444444444',
      destination_id: '55555555-5555-4555-a555-555555555555',
      platform: 'facebook',
      kind: 'image',
      platform_format: 'image',
      platform_options: {},
      caption: '',
      title: null,
      first_comment: null,
      link_url: null,
      media_item_id: mediaId,
      media_url: null,
      scheduled_time: null,
      slot_id: null,
      status: 'queued',
      retry_count: 0,
      max_retries: 3,
      error_message: null,
      created_at: '2026-12-17T12:00:00Z',
      updated_at: '2026-12-17T12:00:00Z',
    } as never;
    const mediaById = new Map([
      [
        mediaId,
        {
          id: mediaId,
          name: 'captions.txt',
          media_type: 'text',
          url: 'https://media.fbuploadpro.com/captions.txt',
          thumbnail_url: null,
          duration_seconds: null,
        },
      ],
    ]);
    expect(() => toUnifiedQueueItemView(row, mediaById)).toThrow(
      /cannot be posted/
    );
  });
});
