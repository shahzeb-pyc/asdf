/**
 * Spec 326 — Facebook connect short codes + external reference.
 *
 * Behavioural suite over an in-memory fake that mirrors the database
 * semantics the migration enforces (issue revokes the previous active
 * code per reference; stamp moves the reference to the latest holder).
 * The real constraints/indexes/RPCs are proven against Postgres in
 * supabase/migrations/tests/spec326-connect-link-codes-migration.test.sh;
 * this suite proves the routes/forwarder/callback behaviour on top.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import {
  encryptToken,
  signMagicLinkToken,
  signSessionToken,
  verifyOAuthState,
  type DatabaseClient,
} from '@fbuploadpro/contracts';
import { handleGenerateMagicLink } from '../../src/app/api/tenant/[subdomain]/accounts/magic-link/route';
import { handleBulkGenerateMagicLinks } from '../../src/app/api/tenant/[subdomain]/accounts/magic-link/bulk/route';
import { handleListAccounts } from '../../src/app/api/tenant/[subdomain]/accounts/route';
import { handleConnectFacebook } from '../../src/app/connect/facebook/route';
import { handleFacebookCallback } from '../../src/app/api/auth/facebook/callback/route';
import * as authModule from '@/lib/auth/clients';

const TEST_SECRET = 'super-secret-session-signing-key-minimum-32-chars-long';
const TEST_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const USER_ID = '11111111-1111-4111-a111-111111111111';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';

interface CodeRow {
  id: string;
  code_hash: string;
  workspace_id: string;
  tenant_subdomain: string;
  user_id: string;
  platform: string;
  external_reference: string | null;
  expected_fb_account_id: string | null;
  expected_display_name: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
}

interface AccountRow {
  id: string;
  workspace_id: string;
  platform: string;
  external_account_id: string;
  display_name: string;
  status: string;
  metadata: Record<string, unknown>;
  external_reference: string | null;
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
  codes: CodeRow[] = [];
  accounts: AccountRow[] = [];
  failLookup = false;
  failStamp = false;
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
      if (table === 'connect_link_codes') {
        const filters: Record<string, unknown> = {};
        const c: Record<string, unknown> = {};
        c.select = () => c;
        c.eq = (col: string, val: unknown) => {
          filters[col] = val;
          return c;
        };
        c.maybeSingle = async () => {
          if (this.failLookup) {
            return { data: null, error: { message: 'connection reset' } };
          }
          const row =
            this.codes.find(
              (code) =>
                code.code_hash === filters.code_hash &&
                code.platform === filters.platform
            ) ?? null;
          return { data: row, error: null };
        };
        return c;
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
                external_reference: null,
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
    rpc: async (fn: string, args: Record<string, any>) => {
      if (fn === 'issue_connect_link_codes') {
        const now = new Date().toISOString();
        const issued = [];
        for (const code of args.p_codes as any[]) {
          let revokedCount = 0;
          if (code.external_reference) {
            for (const existing of this.codes) {
              if (
                existing.workspace_id === args.p_workspace_id &&
                existing.platform === args.p_platform &&
                existing.external_reference === code.external_reference &&
                existing.revoked_at === null
              ) {
                existing.revoked_at = now;
                revokedCount += 1;
              }
            }
          }
          const row: CodeRow = {
            id: this.nextId(),
            code_hash: code.code_hash,
            workspace_id: args.p_workspace_id,
            tenant_subdomain: args.p_tenant_subdomain,
            user_id: args.p_user_id,
            platform: args.p_platform,
            external_reference: code.external_reference,
            expected_fb_account_id: code.expected_fb_account_id,
            expected_display_name: code.expected_display_name,
            expires_at: code.expires_at,
            revoked_at: null,
            created_at: now,
            updated_at: now,
          };
          this.codes.push(row);
          issued.push({
            id: row.id,
            external_reference: row.external_reference,
            revoked_count: revokedCount,
          });
        }
        return { data: issued, error: null };
      }
      if (fn === 'stamp_social_account_external_reference') {
        if (this.failStamp) {
          return { data: null, error: { message: 'stamp exploded' } };
        }
        const target = this.accounts.find(
          (account) =>
            account.id === args.p_account_id &&
            account.workspace_id === args.p_workspace_id &&
            account.platform === args.p_platform
        );
        if (!target) {
          return { data: null, error: { message: 'account not found' } };
        }
        for (const account of this.accounts) {
          if (
            account.id !== target.id &&
            account.workspace_id === args.p_workspace_id &&
            account.platform === args.p_platform &&
            account.external_reference === args.p_external_reference
          ) {
            account.external_reference = null;
          }
        }
        target.external_reference = args.p_external_reference;
        return { data: true, error: null };
      }
      return { data: null, error: { message: `unknown rpc ${fn}` } };
    },
  };
}

const BYOC_SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_posts',
  'pages_manage_engagement',
  'business_management',
  'read_insights',
  'public_profile',
];

describe('Spec 326 connect short codes + external reference', () => {
  let fake: FakeDb;
  let sessionCookie: string;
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
    const token = await signSessionToken(
      {
        userId: USER_ID,
        email: 'alexander@gmail.com',
        name: 'Alex Acme',
        subdomain: 'acme',
        role: 'user',
        status: 'active',
      },
      TEST_SECRET
    );
    sessionCookie = `fbup_session=${token}`;
  });

  afterEach(() => {
    global.fetch = realFetch;
    vi.restoreAllMocks();
  });

  function generateRequest(body?: unknown, cookie = sessionCookie) {
    return new NextRequest(
      'https://app.fbuploadpro.com/api/tenant/acme/accounts/magic-link',
      {
        method: 'POST',
        headers: {
          cookie,
          ...(body === undefined
            ? {}
            : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }
    );
  }

  async function generate(body?: unknown) {
    const res = await handleGenerateMagicLink(
      generateRequest(body),
      'acme',
      fake.client as never
    );
    return { res, data: await res.json() };
  }

  function tokenOf(magicUrl: string): string {
    return new URL(magicUrl).searchParams.get('token')!;
  }

  async function forward(token: string) {
    const req = new NextRequest(
      `https://app.fbuploadpro.com/connect/facebook?token=${encodeURIComponent(token)}`
    );
    return handleConnectFacebook(req, fake.client as never);
  }

  async function stateFromForward(token: string) {
    const res = await forward(token);
    const location = res.headers.get('location')!;
    const url = new URL(location);
    expect(url.origin).toBe('https://www.facebook.com');
    const state = url.searchParams.get('state')!;
    return { state, payload: await verifyOAuthState(state, TEST_SECRET) };
  }

  function mockGraphProfile(id: string, name: string) {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: 'short', token_type: 'bearer' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          access_token: 'long',
          token_type: 'bearer',
          expires_in: 5184000,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id,
          name,
          picture: { data: { url: 'https://graph.facebook.com/pic' } },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: BYOC_SCOPES.map((permission) => ({
            permission,
            status: 'granted',
          })),
        }),
      }) as never;
  }

  async function connectViaState(state: string, fbId: string, name: string) {
    mockGraphProfile(fbId, name);
    const req = new NextRequest(
      `https://acme.fbuploadpro.com/api/auth/facebook/callback?code=mock_code&state=${encodeURIComponent(state)}`
    );
    return handleFacebookCallback(req, fake.client as never);
  }

  it('normal link: short URL, 15-minute expiry, unchanged shape, reusable', async () => {
    const { res, data } = await generate();
    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.expiresInSeconds).toBe(900);
    expect(typeof data.expiresAt).toBe('string');
    expect(data.externalReference).toBeUndefined();
    expect(data.revokedCount).toBeUndefined();
    expect(data.magicUrl.length).toBeLessThanOrEqual(255);
    const token = tokenOf(data.magicUrl);
    expect(token).toMatch(/^[A-Za-z0-9_-]{20}$/);
    // Only the hash is stored — the plaintext code is nowhere in the row.
    expect(JSON.stringify(fake.codes)).not.toContain(token);

    const first = await stateFromForward(token);
    expect(first.payload.isMagic).toBe(true);
    expect(first.payload.externalReference).toBeUndefined();
    const now = Math.floor(Date.now() / 1000);
    expect(first.payload.exp).toBeGreaterThan(now + 590);
    expect(first.payload.exp).toBeLessThanOrEqual(now + 600);

    // BL3: reusable within the window, not single-use.
    const second = await stateFromForward(token);
    expect(second.payload.tenantSubdomain).toBe('acme');
  });

  it('normal link with hints and a long subdomain still fits 255 chars', async () => {
    const longSubdomain = 'a'.repeat(50);
    const token = await signSessionToken(
      {
        userId: USER_ID,
        email: 'alexander@gmail.com',
        name: 'Alex Acme',
        subdomain: longSubdomain,
        role: 'user',
        status: 'active',
      },
      TEST_SECRET
    );
    const req = new NextRequest(
      `https://app.fbuploadpro.com/api/tenant/${longSubdomain}/accounts/magic-link`,
      {
        method: 'POST',
        headers: {
          cookie: `fbup_session=${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          expectedFbAccountId: '123456789012345',
          expectedDisplayName: 'A Very Long Display Name For Hints',
          externalReference: 'profile-143',
        }),
      }
    );
    const res = await handleGenerateMagicLink(
      req,
      longSubdomain,
      fake.client as never
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.magicUrl.length).toBeLessThanOrEqual(255);

    const { payload } = await stateFromForward(tokenOf(data.magicUrl));
    expect(payload.expectedFbAccountId).toBe('123456789012345');
    expect(payload.expectedDisplayName).toBe(
      'A Very Long Display Name For Hints'
    );
    expect(payload.externalReference).toBe('profile-143');
  });

  it('expired normal code lands on the expired/invalid error page', async () => {
    const { data } = await generate();
    fake.codes[0]!.expires_at = new Date(Date.now() - 1000).toISOString();
    const res = await forward(tokenOf(data.magicUrl));
    expect(res.headers.get('location')).toContain(
      '/connect/facebook/error?reason=expired_or_invalid'
    );
  });

  it('unknown code lands on the expired/invalid error page', async () => {
    const res = await forward('AAAAAAAAAAAAAAAAAAAA');
    expect(res.headers.get('location')).toContain(
      '/connect/facebook/error?reason=expired_or_invalid'
    );
  });

  it('lookup database failure fails loud, not as an unknown code', async () => {
    const { data } = await generate({ externalReference: '143' });
    fake.failLookup = true;
    const res = await forward(tokenOf(data.magicUrl));
    expect(res.headers.get('location')).toContain('reason=internal_oauth_error');
  });

  it('reference link: non-expiring, regeneration revokes the previous code', async () => {
    const first = await generate({ externalReference: '143' });
    expect(first.res.status).toBe(200);
    expect(first.data.expiresAt).toBeNull();
    expect(first.data.expiresInSeconds).toBeNull();
    expect(first.data.externalReference).toBe('143');
    expect(first.data.revokedCount).toBe(0);
    expect(first.data.magicUrl.length).toBeLessThanOrEqual(255);
    const firstToken = tokenOf(first.data.magicUrl);

    const { payload } = await stateFromForward(firstToken);
    expect(payload.externalReference).toBe('143');
    // The link never expires; spec 340 gives the post-open OAuth
    // state 60 minutes for slow Facebook login/checkpoint steps.
    const now = Math.floor(Date.now() / 1000);
    expect(payload.exp).toBeGreaterThan(now + 3590);
    expect(payload.exp).toBeLessThanOrEqual(now + 3600);

    const second = await generate({ externalReference: '143' });
    expect(second.data.revokedCount).toBe(1);
    const secondToken = tokenOf(second.data.magicUrl);
    expect(secondToken).not.toBe(firstToken);

    const revoked = await forward(firstToken);
    expect(revoked.headers.get('location')).toContain(
      'reason=expired_or_invalid'
    );
    const { payload: secondPayload } = await stateFromForward(secondToken);
    expect(secondPayload.externalReference).toBe('143');
  });

  it('malformed reference is a 400, never silently dropped', async () => {
    for (const externalReference of ['', 'has space', 'x'.repeat(65), 'a/b']) {
      const { res } = await generate({ externalReference });
      expect(res.status).toBe(400);
    }
    expect(fake.codes).toHaveLength(0);
  });

  it('old signed token still verifies through the transition window', async () => {
    const now = Math.floor(Date.now() / 1000);
    const legacy = await signMagicLinkToken(
      {
        tenantSubdomain: 'acme',
        userId: USER_ID,
        nonce: 'test_nonce_12345678',
        iat: now,
        exp: now + 900,
        expectedFbAccountId: '999',
      },
      TEST_SECRET
    );
    const { payload } = await stateFromForward(legacy);
    expect(payload.isMagic).toBe(true);
    expect(payload.expectedFbAccountId).toBe('999');
    expect(payload.externalReference).toBeUndefined();
  });

  it('stamps the reference on first connect; same-reference reconnect keeps one record', async () => {
    const { data } = await generate({ externalReference: '143' });
    const token = tokenOf(data.magicUrl);

    const first = await stateFromForward(token);
    const res1 = await connectViaState(first.state, 'fb_a', 'Account A');
    expect(res1.headers.get('location')).toContain('/connect/facebook/success');
    expect(fake.accounts).toHaveLength(1);
    expect(fake.accounts[0]!.external_reference).toBe('143');

    const second = await stateFromForward(token);
    const res2 = await connectViaState(second.state, 'fb_a', 'Account A');
    expect(res2.headers.get('location')).toContain('already_connected=1');
    expect(fake.accounts).toHaveLength(1);
    expect(fake.accounts[0]!.external_reference).toBe('143');
  });

  it('a different account via the same reference moves the stamp (latest wins)', async () => {
    const { data } = await generate({ externalReference: '143' });
    const token = tokenOf(data.magicUrl);

    await connectViaState((await stateFromForward(token)).state, 'fb_a', 'A');
    await connectViaState((await stateFromForward(token)).state, 'fb_b', 'B');

    expect(fake.accounts).toHaveLength(2);
    const a = fake.accounts.find((x) => x.external_account_id === 'fb_a')!;
    const b = fake.accounts.find((x) => x.external_account_id === 'fb_b')!;
    expect(a.external_reference).toBeNull();
    expect(b.external_reference).toBe('143');
  });

  it('connect without a reference never clears an existing stamp', async () => {
    const ref = await generate({ externalReference: '143' });
    await connectViaState(
      (await stateFromForward(tokenOf(ref.data.magicUrl))).state,
      'fb_a',
      'A'
    );
    expect(fake.accounts[0]!.external_reference).toBe('143');

    const normal = await generate();
    await connectViaState(
      (await stateFromForward(tokenOf(normal.data.magicUrl))).state,
      'fb_a',
      'A'
    );
    expect(fake.accounts).toHaveLength(1);
    expect(fake.accounts[0]!.external_reference).toBe('143');
  });

  it('stamp failure surfaces the save-error page, not a clean success', async () => {
    const { data } = await generate({ externalReference: '143' });
    const { state } = await stateFromForward(tokenOf(data.magicUrl));
    fake.failStamp = true;
    const res = await connectViaState(state, 'fb_a', 'A');
    expect(res.headers.get('location')).toContain('reason=account_save_failed');
  });

  it('expected-account mismatch is still reported on a reference link', async () => {
    const { data } = await generate({
      externalReference: '143',
      expectedFbAccountId: 'fb_expected',
      expectedDisplayName: 'Expected Name',
    });
    const { state } = await stateFromForward(tokenOf(data.magicUrl));
    const res = await connectViaState(state, 'fb_other', 'Other Name');
    const location = res.headers.get('location')!;
    expect(location).toContain('reconnected_mismatch=1');
    expect(location).toContain('expectedAccountName=Expected+Name');
    // The stamp follows the account that actually connected.
    expect(fake.accounts[0]!.external_reference).toBe('143');
  });

  describe('bulk generation', () => {
    async function bulk(body: unknown, cookie = sessionCookie, subdomain = 'acme') {
      const req = new NextRequest(
        `https://app.fbuploadpro.com/api/tenant/${subdomain}/accounts/magic-link/bulk`,
        {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }
      );
      const res = await handleBulkGenerateMagicLinks(
        req,
        subdomain,
        fake.client as never
      );
      return { res, data: await res.json() };
    }

    it('issues one short link per reference, in request order', async () => {
      const { res, data } = await bulk({
        references: ['101', '102', '103'],
      });
      expect(res.status).toBe(200);
      expect(data.success).toBe(true);
      expect(data.revokedCount).toBe(0);
      expect(data.links.map((l: any) => l.externalReference)).toEqual([
        '101',
        '102',
        '103',
      ]);
      for (const link of data.links) {
        expect(link.magicUrl.length).toBeLessThanOrEqual(255);
        const { payload } = await stateFromForward(tokenOf(link.magicUrl));
        expect(payload.externalReference).toBe(link.externalReference);
      }
    });

    it('regeneration revokes the previous bulk code for a reference', async () => {
      const first = await bulk({ references: ['101', '102', '103'] });
      expect(first.data.revokedCount).toBe(0);
      const firstToken = tokenOf(first.data.links[0].magicUrl);
      const second = await bulk({ references: ['101', '102', '103'] });
      expect(second.data.revokedCount).toBe(3);
      const secondToken = tokenOf(second.data.links[0].magicUrl);
      expect(secondToken).not.toBe(firstToken);
      const revoked = await forward(firstToken);
      expect(revoked.headers.get('location')).toContain(
        'reason=expired_or_invalid'
      );
      await stateFromForward(secondToken);
    });

    it('rejects duplicates, empty, over-cap, and malformed references', async () => {
      expect((await bulk({ references: ['1', '1'] })).res.status).toBe(400);
      expect((await bulk({ references: [] })).res.status).toBe(400);
      expect(
        (
          await bulk({
            references: Array.from({ length: 501 }, (_, i) => `r${i}`),
          })
        ).res.status
      ).toBe(400);
      expect((await bulk({ references: ['ok', 'bad ref'] })).res.status).toBe(
        400
      );
      expect((await bulk({})).res.status).toBe(400);
      expect(fake.codes).toHaveLength(0);
    });

    it('accepts exactly the 500 cap', async () => {
      const { res, data } = await bulk({
        references: Array.from({ length: 500 }, (_, i) => `r${i}`),
      });
      expect(res.status).toBe(200);
      expect(data.links).toHaveLength(500);
    });

    it('enforces auth and tenant guards like the single route', async () => {
      const unauth = await bulk({ references: ['1'] }, '');
      expect(unauth.res.status).toBe(401);
      const wrongTenant = await bulk(
        { references: ['1'] },
        sessionCookie,
        'other-tenant'
      );
      expect(wrongTenant.res.status).toBe(403);
      expect(fake.codes).toHaveLength(0);
    });
  });

  it('accounts API returns externalReference on the SQL list path', async () => {
    const seenSql: string[] = [];
    const db = {
      query: vi.fn().mockImplementation((sql: string) => {
        seenSql.push(sql);
        if (sql.includes('FROM workspaces')) {
          return Promise.resolve([{ id: WORKSPACE_ID }]);
        }
        if (sql.includes('SELECT COUNT(*)')) {
          return Promise.resolve([
            { total: 2, connected_count: 2, expired_count: 0, error_count: 0 },
          ]);
        }
        if (sql.includes('FROM social_accounts sa') && sql.includes('LIMIT')) {
          return Promise.resolve([
            {
              id: '33333333-3333-4333-8333-333333333333',
              fb_account_id: 'fb_a',
              display_name: 'Account A',
              profile_picture_url: null,
              gender: null,
              account_link: null,
              external_reference: '143',
              status: 'active',
              token_expires_at: null,
              created_at: '2026-01-01T00:00:00.000Z',
              updated_at: '2026-01-01T00:00:00.000Z',
              total_connected_pages_count: 0,
              total_connected_pages: [],
            },
            {
              id: '44444444-4444-4444-8444-444444444444',
              fb_account_id: 'fb_b',
              display_name: 'Account B',
              profile_picture_url: null,
              gender: null,
              account_link: null,
              external_reference: null,
              status: 'active',
              token_expires_at: null,
              created_at: '2026-01-01T00:00:00.000Z',
              updated_at: '2026-01-01T00:00:00.000Z',
              total_connected_pages_count: 0,
              total_connected_pages: [],
            },
          ]);
        }
        return Promise.resolve([]);
      }),
    } as unknown as DatabaseClient;

    const req = new NextRequest(
      'https://app.fbuploadpro.com/api/tenant/acme/accounts',
      { headers: { cookie: sessionCookie } }
    );
    const res = await handleListAccounts(req, 'acme', db);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.accounts[0].externalReference).toBe('143');
    expect(data.accounts[1].externalReference).toBeNull();
    const dataQuery = seenSql.find(
      (sql) => sql.includes('FROM social_accounts sa') && sql.includes('LIMIT')
    );
    expect(dataQuery).toContain('sa.external_reference');
  });
});

describe('Spec 326 legacy SQL paths and failure branches', () => {
  const realFetch2 = global.fetch;
  afterEach(() => {
    global.fetch = realFetch2;
    vi.restoreAllMocks();
  });

  it('legacy client issues, looks up, and stamps through the same RPCs', async () => {
    const seen: string[] = [];
    const legacy = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        seen.push(sql);
        if (sql.includes('issue_connect_link_codes')) {
          const codes = JSON.parse(params![4] as string);
          return codes.map((code: any, i: number) => ({
            id: `00000000-0000-4000-8000-00000000000${i}`,
            external_reference: code.external_reference,
            revoked_count: 0,
          }));
        }
        if (sql.includes('FROM public.connect_link_codes')) {
          return [
            {
              id: '00000000-0000-4000-8000-000000000001',
              code_hash: params![0],
              workspace_id: WORKSPACE_ID,
              tenant_subdomain: 'acme',
              user_id: USER_ID,
              platform: 'facebook',
              external_reference: '143',
              expected_fb_account_id: null,
              expected_display_name: null,
              expires_at: null,
              revoked_at: null,
              created_at: '2026-12-12T00:00:00.000Z',
              updated_at: '2026-12-12T00:00:00.000Z',
            },
          ];
        }
        if (sql.includes('stamp_social_account_external_reference')) {
          return [{ stamped: true }];
        }
        return [];
      }),
    };
    const { issueConnectLinkCodes, lookupConnectLinkCode, stampExternalReference, hashConnectLinkCode } =
      await import('../../src/lib/server/connect-link-codes');

    const issued = await issueConnectLinkCodes(legacy as never, {
      workspaceId: WORKSPACE_ID,
      tenantSubdomain: 'acme',
      userId: USER_ID,
      platform: 'facebook',
      codes: [
        {
          code_hash: hashConnectLinkCode('legacy-code-123456'),
          external_reference: '143',
          expected_fb_account_id: null,
          expected_display_name: null,
          expires_at: null,
        },
      ],
    });
    expect(issued[0]!.externalReference).toBe('143');
    expect(issued[0]!.revokedCount).toBe(0);

    const lookup = await lookupConnectLinkCode(
      legacy as never,
      'legacy-code-123456',
      'facebook'
    );
    expect(lookup.status).toBe('found');
    if (lookup.status === 'found') {
      expect(lookup.row.external_reference).toBe('143');
    }

    await stampExternalReference(legacy as never, {
      workspaceId: WORKSPACE_ID,
      platform: 'facebook',
      accountId: '33333333-3333-4333-8333-333333333333',
      externalReference: '143',
    });
    expect(seen.some((sql) => sql.includes('issue_connect_link_codes'))).toBe(true);
    expect(
      seen.some((sql) => sql.includes('stamp_social_account_external_reference'))
    ).toBe(true);
  });

  it('issue failures throw instead of handing out dead links', async () => {
    const { issueConnectLinkCodes, hashConnectLinkCode } = await import(
      '../../src/lib/server/connect-link-codes'
    );
    const failing = {
      from: () => chain({ data: null, error: null }),
      rpc: async () => ({ data: null, error: { message: 'db down' } }),
    };
    await expect(
      issueConnectLinkCodes(failing as never, {
        workspaceId: WORKSPACE_ID,
        tenantSubdomain: 'acme',
        userId: USER_ID,
        platform: 'facebook',
        codes: [
          {
            code_hash: hashConnectLinkCode('x-code-1234567890'),
            external_reference: null,
            expected_fb_account_id: null,
            expected_display_name: null,
            expires_at: '2099-01-01T00:00:00.000Z',
          },
        ],
      })
    ).rejects.toThrow('Failed to issue connect link codes');

    const shortCount = {
      from: () => chain({ data: null, error: null }),
      rpc: async () => ({ data: [], error: null }),
    };
    await expect(
      issueConnectLinkCodes(shortCount as never, {
        workspaceId: WORKSPACE_ID,
        tenantSubdomain: 'acme',
        userId: USER_ID,
        platform: 'facebook',
        codes: [
          {
            code_hash: hashConnectLinkCode('x-code-1234567890'),
            external_reference: null,
            expected_fb_account_id: null,
            expected_display_name: null,
            expires_at: '2099-01-01T00:00:00.000Z',
          },
        ],
      })
    ).rejects.toThrow('expected 1 rows');
  });

  it('generation guard branches: invalid cookie 401, no app 422, no db 422', async () => {
    process.env.SESSION_SECRET = TEST_SECRET;
    process.env.TOKEN_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
    process.env.NEXT_PUBLIC_APP_URL = 'https://app.fbuploadpro.com';
    const fake = new FakeDb();
    await fake.init();
    vi.spyOn(authModule, 'getSupabaseAdminClient').mockReturnValue(
      fake.client as never
    );
    const token = await signSessionToken(
      {
        userId: USER_ID,
        email: 'alexander@gmail.com',
        name: 'Alex Acme',
        subdomain: 'acme',
        role: 'user',
        status: 'active',
      },
      TEST_SECRET
    );

    const invalid = await handleGenerateMagicLink(
      new NextRequest(
        'https://app.fbuploadpro.com/api/tenant/acme/accounts/magic-link',
        { method: 'POST', headers: { cookie: 'fbup_session=garbage' } }
      ),
      'acme',
      fake.client as never
    );
    expect(invalid.status).toBe(401);

    // Workspace unresolvable -> no Facebook app available -> 422.
    const noWorkspace = {
      from: (table: string) =>
        table === 'users'
          ? chain({
              data: {
                id: USER_ID,
                email: 'alexander@gmail.com',
                name: 'Alex Acme',
                role: 'user',
                status: 'active',
                password_updated_at: null,
              },
              error: null,
            })
          : chain({ data: null, error: null }),
      rpc: async () => ({ data: null, error: { message: 'nope' } }),
    };
    vi.spyOn(authModule, 'getSupabaseAdminClient').mockReturnValue(
      noWorkspace as never
    );
    const noApp = await handleGenerateMagicLink(
      new NextRequest(
        'https://app.fbuploadpro.com/api/tenant/acme/accounts/magic-link',
        { method: 'POST', headers: { cookie: `fbup_session=${token}` } }
      ),
      'acme',
      noWorkspace as never
    );
    expect(noApp.status).toBe(422);

    // No database client at all -> 422, never a minted link.
    vi.spyOn(authModule, 'getSupabaseAdminClient').mockReturnValue(null);
    const noDb = await handleGenerateMagicLink(
      new NextRequest(
        'https://app.fbuploadpro.com/api/tenant/acme/accounts/magic-link',
        { method: 'POST', headers: { cookie: `fbup_session=${token}` } }
      ),
      'acme'
    );
    // Session validation also needs the DB; either 401 or 422 is a
    // loud refusal — never 200 with a link.
    expect([401, 422]).toContain(noDb.status);
  });

  it('reference connect with no persisted account row fails as save error', async () => {
    process.env.SESSION_SECRET = TEST_SECRET;
    process.env.TOKEN_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
    vi.spyOn(authModule, 'getSupabaseAdminClient').mockReturnValue(null);
    const { completeFacebookOAuthConnect } = await import(
      '../../src/lib/server/facebook-oauth-callback'
    );
    const now = Math.floor(Date.now() / 1000);
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: 'short', token_type: 'bearer' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          access_token: 'long',
          token_type: 'bearer',
          expires_in: 5184000,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 'fb_a', name: 'A' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: BYOC_SCOPES.map((permission) => ({
            permission,
            status: 'granted',
          })),
        }),
      }) as never;

    const res = await completeFacebookOAuthConnect({
      request: new NextRequest(
        'https://acme.fbuploadpro.com/api/auth/facebook/callback?code=x'
      ),
      db: {} as never,
      statePayload: {
        tenantSubdomain: 'acme',
        userId: USER_ID,
        nonce: 'test_nonce_12345678',
        iat: now,
        exp: now + 600,
        isMagic: true,
        externalReference: '143',
      },
      destinationUrl: new URL('https://acme.fbuploadpro.com/accounts'),
      code: 'mock_code',
      workspaceId: WORKSPACE_ID,
      appId: 'fb_app_id_123',
      appSecret: 'fb_app_secret_456',
      redirectUri: 'https://acme.fbuploadpro.com/api/auth/facebook/callback',
      requiredScopes: BYOC_SCOPES as never,
      env: {
        sessionSecret: TEST_SECRET,
        encryptionKey: TEST_ENCRYPTION_KEY,
        appUrl: 'https://app.fbuploadpro.com',
        rootDomain: 'fbuploadpro.com',
        redirectUri: 'https://app.fbuploadpro.com/api/auth/facebook/callback',
      },
    });
    expect(res.headers.get('location')).toContain('reason=account_save_failed');
  });
});
