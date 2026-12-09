import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { signSessionToken } from '@fbuploadpro/contracts';
import { GET as getPosting, PUT as savePosting } from '@/app/api/tenant/[subdomain]/settings/posting/route';
import * as authModule from '@/lib/auth/clients';
import * as sessionModule from '@/lib/auth/session';

const TEST_SECRET = 'test-secret-that-is-at-least-32-chars-long!!';
const TEST_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

type SettingsRow = {
  user_id: string;
  caption_start_enabled: boolean;
  caption_start_text: string;
  global_first_comment_enabled: boolean;
  global_first_comment_text: string;
  created_at: string;
  updated_at: string;
};

/** In-memory `user_posting_settings` table behind the supabase stub. */
function makeSupabase(
  store: Map<string, SettingsRow>,
  opts: {
    fetchError?: { message?: string } | null;
    upsertError?: { message?: string } | null;
    upsertThrows?: Error | null;
  } = {},
) {
  return {
    from: vi.fn((table: string) => {
      if (table !== 'user_posting_settings') return {};
      return {
        select: () => ({
          eq: (_column: string, userId: string) => ({
            maybeSingle: vi.fn(async () => ({
              data: opts.fetchError ? null : (store.get(userId) ?? null),
              error: opts.fetchError ?? null,
            })),
          }),
        }),
        upsert: vi.fn(async (values: SettingsRow) => {
          if (opts.upsertThrows) throw opts.upsertThrows;
          if (opts.upsertError) return { error: opts.upsertError };
          store.set(values.user_id, { ...values });
          return { error: null };
        }),
      };
    }),
  };
}

describe('Posting Settings API Routes (spec 301)', () => {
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

    it('returns all-off for a fresh user with no row', async () => {
      const res = await getPosting(request('GET', subdomain, validSessionCookie), {
        params: Promise.resolve({ subdomain }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        captionStartEnabled: false,
        captionStartText: '',
        globalFirstCommentEnabled: false,
        globalFirstCommentText: '',
      });
    });

    it('never returns a second user’s settings', async () => {
      store.set(otherUserId, {
        user_id: otherUserId,
        caption_start_enabled: true,
        caption_start_text: 'Follow for more',
        global_first_comment_enabled: true,
        global_first_comment_text: 'Nice one!',
        created_at: '2026-12-08T00:00:00.000Z',
        updated_at: '2026-12-08T00:00:00.000Z',
      });
      const res = await getPosting(request('GET', subdomain, validSessionCookie), {
        params: Promise.resolve({ subdomain }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        captionStartEnabled: false,
        captionStartText: '',
        globalFirstCommentEnabled: false,
        globalFirstCommentText: '',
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
      store.set(userId, {
        user_id: userId,
        caption_start_enabled: true,
        // Corrupt: a number where the schema requires text.
        caption_start_text: 123 as unknown as string,
        global_first_comment_enabled: false,
        global_first_comment_text: '',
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
      captionStartText: 'Follow for more',
      globalFirstCommentEnabled: true,
      globalFirstCommentText: 'Nice one!',
    };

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
          captionStartText: 'x'.repeat(501),
        }),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(res.status).toBe(400);
    });

    it('saves and returns the values, and a second workspace of the same user reads the same values', async () => {
      const putRes = await savePosting(
        request('PUT', subdomain, validSessionCookie, values),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(putRes.status).toBe(200);
      expect(await putRes.json()).toEqual(values);

      // The setting is account-level: the same user on a second
      // workspace reads the same row.
      const secondWorkspaceCookie = await mintSession(userId, otherSubdomain);
      const getRes = await getPosting(
        request('GET', otherSubdomain, secondWorkspaceCookie),
        { params: Promise.resolve({ subdomain: otherSubdomain }) },
      );
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual(values);
    });

    it('a second user’s save never overwrites the first user’s row', async () => {
      await savePosting(request('PUT', subdomain, validSessionCookie, values), {
        params: Promise.resolve({ subdomain }),
      });
      const otherValues = {
        captionStartEnabled: false,
        captionStartText: '',
        globalFirstCommentEnabled: true,
        globalFirstCommentText: 'Other comment',
      };
      const putRes = await savePosting(
        request('PUT', subdomain, otherUserSessionCookie, otherValues),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(putRes.status).toBe(200);

      const getRes = await getPosting(request('GET', subdomain, validSessionCookie), {
        params: Promise.resolve({ subdomain }),
      });
      expect(await getRes.json()).toEqual(values);
    });

    it('saving with a toggle OFF keeps the stored text (byte-identical round-trip)', async () => {
      await savePosting(request('PUT', subdomain, validSessionCookie, values), {
        params: Promise.resolve({ subdomain }),
      });
      const offValues = {
        captionStartEnabled: false,
        captionStartText: 'Follow for more',
        globalFirstCommentEnabled: false,
        globalFirstCommentText: 'Nice one!',
      };
      const putRes = await savePosting(
        request('PUT', subdomain, validSessionCookie, offValues),
        { params: Promise.resolve({ subdomain }) },
      );
      expect(putRes.status).toBe(200);
      expect(await putRes.json()).toEqual(offValues);
    });
  });
});
