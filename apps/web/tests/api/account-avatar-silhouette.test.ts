/**
 * Spec 339 — account avatar silhouette handling at connect.
 *
 * Behavioural suite over a slim in-memory fake: a full Facebook
 * callback (token exchange, /me, scope gate, upsert) with mocked
 * Graph responses. An account with no profile photo returns
 * Facebook's default silhouette with is_silhouette=true; the stored
 * avatar_url must be null so the account card renders initials. A
 * real photo stores its URL; no picture stores null, as before.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { encryptToken, signOAuthState } from '@fbuploadpro/contracts';
import { handleFacebookCallback } from '../../src/app/api/auth/facebook/callback/route';
import * as authModule from '@/lib/auth/clients';

const TEST_SECRET = 'test-secret-key-for-spec339-avatar-32chars';
const TEST_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const USER_ID = '11111111-1111-4111-a111-111111111111';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';

const BYOC_SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_posts',
  'pages_manage_engagement',
  'business_management',
  'read_insights',
  'public_profile',
];

interface AccountRow {
  id: string;
  workspace_id: string;
  platform: string;
  external_account_id: string;
  status: string;
  metadata: Record<string, unknown>;
  [key: string]: unknown;
}

function chain(result: { data: unknown; error: unknown }) {
  const c: Record<string, unknown> = {};
  c.select = () => c;
  c.eq = () => c;
  c.neq = () => c;
  c.or = () => c;
  c.maybeSingle = async () => result;
  c.single = async () => result;
  c.then = (
    onFulfilled: (value: unknown) => unknown,
    onRejected?: (reason: unknown) => unknown
  ) => Promise.resolve(result).then(onFulfilled, onRejected);
  return c;
}

class FakeDb {
  accounts: AccountRow[] = [];
  private seq = 0;
  private encryptedSecret = '';

  async init() {
    this.encryptedSecret = await encryptToken(
      'fb_app_secret_456',
      TEST_ENCRYPTION_KEY
    );
  }

  private nextId() {
    this.seq += 1;
    return `00000000-0000-4000-8000-${String(this.seq).padStart(12, '0')}`;
  }

  client = {
    from: (table: string) => {
      if (table === 'workspaces') {
        return chain({
          data: { id: WORKSPACE_ID, subdomain: 'acme' },
          error: null,
        });
      }
      if (table === 'users') {
        return chain({
          data: {
            id: USER_ID,
            email: 'alexander@gmail.com',
            name: 'Alex Acme',
            role: 'user',
            status: 'active',
            password_updated_at: null,
          },
          error: null,
        });
      }
      if (table === 'platform_credentials') {
        return chain({
          data: {
            client_id: 'fb_app_id_123',
            encrypted_client_secret: this.encryptedSecret,
          },
          error: null,
        });
      }
      if (table === 'social_accounts') {
        const filters: Record<string, unknown> = {};
        const c: Record<string, unknown> = {};
        c.select = () => c;
        c.eq = (col: string, val: unknown) => {
          filters[col] = val;
          return c;
        };
        c.maybeSingle = async () => {
          const row =
            this.accounts.find(
              (account) =>
                account.workspace_id === filters.workspace_id &&
                account.platform === filters.platform &&
                account.external_account_id === filters.external_account_id
            ) ?? null;
          return {
            data: row
              ? { id: row.id, status: row.status, metadata: row.metadata }
              : null,
            error: null,
          };
        };
        c.upsert = (payload: Record<string, unknown>) => ({
          select: () => ({
            single: async () => {
              const existing = this.accounts.find(
                (account) =>
                  account.workspace_id === payload.workspace_id &&
                  account.platform === payload.platform &&
                  account.external_account_id === payload.external_account_id
              );
              if (existing) {
                Object.assign(existing, payload);
                return { data: { id: existing.id }, error: null };
              }
              const row = {
                ...payload,
                id: this.nextId(),
              } as AccountRow;
              this.accounts.push(row);
              return { data: { id: row.id }, error: null };
            },
          }),
        });
        return c;
      }
      // destinations and anything else: empty result.
      return chain({ data: [], error: null });
    },
    rpc: async (fn: string) => ({
      data: null,
      error: { message: `unknown rpc ${fn}` },
    }),
  };
}

describe('Spec 339 account avatar silhouette at connect', () => {
  let fake: FakeDb;
  const realFetch = global.fetch;

  beforeEach(async () => {
    process.env.SESSION_SECRET = TEST_SECRET;
    process.env.TOKEN_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
    process.env.FACEBOOK_APP_ID = 'fb_app_id_123';
    process.env.FACEBOOK_APP_SECRET = 'fb_app_secret_456';
    process.env.NEXT_PUBLIC_APP_URL = 'https://app.fbuploadpro.com';
    fake = new FakeDb();
    await fake.init();
    vi.spyOn(authModule, 'getSupabaseAdminClient').mockReturnValue(
      fake.client as never
    );
  });

  afterEach(() => {
    global.fetch = realFetch;
    vi.restoreAllMocks();
  });

  async function connectWithProfile(profile: Record<string, unknown>) {
    const seenUrls: string[] = [];
    const responses = [
      { access_token: 'short', token_type: 'bearer' },
      { access_token: 'long', token_type: 'bearer', expires_in: 5184000 },
      profile,
      {
        data: BYOC_SCOPES.map((permission) => ({
          permission,
          status: 'granted',
        })),
      },
    ];
    let call = 0;
    global.fetch = vi.fn().mockImplementation(async (url: string) => {
      seenUrls.push(String(url));
      const body = responses[call] ?? {};
      call += 1;
      return { ok: true, json: async () => body };
    }) as never;

    const now = Math.floor(Date.now() / 1000);
    const state = await signOAuthState(
      {
        tenantSubdomain: 'acme',
        userId: USER_ID,
        nonce: 'spec339-nonce-123456',
        iat: now,
        exp: now + 600,
        isMagic: true,
      },
      TEST_SECRET
    );
    const req = new NextRequest(
      `https://acme.fbuploadpro.com/api/auth/facebook/callback?code=mock_code&state=${encodeURIComponent(state)}`
    );
    const res = await handleFacebookCallback(req, fake.client as never);
    return { res, seenUrls };
  }

  it('silhouette picture stores avatar_url null so the card renders initials', async () => {
    const { res, seenUrls } = await connectWithProfile({
      id: 'fb-user-silhouette',
      name: 'No Photo Account',
      picture: {
        data: {
          url: 'https://scontent.xx.fbcdn.net/v/t1.30497-1/84628273_default.jpg',
          is_silhouette: true,
        },
      },
    });
    expect(res.status).toBe(307);
    expect(fake.accounts).toHaveLength(1);
    expect(fake.accounts[0].avatar_url).toBeNull();
    // The /me request asks for the flag that makes this decidable.
    const meUrl = seenUrls.find((url) => url.includes('/v26.0/me?'));
    expect(meUrl).toBeDefined();
    expect(decodeURIComponent(meUrl!)).toContain(
      'fields=id,name,gender,link,picture{url,is_silhouette}'
    );
  });

  it('real picture stores its URL', async () => {
    const { res } = await connectWithProfile({
      id: 'fb-user-photo',
      name: 'Photo Account',
      picture: {
        data: {
          url: 'https://scontent.xx.fbcdn.net/v/t39.30808-1/real.jpg',
          is_silhouette: false,
        },
      },
    });
    expect(res.status).toBe(307);
    expect(fake.accounts).toHaveLength(1);
    expect(fake.accounts[0].avatar_url).toBe(
      'https://scontent.xx.fbcdn.net/v/t39.30808-1/real.jpg'
    );
  });

  it('absent picture stores null, unchanged', async () => {
    const { res } = await connectWithProfile({
      id: 'fb-user-nopic',
      name: 'No Picture Node',
    });
    expect(res.status).toBe(307);
    expect(fake.accounts).toHaveLength(1);
    expect(fake.accounts[0].avatar_url).toBeNull();
  });
});
