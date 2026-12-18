import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import {
  encryptToken,
  signMagicLinkToken,
  signOAuthState,
  signSessionToken,
  verifyOAuthState,
} from '@fbuploadpro/contracts';
import { POST as generateMagicLink, handleGenerateMagicLink } from '../../src/app/api/tenant/[subdomain]/accounts/magic-link/route';
import { GET as forwardMagicLink } from '../../src/app/connect/facebook/route';
import { handleFacebookCallback } from '../../src/app/api/auth/facebook/callback/route';
import * as authModule from '@/lib/auth/clients';
import type { DatabaseClient } from '@fbuploadpro/contracts';

const TEST_SECRET = 'super-secret-session-signing-key-minimum-32-chars-long';
const TEST_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

describe('Magic Link Facebook Connection Endpoints (Spec 027)', () => {
  const userId = '11111111-1111-4111-a111-111111111111';
  let validSessionCookie: string;
  let validEncryptedFbAppSecret: string;

  beforeEach(async () => {
    process.env.SESSION_SECRET = TEST_SECRET;
    process.env.TOKEN_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
    process.env.FACEBOOK_APP_ID = 'fb_app_id_123';
    process.env.FACEBOOK_APP_SECRET = 'fb_app_secret_456';
    process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';

    validEncryptedFbAppSecret = await encryptToken('fb_app_secret_456', TEST_ENCRYPTION_KEY);

    const defaultMockSupabase = {
      from: vi.fn((table: string) => {
        if (table === 'workspaces') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockImplementation((col: string, val: string) => {
              if (col === 'subdomain' && val === 'no-creds') {
                return {
                  eq: vi.fn().mockReturnThis(),
                  maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                };
              }
              return {
                eq: vi.fn().mockReturnThis(),
                maybeSingle: vi.fn().mockResolvedValue({
                  data: { id: 'workspace_acme_123', subdomain: val },
                  error: null,
                }),
              };
            }),
            maybeSingle: vi.fn().mockResolvedValue({
              data: { id: 'workspace_acme_123' },
              error: null,
            }),
          };
        }
        if (table === 'users') {
          // Audit S1: live session validation looks the user up
          // before any tenant work, so the mock must return an
          // active user or every authenticated call 401s.
          return {
            select: vi.fn().mockReturnThis(),
            or: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: {
                  id: userId,
                  email: 'alexander@gmail.com',
                  name: 'Alex Acme',
                  role: 'user',
                  status: 'active',
                  password_updated_at: null,
                },
                error: null,
              }),
            }),
          };
        }
        if (table === 'platform_credentials') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                client_id: 'fb_app_id_123',
                encrypted_client_secret: validEncryptedFbAppSecret,
              },
              error: null,
            }),
          };
        }
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
        };
      }),
      // Spec 326: generation stores the short code through the
      // issue RPC; the stamp RPC runs after a reference connect.
      rpc: vi.fn(async (fn: string, args: any) => {
        if (fn === 'issue_connect_link_codes') {
          return {
            data: (args.p_codes as any[]).map((code, index) => ({
              id: `00000000-0000-4000-8000-00000000000${index}`,
              external_reference: code.external_reference,
              revoked_count: 0,
            })),
            error: null,
          };
        }
        if (fn === 'stamp_social_account_external_reference') {
          return { data: true, error: null };
        }
        return { data: null, error: { message: `unknown rpc ${fn}` } };
      }),
    };
    vi.spyOn(authModule, 'getSupabaseAdminClient').mockReturnValue(defaultMockSupabase as any);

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

  describe('POST /api/tenant/[subdomain]/accounts/magic-link', () => {
    it('returns 401 when unauthenticated', async () => {
      const req = new NextRequest(
        'http://localhost:3000/api/tenant/acme/accounts/magic-link',
        { method: 'POST' }
      );
      const res = await generateMagicLink(req, {
        params: Promise.resolve({ subdomain: 'acme' }),
      });

      expect(res.status).toBe(401);
    });

    it('returns 403 on tenant subdomain mismatch', async () => {
      const req = new NextRequest(
        'http://localhost:3000/api/tenant/other-tenant/accounts/magic-link',
        {
          method: 'POST',
          headers: { cookie: validSessionCookie },
        }
      );
      const res = await generateMagicLink(req, {
        params: Promise.resolve({ subdomain: 'other-tenant' }),
      });

      expect(res.status).toBe(403);
    });

    it('generates 15-minute signed magic link url on valid session', async () => {
      const req = new NextRequest(
        'http://localhost:3000/api/tenant/acme/accounts/magic-link',
        {
          method: 'POST',
          headers: { cookie: validSessionCookie },
        }
      );
      const res = await generateMagicLink(req, {
        params: Promise.resolve({ subdomain: 'acme' }),
      });

      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.success).toBe(true);
      expect(data.magicUrl).toContain('http://localhost:3000/connect/facebook?token=');
      // Spec 326: the whole URL fits ixBrowser's 255-char platform
      // link cap with room to spare (the signed token was ~324).
      expect(data.magicUrl.length).toBeLessThanOrEqual(255);
      expect(data.expiresInSeconds).toBe(900);
      expect(data.expiresAt).toBeDefined();
    });

    it('returns 400 on a malformed hints body instead of silently dropping the hints (N5)', async () => {
      const req = new NextRequest(
        'http://localhost:3000/api/tenant/acme/accounts/magic-link',
        {
          method: 'POST',
          headers: {
            cookie: validSessionCookie,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ expectedFbAccountId: 12345 }),
        }
      );
      const res = await generateMagicLink(req, {
        params: Promise.resolve({ subdomain: 'acme' }),
      });

      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toContain('expectedFbAccountId');
    });

    it('does not double-slash the magic URL when the app URL has a trailing slash (N5)', async () => {
      process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000/';
      try {
        const req = new NextRequest(
          'http://localhost:3000/api/tenant/acme/accounts/magic-link',
          {
            method: 'POST',
            headers: { cookie: validSessionCookie },
          }
        );
        const res = await generateMagicLink(req, {
          params: Promise.resolve({ subdomain: 'acme' }),
        });

        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.magicUrl).toContain('http://localhost:3000/connect/facebook?token=');
        expect(data.magicUrl).not.toContain('localhost:3000//connect');
      } finally {
        process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
      }
    });

    it('builds the magic link on the white-label app host, not NEXT_PUBLIC_APP_URL (spec 208)', async () => {
      // The trap: the deployment-wide app URL is our app host. The
      // old code minted `https://app.fbuploadpro.com/connect/...`
      // here and the whole connect ran on fbuploadpro.com — this
      // test fails on that code.
      process.env.NEXT_PUBLIC_APP_URL = 'https://app.fbuploadpro.com';
      try {
        const req = new NextRequest(
          'https://sajidali.sajidaliai.online/api/tenant/acme/accounts/magic-link',
          {
            method: 'POST',
            headers: {
              cookie: validSessionCookie,
              // NextRequest carries no Host header unless given one:
              // this is what makes the request arrive on the
              // white-label tenant host.
              host: 'sajidali.sajidaliai.online',
            },
          }
        );
        const res = await generateMagicLink(req, {
          params: Promise.resolve({ subdomain: 'acme' }),
        });

        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.magicUrl).toContain(
          'https://app.sajidaliai.online/connect/facebook?token='
        );
        expect(data.magicUrl).not.toContain('fbuploadpro.com');
      } finally {
        process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
      }
    });

    it('fails loud in production when the app URL is unset instead of minting a localhost magic link (P1-7)', async () => {
      const prevAppUrl = process.env.NEXT_PUBLIC_APP_URL;
      delete process.env.NEXT_PUBLIC_APP_URL;
      // NODE_ENV is read-only in the Node types, so stub it through
      // vitest instead of assigning to process.env directly.
      // The handler (not the POST export) is called directly here:
      // the POST wrapper's production rate limiter fails closed
      // without Redis, which would 429 before the handler runs.
      vi.stubEnv('NODE_ENV', 'production');
      try {
        const req = new NextRequest(
          'http://localhost:3000/api/tenant/acme/accounts/magic-link',
          {
            method: 'POST',
            headers: { cookie: validSessionCookie },
          }
        );
        const res = await handleGenerateMagicLink(req, 'acme');

        expect(res.status).toBe(500);
        const data = await res.json();
        expect(data.error).toBe('APP_URL_NOT_CONFIGURED');
        expect(data.magicUrl).toBeUndefined();
      } finally {
        if (prevAppUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
        else process.env.NEXT_PUBLIC_APP_URL = prevAppUrl;
        vi.unstubAllEnvs();
      }
    });
  });

  describe('GET /connect/facebook (Magic Link Forwarder)', () => {
    it('redirects to error page when token is missing', async () => {
      const req = new NextRequest('http://localhost:3000/connect/facebook');
      const res = await forwardMagicLink(req);

      expect(res.status).toBe(307);
      expect(res.headers.get('location')).toBe(
        'http://localhost:3000/connect/facebook/error?reason=missing_token'
      );
    });

    it('redirects to error page when token is invalid or expired', async () => {
      const req = new NextRequest(
        'http://localhost:3000/connect/facebook?token=invalid.token.signature'
      );
      const res = await forwardMagicLink(req);

      expect(res.status).toBe(307);
      expect(res.headers.get('location')).toBe(
        'http://localhost:3000/connect/facebook/error?reason=expired_or_invalid'
      );
    });

    it('redirects to Facebook OAuth dialog with isMagic=true in signed state', async () => {
      const now = Math.floor(Date.now() / 1000);
      const magicToken = await signMagicLinkToken(
        {
          tenantSubdomain: 'acme',
          userId,
          nonce: 'test_nonce_12345678',
          iat: now,
          exp: now + 900,
        },
        TEST_SECRET
      );

      const req = new NextRequest(
        `http://localhost:3000/connect/facebook?token=${magicToken}`
      );
      const res = await forwardMagicLink(req);

      expect(res.status).toBe(307);
      const location = res.headers.get('location');
      expect(location).toBeDefined();

      const url = new URL(location!);
      expect(url.origin).toBe('https://www.facebook.com');
      expect(url.pathname).toBe('/v26.0/dialog/oauth');

      const state = url.searchParams.get('state');
      expect(state).toBeDefined();

      const statePayload = await verifyOAuthState(state!, TEST_SECRET);
      expect(statePayload.tenantSubdomain).toBe('acme');
      expect(statePayload.userId).toBe(userId);
      expect(statePayload.isMagic).toBe(true);
    });

    it('builds the OAuth redirect URI on the white-label tenant host when the magic link is opened there (spec 208)', async () => {
      // Brand agreement, middle leg: the magic link is displayed on
      // the white-label app host, so the Facebook authorize call
      // must come back to the white-label tenant host — not to a
      // fbuploadpro.com callback the student never registered.
      const now = Math.floor(Date.now() / 1000);
      const magicToken = await signMagicLinkToken(
        {
          tenantSubdomain: 'sajidali',
          userId,
          nonce: 'test_nonce_wl_12345678',
          iat: now,
          exp: now + 900,
        },
        TEST_SECRET
      );

      const req = new NextRequest(
        `https://app.sajidaliai.online/connect/facebook?token=${magicToken}`,
        { headers: { host: 'app.sajidaliai.online' } }
      );
      const res = await forwardMagicLink(req);

      expect(res.status).toBe(307);
      const url = new URL(res.headers.get('location')!);
      expect(url.origin).toBe('https://www.facebook.com');
      expect(url.searchParams.get('redirect_uri')).toBe(
        'https://sajidali.sajidaliai.online/api/auth/facebook/callback'
      );
    });

    it('resolves workspace BYOC app_id if configured in platform_credentials', async () => {
      const now = Math.floor(Date.now() / 1000);
      const magicToken = await signMagicLinkToken(
        {
          tenantSubdomain: 'custom-agency',
          userId,
          nonce: 'test_nonce_byoc_123',
          iat: now,
          exp: now + 900,
        },
        TEST_SECRET
      );

      const authModule = await import('../../src/lib/auth/clients');
      const mockSupabase = {
        from: vi.fn((table: string) => {
          if (table === 'workspaces') {
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn().mockResolvedValue({
                data: { id: 'workspace-custom-agency-id' },
                error: null,
              }),
            };
          }
          if (table === 'platform_credentials') {
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn().mockResolvedValue({
                data: {
                  client_id: 'byoc_custom_fb_app_999',
                  encrypted_client_secret: validEncryptedFbAppSecret,
                },
                error: null,
              }),
            };
          }
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
          };
        }),
      };
      const spy = vi.spyOn(authModule, 'getSupabaseAdminClient').mockReturnValue(mockSupabase as any);

      const req = new NextRequest(
        `http://localhost:3000/connect/facebook?token=${magicToken}`
      );
      const res = await forwardMagicLink(req);

      expect(res.status).toBe(307);
      const location = res.headers.get('location');
      expect(location).toBeDefined();

      const url = new URL(location!);
      expect(url.searchParams.get('client_id')).toBe('byoc_custom_fb_app_999');

      spy.mockRestore();
    });

    it('redirects to error page if neither BYOC nor the global app is configured', async () => {
      const savedAppId = process.env.FACEBOOK_APP_ID;
      const savedAppSecret = process.env.FACEBOOK_APP_SECRET;
      delete process.env.FACEBOOK_APP_ID;
      delete process.env.FACEBOOK_APP_SECRET;

      const now = Math.floor(Date.now() / 1000);
      const magicToken = await signMagicLinkToken(
        {
          tenantSubdomain: 'no-creds',
          userId,
          nonce: 'test_nonce_no_creds_123',
          iat: now,
          exp: now + 900,
        },
        TEST_SECRET
      );

      const req = new NextRequest(
        `http://localhost:3000/connect/facebook?token=${magicToken}`
      );
      const res = await forwardMagicLink(req);

      expect(res.status).toBe(307);
      expect(res.headers.get('location')).toBe(
        'http://localhost:3000/connect/facebook/error?reason=app_not_configured'
      );

      process.env.FACEBOOK_APP_ID = savedAppId;
      process.env.FACEBOOK_APP_SECRET = savedAppSecret;
    });

    it('uses the global app via the bridge when no BYOC row exists (spec 313)', async () => {
      const now = Math.floor(Date.now() / 1000);
      const magicToken = await signMagicLinkToken(
        {
          tenantSubdomain: 'global-only',
          userId,
          nonce: 'test_nonce_global_123',
          iat: now,
          exp: now + 900,
        },
        TEST_SECRET
      );

      const authModule = await import('../../src/lib/auth/clients');
      const mockSupabase = {
        from: vi.fn((table: string) => {
          if (table === 'workspaces') {
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn().mockResolvedValue({
                data: { id: 'workspace-global-only-id' },
                error: null,
              }),
            };
          }
          if (table === 'platform_credentials') {
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
            };
          }
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
          };
        }),
      };
      const spy = vi.spyOn(authModule, 'getSupabaseAdminClient').mockReturnValue(mockSupabase as any);

      const req = new NextRequest(
        `http://localhost:3000/connect/facebook?token=${magicToken}`
      );
      const res = await forwardMagicLink(req);

      expect(res.status).toBe(307);
      const location = res.headers.get('location');
      expect(location).toBeDefined();

      const url = new URL(location!);
      expect(url.origin).toBe('https://www.facebook.com');
      // Global app from env, Vinsmoke callback, prefixed state, 8 scopes.
      expect(url.searchParams.get('client_id')).toBe('fb_app_id_123');
      expect(url.searchParams.get('redirect_uri')).toBe(
        'https://app.vinsmokemedia.online/integrations/social/facebook'
      );
      expect(url.searchParams.get('state')).toMatch(/^fbuploadpro:/);
      expect(url.searchParams.get('scope')).toBe(
        'pages_show_list,pages_read_engagement,pages_manage_posts,pages_manage_engagement,business_management,read_insights,public_profile,pages_read_user_content'
      );

      spy.mockRestore();
    });

    it('uses the sajidaliai: marker on a white-label host (spec 313)', async () => {
      const now = Math.floor(Date.now() / 1000);
      const magicToken = await signMagicLinkToken(
        {
          tenantSubdomain: 'global-only',
          userId,
          nonce: 'test_nonce_global_wl_123',
          iat: now,
          exp: now + 900,
        },
        TEST_SECRET
      );

      const authModule = await import('../../src/lib/auth/clients');
      const mockSupabase = {
        from: vi.fn((table: string) => {
          if (table === 'workspaces') {
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn().mockResolvedValue({
                data: { id: 'workspace-global-only-id' },
                error: null,
              }),
            };
          }
          if (table === 'platform_credentials') {
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
            };
          }
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
          };
        }),
      };
      const spy = vi.spyOn(authModule, 'getSupabaseAdminClient').mockReturnValue(mockSupabase as any);

      const req = new NextRequest(
        `https://app.sajidaliai.online/connect/facebook?token=${magicToken}`,
        // Host header passed explicitly (see the direct-initiator
        // white-label test): `new NextRequest(url)` does not
        // synthesise it in the test env.
        { headers: { host: 'app.sajidaliai.online' } }
      );
      const res = await forwardMagicLink(req);

      expect(res.status).toBe(307);
      const location = res.headers.get('location');
      expect(location).toBeDefined();

      const url = new URL(location!);
      expect(url.origin).toBe('https://www.facebook.com');
      expect(url.searchParams.get('client_id')).toBe('fb_app_id_123');
      expect(url.searchParams.get('redirect_uri')).toBe(
        'https://app.vinsmokemedia.online/integrations/social/facebook'
      );
      expect(url.searchParams.get('state')).toMatch(/^sajidaliai:/);
      expect(url.searchParams.get('scope')).toBe(
        'pages_show_list,pages_read_engagement,pages_manage_posts,pages_manage_engagement,business_management,read_insights,public_profile,pages_read_user_content'
      );

      spy.mockRestore();
    });
  });

  describe('OAuth Callback with isMagic Flag', () => {
    it('redirects to /connect/facebook/success when isMagic is true', async () => {
      const now = Math.floor(Date.now() / 1000);
      const state = await signOAuthState(
        {
          tenantSubdomain: 'acme',
          userId,
          nonce: 'test_nonce_12345678',
          iat: now,
          exp: now + 600,
          isMagic: true,
        },
        TEST_SECRET
      );

      // Mock Graph API token exchange
      global.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            access_token: 'mock_short_token_123',
            token_type: 'bearer',
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            access_token: 'mock_long_token_456',
            token_type: 'bearer',
            expires_in: 5184000,
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            id: 'fb_user_magic_999',
            name: 'Magic User',
            gender: 'female',
            link: 'https://facebook.com/magicuser',
            picture: {
              data: {
                url: 'https://graph.facebook.com/v26.0/magic/picture',
              },
            },
          }),
        });

      const mockDb: DatabaseClient = {
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('FROM workspaces')) {
            return Promise.resolve([{ id: 'workspace_acme_123' }]);
          }
          if (sql.includes('FROM platform_credentials')) {
            return Promise.resolve([
              {
                client_id: 'fb_app_id_123',
                encrypted_client_secret: validEncryptedFbAppSecret,
              },
            ]);
          }
          return Promise.resolve([{ id: 'mock-account-uuid' }]);
        }),
      } as unknown as DatabaseClient;

      const req = new NextRequest(
        `http://localhost:3000/api/auth/facebook/callback?code=mock_code&state=${state}`
      );
      const res = await handleFacebookCallback(req, mockDb);

      expect(res.status).toBe(307);
      // Option B dialogue: the fresh magic redirect now carries the
      // account name so the success page can confirm "[Name] connected".
      expect(res.headers.get('location')).toBe(
        'http://localhost:3000/connect/facebook/success?accountName=Magic+User'
      );
    });
  });

  // Magic-link host fix: the callback runs on the workspace-subdomain
  // host, but the connect pages only exist on the app host. Every
  // magic redirect out of the callback must therefore land on the app
  // host, or the magic browser (which holds no fbup_session) is sent
  // to /login by the tenant login gate despite the account having
  // just connected.
  describe('OAuth callback on a tenant host redirects magic flows to the app host', () => {
    beforeEach(() => {
      process.env.NEXT_PUBLIC_ROOT_DOMAIN = 'fbuploadpro.com';
      process.env.NEXT_PUBLIC_APP_URL = 'https://app.fbuploadpro.com';
    });

    afterEach(() => {
      delete process.env.NEXT_PUBLIC_ROOT_DOMAIN;
      process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
    });

    const signMagicState = async () =>
      signOAuthState(
        {
          tenantSubdomain: 'acme',
          userId,
          nonce: 'tenant_host_magic_nonce_1234',
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 600,
          isMagic: true,
        },
        TEST_SECRET
      );

    const mockGraphSuccess = () => {
      global.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            access_token: 'mock_short_token',
            token_type: 'bearer',
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            access_token: 'mock_long_token',
            token_type: 'bearer',
            expires_in: 5184000,
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            id: 'fb_user_magic_999',
            name: 'Magic User',
            gender: 'female',
            link: 'https://facebook.com/magicuser',
            picture: {
              data: {
                url: 'https://graph.facebook.com/v26.0/magic/picture',
              },
            },
          }),
        });
    };

    const mockDbFor = (alreadyExisted: boolean): DatabaseClient =>
      ({
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('FROM workspaces')) {
            return Promise.resolve([{ id: 'workspace_acme_123' }]);
          }
          if (sql.includes('FROM platform_credentials')) {
            return Promise.resolve([
              {
                client_id: 'fb_app_id_123',
                encrypted_client_secret: validEncryptedFbAppSecret,
              },
            ]);
          }
          if (sql.includes('SELECT id, status FROM social_accounts')) {
            return Promise.resolve(
              alreadyExisted ? [{ id: 'existing_acct', status: 'active' }] : []
            );
          }
          return Promise.resolve([{ id: 'mock-account-uuid' }]);
        }),
      }) as unknown as DatabaseClient;

    const tenantCallbackUrl = (query: string) =>
      `https://acme.fbuploadpro.com/api/auth/facebook/callback?${query}`;

    it('redirects a fresh magic success to the app host, not the tenant host', async () => {
      const state = await signMagicState();
      mockGraphSuccess();
      const req = new NextRequest(
        tenantCallbackUrl(`code=mock_code&state=${state}`)
      );
      const res = await handleFacebookCallback(req, mockDbFor(false));

      expect(res.status).toBe(307);
      // Option B dialogue: fresh magic redirect also carries the name
      // for the "[Name] connected" success page.
      expect(res.headers.get('location')).toBe(
        'https://app.fbuploadpro.com/connect/facebook/success?accountName=Magic+User'
      );
    });

    it('redirects an already-connected magic success to the app host with already_connected=1', async () => {
      const state = await signMagicState();
      mockGraphSuccess();
      const req = new NextRequest(
        tenantCallbackUrl(`code=mock_code&state=${state}`)
      );
      const res = await handleFacebookCallback(req, mockDbFor(true));

      expect(res.status).toBe(307);
      const location = new URL(res.headers.get('location')!);
      expect(location.origin).toBe('https://app.fbuploadpro.com');
      expect(location.pathname).toBe('/connect/facebook/success');
      expect(location.searchParams.get('already_connected')).toBe('1');
      expect(location.searchParams.get('accountName')).toBe('Magic User');
    });

    it('redirects a magic cancellation to the app-host error page', async () => {
      const state = await signMagicState();
      const req = new NextRequest(
        tenantCallbackUrl(
          `error=access_denied&error_description=User+denied&state=${state}`
        )
      );
      const res = await handleFacebookCallback(req, mockDbFor(false));

      expect(res.status).toBe(307);
      expect(res.headers.get('location')).toBe(
        'https://app.fbuploadpro.com/connect/facebook/error?reason=cancelled'
      );
    });

    it('redirects a magic token-exchange failure to the app-host error page', async () => {
      const state = await signMagicState();
      global.fetch = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { message: 'Invalid verification code' } }),
          { status: 400 }
        )
      );
      const req = new NextRequest(
        tenantCallbackUrl(`code=bad_code&state=${state}`)
      );
      const res = await handleFacebookCallback(req, mockDbFor(false));

      expect(res.status).toBe(307);
      expect(res.headers.get('location')).toBe(
        'https://app.fbuploadpro.com/connect/facebook/error?reason=oauth_failed'
      );
    });

    it('redirects a magic credentials failure to the app-host error page', async () => {
      const state = await signMagicState();
      const noWorkspaceDb = {
        query: vi.fn().mockResolvedValue([]),
      } as unknown as DatabaseClient;
      const req = new NextRequest(
        tenantCallbackUrl(`code=mock_code&state=${state}`)
      );
      const res = await handleFacebookCallback(req, noWorkspaceDb);

      expect(res.status).toBe(307);
      expect(res.headers.get('location')).toBe(
        'https://app.fbuploadpro.com/connect/facebook/error?reason=credentials_required'
      );
    });

    it('redirects a magic internal error to the app-host error page', async () => {
      const state = await signMagicState();
      global.fetch = vi.fn().mockRejectedValue(new Error('graph down'));
      const req = new NextRequest(
        tenantCallbackUrl(`code=mock_code&state=${state}`)
      );
      const res = await handleFacebookCallback(req, mockDbFor(false));

      expect(res.status).toBe(307);
      expect(res.headers.get('location')).toBe(
        'https://app.fbuploadpro.com/connect/facebook/error?reason=internal_oauth_error'
      );
    });
  });

  describe('OAuth callback on a white-label tenant host redirects magic flows to the white-label app host (spec 208)', () => {
    beforeEach(() => {
      process.env.NEXT_PUBLIC_ROOT_DOMAIN = 'sajidaliai.online';
      // The trap: the deployment-wide app URL is our app host.
      process.env.NEXT_PUBLIC_APP_URL = 'https://app.fbuploadpro.com';
    });

    afterEach(() => {
      delete process.env.NEXT_PUBLIC_ROOT_DOMAIN;
      process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
    });

    const signMagicState = async () =>
      signOAuthState(
        {
          tenantSubdomain: 'sajidali',
          userId,
          nonce: 'wl_magic_nonce_1234',
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 600,
          isMagic: true,
        },
        TEST_SECRET
      );

    const mockGraphSuccess = () => {
      global.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            access_token: 'mock_short_token',
            token_type: 'bearer',
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            access_token: 'mock_long_token',
            token_type: 'bearer',
            expires_in: 5184000,
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            id: 'fb_user_magic_999',
            name: 'Magic User',
            gender: 'female',
            link: 'https://facebook.com/magicuser',
            picture: {
              data: {
                url: 'https://graph.facebook.com/v26.0/magic/picture',
              },
            },
          }),
        });
    };

    const mockDbFor = (alreadyExisted: boolean): DatabaseClient =>
      ({
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('FROM workspaces')) {
            return Promise.resolve([{ id: 'workspace_sajidali_123' }]);
          }
          if (sql.includes('FROM platform_credentials')) {
            return Promise.resolve([
              {
                client_id: 'fb_app_id_123',
                encrypted_client_secret: validEncryptedFbAppSecret,
              },
            ]);
          }
          if (sql.includes('SELECT id, status FROM social_accounts')) {
            return Promise.resolve(
              alreadyExisted ? [{ id: 'existing_acct', status: 'active' }] : []
            );
          }
          return Promise.resolve([{ id: 'mock-account-uuid' }]);
        }),
      }) as unknown as DatabaseClient;

    const tenantCallbackUrl = (query: string) =>
      `https://sajidali.sajidaliai.online/api/auth/facebook/callback?${query}`;

    it('redirects a fresh magic success to the white-label app host, not fbuploadpro.com', async () => {
      const state = await signMagicState();
      mockGraphSuccess();
      const req = new NextRequest(
        tenantCallbackUrl(`code=mock_code&state=${state}`),
        { headers: { host: 'sajidali.sajidaliai.online' } }
      );
      const res = await handleFacebookCallback(req, mockDbFor(false));

      expect(res.status).toBe(307);
      // Brand agreement, last leg: the displayed magic URL was on
      // app.sajidaliai.online, the OAuth redirect URI on
      // sajidali.sajidaliai.online — and the success page lands on
      // the same app host the link came from.
      expect(res.headers.get('location')).toBe(
        'https://app.sajidaliai.online/connect/facebook/success?accountName=Magic+User'
      );
    });

    it('redirects a magic cancellation to the white-label app-host error page', async () => {
      const state = await signMagicState();
      const req = new NextRequest(
        tenantCallbackUrl(
          `error=access_denied&error_description=User+denied&state=${state}`
        ),
        { headers: { host: 'sajidali.sajidaliai.online' } }
      );
      const res = await handleFacebookCallback(req, mockDbFor(false));

      expect(res.status).toBe(307);
      expect(res.headers.get('location')).toBe(
        'https://app.sajidaliai.online/connect/facebook/error?reason=cancelled'
      );
    });
  });
});
