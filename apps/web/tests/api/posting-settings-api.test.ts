import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { signSessionToken } from '@fbuploadpro/contracts';
import { GET as getPosting, PUT as savePosting } from '@/app/api/tenant/[subdomain]/settings/posting/route';
import * as authModule from '@/lib/auth/clients';
import * as sessionModule from '@/lib/auth/session';

const TEST_SECRET = 'test-secret-that-is-at-least-32-chars-long!!';
const TEST_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

type SettingsRow = {
  workspace_id: string;
  caption_start_enabled: boolean;
  caption_start_texts: string[];
  first_comment_enabled: boolean;
  first_comment_texts: string[];
  first_comment_images: Array<{
    media_item_id: string;
    url: string;
    thumbnail_url: string | null;
  }>;
  created_at: string;
  updated_at: string;
};

const WORKSPACE_A = '22222222-2222-4222-a222-222222222222';
const WORKSPACE_B = '33333333-3333-4333-a333-333333333333';
const OWNER_ID = '11111111-1111-4111-a111-111111111111';
const IMAGE_ID = '44444444-4444-4444-a444-444444444444';
const VIDEO_ID = '55555555-5555-4555-a555-555555555555';
const FOREIGN_IMAGE_ID = '66666666-6666-4666-a666-666666666666';

/**
 * In-memory tables behind the supabase stub: two workspaces owned by
 * the same user (acme, other-brand), the per-workspace settings
 * store, and Media Library rows for pool validation.
 */
function makeSupabase(
  store: Map<string, SettingsRow>,
  opts: {
    fetchError?: { message?: string } | null;
    upsertError?: { message?: string } | null;
    upsertThrows?: Error | null;
    /** Extra generated library images in workspace A (spec 359). */
    extraImages?: number;
  } = {},
) {
  const workspaces = [
    { id: WORKSPACE_A, name: 'Acme Media', subdomain: 'acme', owner_id: OWNER_ID },
    {
      id: WORKSPACE_B,
      name: 'Other Brand',
      subdomain: 'other-brand',
      owner_id: OWNER_ID,
    },
  ];
  const mediaItems = [
    {
      id: IMAGE_ID,
      workspace_id: WORKSPACE_A,
      media_type: 'image',
      url: 'https://media.example.com/real.jpg',
      thumbnail_url: 'https://media.example.com/real-thumb.jpg',
    },
    {
      id: VIDEO_ID,
      workspace_id: WORKSPACE_A,
      media_type: 'video',
      url: 'https://media.example.com/clip.mp4',
      thumbnail_url: null,
    },
    ...Array.from({ length: opts.extraImages ?? 0 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      workspace_id: WORKSPACE_A,
      media_type: 'image',
      url: `https://media.example.com/pool-${i}.jpg`,
      thumbnail_url: null,
    })),
    {
      id: FOREIGN_IMAGE_ID,
      workspace_id: WORKSPACE_B,
      media_type: 'image',
      url: 'https://media.example.com/foreign.jpg',
      thumbnail_url: null,
    },
  ];

  function chain(table: string) {
    const filters: Array<[string, unknown]> = [];
    let inFilter: [string, unknown[]] | null = null;
    const builder: Record<string, unknown> = {};
    builder.select = () => builder;
    builder.eq = (column: string, value: unknown) => {
      filters.push([column, value]);
      return builder;
    };
    builder.in = (column: string, values: unknown[]) => {
      inFilter = [column, values];
      return builder;
    };
    const matches = (row: Record<string, unknown>) =>
      filters.every(([column, value]) => row[column] === value) &&
      (inFilter === null || inFilter[1].includes(row[inFilter[0]]));
    builder.maybeSingle = vi.fn(async () => {
      if (table === 'workspaces') {
        return {
          data: workspaces.find((row) => matches(row)) ?? null,
          error: null,
        };
      }
      if (table === 'workspace_posting_settings') {
        if (opts.fetchError) return { data: null, error: opts.fetchError };
        const workspaceId = filters.find(
          ([column]) => column === 'workspace_id'
        )?.[1] as string;
        return { data: store.get(workspaceId) ?? null, error: null };
      }
      return { data: null, error: null };
    });
    builder.then = (
      resolve: (value: { data: unknown; error: null }) => void
    ) => {
      if (table === 'media_items') {
        resolve({
          data: mediaItems.filter((row) => matches(row)),
          error: null,
        });
        return;
      }
      resolve({ data: null, error: null });
    };
    builder.upsert = vi.fn(async (values: SettingsRow) => {
      if (opts.upsertThrows) throw opts.upsertThrows;
      if (opts.upsertError) return { error: opts.upsertError };
      // DB defaults fill the timestamps the upsert omits.
      const row: SettingsRow = {
        ...values,
        created_at:
          values.created_at ?? '2026-12-20T00:00:00.000Z',
      };
      store.set(values.workspace_id, row);
      return { error: null };
    });
    return builder;
  }

  return { from: vi.fn((table: string) => chain(table)) };
}

describe('Posting Settings API Routes (spec 357)', () => {
  const userId = '11111111-1111-4111-a111-111111111111';
  const otherUserId = '99999999-9999-4999-a999-999999999999';
  const subdomain = 'acme';
  const otherSubdomain = 'other-brand';
  let store: Map<string, SettingsRow>;
  let validSessionCookie: string;
  let otherTenantSessionCookie: string;
  let otherUserSessionCookie: string;

  async function mintSession(
    sessionUserId: string,
    sessionSubdomain: string,
  ): Promise<string> {
    const token = await signSessionToken(
      {
        userId: sessionUserId,
        email: 'alexfounder@gmail.com',
        name: 'Alex Founder',
        subdomain: sessionSubdomain,
        role: 'user',
        status: 'active',
      },
      TEST_SECRET,
    );
    return `fbup_session=${token}`;
  }

  function request(
    method: string,
    tenant: string,
    cookie: string | undefined,
    body?: unknown,
    raw?: { rawBody?: string; extraHeaders?: Record<string, string> },
  ): NextRequest {
    return new NextRequest(
      `http://localhost:3000/api/tenant/${tenant}/settings/posting`,
      {
        method,
        headers: {
          ...(cookie ? { cookie } : {}),
          ...(body !== undefined || raw?.rawBody !== undefined
            ? { 'content-type': 'application/json' }
            : {}),
          ...(raw?.extraHeaders ?? {}),
        },
        ...(raw?.rawBody !== undefined
          ? { body: raw.rawBody }
          : body !== undefined
            ? { body: JSON.stringify(body) }
            : {}),
      },
    );
  }

  beforeEach(async () => {
    vi.restoreAllMocks();
    // These route tests are about posting-settings behaviour, not
    // session validation (which has its own dedicated tests).
    vi.spyOn(sessionModule, 'validateSessionActive').mockResolvedValue(true);
    process.env.SESSION_SECRET = TEST_SECRET;
    process.env.TOKEN_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
    // Route behaviour only; the limiter has dedicated tests and its
    // in-process bucket would otherwise trip across this file's cases.
    vi.stubEnv('RATE_LIMITER_PAUSED', 'true');

    store = new Map();
    vi.spyOn(authModule, 'getSupabaseAdminClient').mockReturnValue(
      makeSupabase(store) as never,
    );

    validSessionCookie = await mintSession(userId, subdomain);
    otherTenantSessionCookie = await mintSession(userId, otherSubdomain);
    otherUserSessionCookie = await mintSession(otherUserId, subdomain);
  });

  describe('GET /api/tenant/[subdomain]/settings/posting', () => {
    it('returns 401 when request lacks authentication session', async () => {
      const res = await getPosting(request('GET', subdomain, undefined), {
        params: Promise.resolve({ subdomain }),
      });
      expect(res.status).toBe(401);
    });

    it('returns 403 when session subdomain does not match request tenant', async () => {
      const res = await getPosting(
        request('GET', subdomain, otherTenantSessionCookie),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(res.status).toBe(403);
    });

    it('returns all-off for a workspace with no row (blank start)', async () => {
      const res = await getPosting(request('GET', subdomain, validSessionCookie), {
        params: Promise.resolve({ subdomain }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        captionStartEnabled: false,
        captionStartTexts: [],
        firstCommentEnabled: false,
        firstCommentTexts: [],
        firstCommentImages: [],
        workspaceName: 'Acme Media',
      });
    });

    it('never returns another workspace’s settings', async () => {
      store.set(WORKSPACE_B, {
        workspace_id: WORKSPACE_B,
        caption_start_enabled: true,
        caption_start_texts: ['Follow for more'],
        first_comment_enabled: true,
        first_comment_texts: ['Nice one!'],
        first_comment_images: [],
        created_at: '2026-12-08T00:00:00.000Z',
        updated_at: '2026-12-08T00:00:00.000Z',
      });
      const res = await getPosting(request('GET', subdomain, validSessionCookie), {
        params: Promise.resolve({ subdomain }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        captionStartEnabled: false,
        captionStartTexts: [],
        firstCommentEnabled: false,
        firstCommentTexts: [],
        firstCommentImages: [],
        workspaceName: 'Acme Media',
      });
    });

    it('returns 401 when the session is no longer active (suspended)', async () => {
      vi.spyOn(sessionModule, 'validateSessionActive').mockResolvedValue(false);
      const res = await getPosting(request('GET', subdomain, validSessionCookie), {
        params: Promise.resolve({ subdomain }),
      });
      expect(res.status).toBe(401);
    });

    it('returns 503 when the database client is unavailable', async () => {
      vi.spyOn(authModule, 'getSupabaseAdminClient').mockReturnValue(null as never);
      const res = await getPosting(request('GET', subdomain, validSessionCookie), {
        params: Promise.resolve({ subdomain }),
      });
      expect(res.status).toBe(503);
    });

    it('returns 500 when the settings read fails', async () => {
      vi.spyOn(authModule, 'getSupabaseAdminClient').mockReturnValue(
        makeSupabase(store, { fetchError: {} }) as never,
      );
      const res = await getPosting(request('GET', subdomain, validSessionCookie), {
        params: Promise.resolve({ subdomain }),
      });
      expect(res.status).toBe(500);
    });

    it('returns 500 when the stored row is corrupt (fails validation)', async () => {
      store.set(WORKSPACE_A, {
        workspace_id: WORKSPACE_A,
        caption_start_enabled: true,
        // Corrupt: a number where the schema requires a text pool.
        caption_start_texts: 123 as unknown as string[],
        first_comment_enabled: false,
        first_comment_texts: [],
        first_comment_images: [],
        created_at: '2026-12-08T00:00:00.000Z',
        updated_at: '2026-12-08T00:00:00.000Z',
      });
      const res = await getPosting(request('GET', subdomain, validSessionCookie), {
        params: Promise.resolve({ subdomain }),
      });
      expect(res.status).toBe(500);
    });
  });

  describe('PUT /api/tenant/[subdomain]/settings/posting', () => {
    const values = {
      captionStartEnabled: true,
      captionStartTexts: ['Follow for more'],
      firstCommentEnabled: true,
      firstCommentTexts: ['Nice one!'],
      firstCommentImages: [],
    };
    const savedValues = { ...values, workspaceName: 'Acme Media' };

    it('returns 401 when request lacks authentication session', async () => {
      const res = await savePosting(request('PUT', subdomain, undefined, values), {
        params: Promise.resolve({ subdomain }),
      });
      expect(res.status).toBe(401);
    });

    it('returns 403 when session subdomain does not match request tenant', async () => {
      const res = await savePosting(
        request('PUT', subdomain, otherTenantSessionCookie, values),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(res.status).toBe(403);
    });

    it('returns 401 when the session is no longer active (suspended)', async () => {
      vi.spyOn(sessionModule, 'validateSessionActive').mockResolvedValue(false);
      const res = await savePosting(request('PUT', subdomain, validSessionCookie, values), {
        params: Promise.resolve({ subdomain }),
      });
      expect(res.status).toBe(401);
    });

    it('returns 400 when the request body is not valid JSON', async () => {
      const res = await savePosting(
        request('PUT', subdomain, validSessionCookie, undefined, {
          rawBody: '{not json',
        }),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(res.status).toBe(400);
    });

    it('returns 413 when the declared body is over the size cap', async () => {
      const res = await savePosting(
        request('PUT', subdomain, validSessionCookie, undefined, {
          rawBody: '{}',
          extraHeaders: { 'content-length': '99999999' },
        }),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(res.status).toBe(413);
    });

    it('returns 503 when the database client is unavailable', async () => {
      vi.spyOn(authModule, 'getSupabaseAdminClient').mockReturnValue(null as never);
      const res = await savePosting(request('PUT', subdomain, validSessionCookie, values), {
        params: Promise.resolve({ subdomain }),
      });
      expect(res.status).toBe(503);
    });

    it('returns 500 when the settings save fails', async () => {
      vi.spyOn(authModule, 'getSupabaseAdminClient').mockReturnValue(
        makeSupabase(store, { upsertError: {} }) as never,
      );
      const res = await savePosting(request('PUT', subdomain, validSessionCookie, values), {
        params: Promise.resolve({ subdomain }),
      });
      expect(res.status).toBe(500);
    });

    it('returns 500 when the save throws (database transport failure)', async () => {
      vi.spyOn(authModule, 'getSupabaseAdminClient').mockReturnValue(
        makeSupabase(store, { upsertThrows: new Error('network down') }) as never,
      );
      const res = await savePosting(request('PUT', subdomain, validSessionCookie, values), {
        params: Promise.resolve({ subdomain }),
      });
      expect(res.status).toBe(500);
    });

    it('returns 400 when the caption start exceeds 500 characters', async () => {
      const res = await savePosting(
        request('PUT', subdomain, validSessionCookie, {
          ...values,
          captionStartTexts: ['x'.repeat(501)],
        }),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(res.status).toBe(400);
    });

    it.each([
      ['blank caption text', { captionStartTexts: ['   '] }],
      ['duplicate caption texts', { captionStartTexts: ['Same', 'Same'] }],
      [
        '3,001 caption texts (spec 359 cap)',
        {
          captionStartTexts: Array.from(
            { length: 3001 },
            (_, i) => `Caption ${i}`,
          ),
        },
      ],
      ['blank comment text', { firstCommentTexts: [''] }],
      ['duplicate comment texts', { firstCommentTexts: ['Same', 'Same'] }],
      [
        '3,001 comment texts (spec 359 cap)',
        {
          firstCommentTexts: Array.from(
            { length: 3001 },
            (_, i) => `Comment ${i}`,
          ),
        },
      ],
      [
        'comment text over 8,000 characters',
        { firstCommentTexts: ['x'.repeat(8001)] },
      ],
    ])('returns 400 for %s', async (_label, patch) => {
      const res = await savePosting(
        request('PUT', subdomain, validSessionCookie, {
          ...values,
          ...patch,
        }),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(res.status).toBe(400);
    });

    it('saves in one workspace; a second workspace of the same user stays blank (isolation)', async () => {
      const putRes = await savePosting(
        request('PUT', subdomain, validSessionCookie, values),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(putRes.status).toBe(200);
      expect(await putRes.json()).toEqual(savedValues);

      // Per-workspace model: the same user's second workspace has
      // its own row — still blank. (On the old account-level model
      // this read returned the saved values.)
      const secondWorkspaceCookie = await mintSession(userId, otherSubdomain);
      const getRes = await getPosting(
        request('GET', otherSubdomain, secondWorkspaceCookie),
        { params: Promise.resolve({ subdomain: otherSubdomain }) },
      );
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual({
        captionStartEnabled: false,
        captionStartTexts: [],
        firstCommentEnabled: false,
        firstCommentTexts: [],
        firstCommentImages: [],
        workspaceName: 'Other Brand',
      });

      // And the first workspace reads its saved values back.
      const firstGet = await getPosting(
        request('GET', subdomain, validSessionCookie),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(await firstGet.json()).toEqual(savedValues);
    });

    it('a second user cannot save into the first user’s workspace', async () => {
      await savePosting(request('PUT', subdomain, validSessionCookie, values), {
        params: Promise.resolve({ subdomain }),
      });
      const otherValues = {
        captionStartEnabled: false,
        captionStartTexts: [],
        firstCommentEnabled: true,
        firstCommentTexts: ['Other comment'],
        firstCommentImages: [],
      };
      const putRes = await savePosting(
        request('PUT', subdomain, otherUserSessionCookie, otherValues),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(putRes.status).toBe(404);

      const getRes = await getPosting(request('GET', subdomain, validSessionCookie), {
        params: Promise.resolve({ subdomain }),
      });
      expect(await getRes.json()).toEqual(savedValues);
    });

    it('saving with a toggle OFF keeps the stored text (byte-identical round-trip)', async () => {
      await savePosting(request('PUT', subdomain, validSessionCookie, values), {
        params: Promise.resolve({ subdomain }),
      });
      const offValues = {
        captionStartEnabled: false,
        captionStartTexts: ['Follow for more'],
        firstCommentEnabled: false,
        firstCommentTexts: ['Nice one!'],
        firstCommentImages: [],
      };
      const putRes = await savePosting(
        request('PUT', subdomain, validSessionCookie, offValues),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(putRes.status).toBe(200);
      expect(await putRes.json()).toEqual({
        ...offValues,
        workspaceName: 'Acme Media',
      });
    });

    it('saves a pool image with the library URL snapshot, ignoring client-sent URLs', async () => {
      const putRes = await savePosting(
        request('PUT', subdomain, validSessionCookie, {
          ...values,
          firstCommentImages: [
            {
              mediaItemId: IMAGE_ID,
              url: 'https://evil.example.com/fake.jpg',
              thumbnailUrl: null,
            },
          ],
        }),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(putRes.status).toBe(200);
      expect(await putRes.json()).toEqual({
        ...values,
        firstCommentImages: [
          {
            mediaItemId: IMAGE_ID,
            url: 'https://media.example.com/real.jpg',
            thumbnailUrl: 'https://media.example.com/real-thumb.jpg',
          },
        ],
        workspaceName: 'Acme Media',
      });
      expect(store.get(WORKSPACE_A)?.first_comment_images).toEqual([
        {
          media_item_id: IMAGE_ID,
          url: 'https://media.example.com/real.jpg',
          thumbnail_url: 'https://media.example.com/real-thumb.jpg',
        },
      ]);
    });

    it('rejects a pool image from another workspace (400, nothing saved)', async () => {
      const putRes = await savePosting(
        request('PUT', subdomain, validSessionCookie, {
          ...values,
          firstCommentImages: [
            {
              mediaItemId: FOREIGN_IMAGE_ID,
              url: 'https://media.example.com/foreign.jpg',
              thumbnailUrl: null,
            },
          ],
        }),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(putRes.status).toBe(400);
      expect(store.has(WORKSPACE_A)).toBe(false);
    });

    it('rejects a video in the pool (400)', async () => {
      const putRes = await savePosting(
        request('PUT', subdomain, validSessionCookie, {
          ...values,
          firstCommentImages: [
            {
              mediaItemId: VIDEO_ID,
              url: 'https://media.example.com/clip.mp4',
              thumbnailUrl: null,
            },
          ],
        }),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(putRes.status).toBe(400);
    });

    it('rejects duplicate pool images (400)', async () => {
      const image = {
        mediaItemId: IMAGE_ID,
        url: 'https://media.example.com/real.jpg',
        thumbnailUrl: null,
      };
      const putRes = await savePosting(
        request('PUT', subdomain, validSessionCookie, {
          ...values,
          firstCommentImages: [image, image],
        }),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(putRes.status).toBe(400);
    });

    it('saves exactly 3,000 comment texts (spec 359 cap, body over 64 KB)', async () => {
      const texts = Array.from(
        { length: 3000 },
        (_, i) => `First comment number ${i + 1} with some realistic length to it`,
      );
      const putRes = await savePosting(
        request('PUT', subdomain, validSessionCookie, {
          ...values,
          firstCommentTexts: texts,
        }),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(putRes.status).toBe(200);
      expect(store.get(WORKSPACE_A)?.first_comment_texts).toHaveLength(3000);
    });

    it('rejects 3,001 comment texts loud, naming the cap (400, nothing saved)', async () => {
      const texts = Array.from(
        { length: 3001 },
        (_, i) => `First comment number ${i + 1}`,
      );
      const putRes = await savePosting(
        request('PUT', subdomain, validSessionCookie, {
          ...values,
          firstCommentTexts: texts,
        }),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(putRes.status).toBe(400);
      const body = (await putRes.json()) as { error?: string };
      expect(body.error).toContain('3,000');
      expect(store.get(WORKSPACE_A)).toBeUndefined();
    });

    it('validates over 1,000 pool images across chunks (spec 359)', async () => {
      vi.spyOn(authModule, 'getSupabaseAdminClient').mockReturnValue(
        makeSupabase(store, { extraImages: 1500 }) as never,
      );
      const firstCommentImages = Array.from({ length: 1500 }, (_, i) => ({
        mediaItemId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        url: 'https://client.example.com/ignored.jpg',
        thumbnailUrl: null,
      }));
      const putRes = await savePosting(
        request('PUT', subdomain, validSessionCookie, {
          ...values,
          firstCommentImages,
        }),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(putRes.status).toBe(200);
      const saved = store.get(WORKSPACE_A)?.first_comment_images ?? [];
      expect(saved).toHaveLength(1500);
      // Stored URLs are library snapshots, not client-sent values.
      expect(saved[1499]?.url).toBe(
        'https://media.example.com/pool-1499.jpg',
      );
    });
  });
});
