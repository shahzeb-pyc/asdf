/**
 * Central callback for the global-app bridge (spec 313).
 *
 * The Vinsmoke forwarder redirects to
 * /api/auth/facebook/vinsmoke-callback with `code` + a
 * `fbuploadpro:`-prefixed signed state. This route strips the prefix,
 * verifies the signature, exchanges the code with the global app
 * secret from env, gates on the global seven scopes, and runs the
 * shared post-token completion. Negative controls: a missing prefix,
 * a tampered state, a wrong redirect URI, and a missing global app
 * must all fail without saving anything.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import {
  decryptToken,
  encryptToken,
  signOAuthState,
  signSessionToken,
} from '@fbuploadpro/contracts';
import { handleVinsmokeCallback } from '../../src/app/api/auth/facebook/vinsmoke-callback/route';
import { handleFacebookCallback } from '../../src/app/api/auth/facebook/callback/route';

const TEST_SECRET = 'super-secret-session-signing-key-minimum-32-chars-long';
const TEST_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const VINSMOKE_CALLBACK_URL =
  'https://app.vinsmokemedia.online/integrations/social/facebook';

const ALL_SEVEN_GRANTED = [
  { permission: 'pages_show_list', status: 'granted' },
  { permission: 'pages_read_engagement', status: 'granted' },
  { permission: 'pages_manage_posts', status: 'granted' },
  { permission: 'pages_manage_engagement', status: 'granted' },
  { permission: 'business_management', status: 'granted' },
  { permission: 'read_insights', status: 'granted' },
  { permission: 'pages_read_user_content', status: 'granted' },
];

describe('Facebook Vinsmoke central callback (spec 313)', () => {
  const userId = '11111111-1111-4111-a111-111111111111';
  let validSessionCookie: string;

  beforeEach(async () => {
    process.env.SESSION_SECRET = TEST_SECRET;
    process.env.TOKEN_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
    process.env.FACEBOOK_APP_ID = 'fb_app_id_123';
    process.env.FACEBOOK_APP_SECRET = 'fb_app_secret_456';
    process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
    delete process.env.NEXT_PUBLIC_ROOT_DOMAIN;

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

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function bridgeState(
    overrides: Record<string, unknown> = {},
    prefix = 'fbuploadpro:'
  ) {
    const now = Math.floor(Date.now() / 1000);
    const signed = await signOAuthState(
      {
        tenantSubdomain: 'acme',
        userId,
        nonce: 'bridge_nonce_1234567890',
        iat: now,
        exp: now + 600,
        redirectUri: VINSMOKE_CALLBACK_URL,
        ...overrides,
      },
      TEST_SECRET
    );
    return `${prefix}${signed}`;
  }

  function mockGraphSuccess(
    permissions: Array<{ permission: string; status: string }> = ALL_SEVEN_GRANTED,
    profile: Record<string, unknown> = { id: 'fb_user_10928374', name: 'Alex Professional' }
  ) {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: 'short_lived_token_abc',
            token_type: 'bearer',
            expires_in: 7200,
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: 'long_lived_token_xyz_60_days',
            token_type: 'bearer',
            expires_in: 5184000,
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(profile), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: permissions }), { status: 200 })
      );
    global.fetch = fetchMock;
    return fetchMock;
  }

  function makeSupabaseMock(options: {
    existingAccount?: { id: string; status: string; metadata?: Record<string, unknown> } | null;
  } = {}) {
    let upsertCalls = 0;
    let upsertPayload: Record<string, unknown> | null = null;
    const fromCalls: string[] = [];
    let currentTable = '';
    const client = {
      from: (table: string) => {
        fromCalls.push(table);
        currentTable = table;
        const builder: Record<string, (...args: unknown[]) => unknown> = {};
        builder.select = () => builder;
        builder.eq = () => builder;
        builder.upsert = (payload: unknown) => {
          upsertCalls += 1;
          upsertPayload = payload as Record<string, unknown>;
          return builder;
        };
        builder.update = () => builder;
        builder.maybeSingle = async () => {
          if (currentTable === 'workspaces') {
            return { data: { id: 'ws_123' }, error: null };
          }
          if (currentTable === 'social_accounts') {
            return { data: options.existingAccount ?? null, error: null };
          }
          return { data: null, error: null };
        };
        builder.single = async () => ({ data: { id: 'acc_123' }, error: null });
        return builder;
      },
    };
    return {
      client: client as unknown as Parameters<typeof handleVinsmokeCallback>[1],
      fromCalls,
      get upsertCalls() {
        return upsertCalls;
      },
      get upsertPayload() {
        return upsertPayload;
      },
    };
  }

  it('exchanges the code with the global app and the Vinsmoke redirect URI, then saves the account', async () => {
    const fetchMock = mockGraphSuccess();
    const mock = makeSupabaseMock();
    const state = await bridgeState();
    const req = new NextRequest(
      `http://localhost:3000/api/auth/facebook/vinsmoke-callback?code=bridge_code_123&state=${encodeURIComponent(state)}`,
      { headers: { cookie: validSessionCookie } }
    );

    const res = await handleVinsmokeCallback(req, mock.client);
    expect(res.status).toBe(307);
    const location = res.headers.get('location')!;
    expect(location).toBe(
      'http://localhost:3000/tenant/acme/accounts?connected=1&accountName=Alex+Professional'
    );
    expect(mock.upsertCalls).toBe(1);

    // The exchange used the global app id and the Vinsmoke callback
    // URI — byte for byte — not a rebuilt subdomain URI. The
    // exchange is a POST to the Graph URL with the credentials as
    // query params (the original shape), so assert on the URL.
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const exchangeUrl = new URL(String(fetchMock.mock.calls[0][0]));
    expect(exchangeUrl.searchParams.get('client_id')).toBe('fb_app_id_123');
    expect(exchangeUrl.searchParams.get('redirect_uri')).toBe(
      'https://app.vinsmokemedia.online/integrations/social/facebook'
    );
    expect(exchangeUrl.searchParams.get('code')).toBe('bridge_code_123');
  });

  it('saves an id-only /me profile with the Facebook id as the display name (spec 317)', async () => {
    // Without public_profile /me returns only the id — no name,
    // picture, gender, or link — and the permissions list carries no
    // public_profile entry either. The connect must still complete:
    // display_name falls back to the id and avatar_url stays null.
    const fetchMock = mockGraphSuccess(ALL_SEVEN_GRANTED, { id: 'fb_user_10928374' });
    const mock = makeSupabaseMock();
    const state = await bridgeState();
    const req = new NextRequest(
      `http://localhost:3000/api/auth/facebook/vinsmoke-callback?code=bridge_code_123&state=${encodeURIComponent(state)}`,
      { headers: { cookie: validSessionCookie } }
    );

    const res = await handleVinsmokeCallback(req, mock.client);
    expect(res.status).toBe(307);
    const location = res.headers.get('location')!;
    expect(location).toBe(
      'http://localhost:3000/tenant/acme/accounts?connected=1&accountName=fb_user_10928374'
    );
    expect(mock.upsertCalls).toBe(1);
    expect(mock.upsertPayload?.display_name).toBe('fb_user_10928374');
    expect(mock.upsertPayload?.external_account_id).toBe('fb_user_10928374');
    expect(mock.upsertPayload?.avatar_url).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('gates on the global seven: a BYOC-six permission list is rejected', async () => {
    mockGraphSuccess(
      ALL_SEVEN_GRANTED.filter(
        (entry) => entry.permission !== 'pages_read_user_content'
      )
    );
    const mock = makeSupabaseMock();
    const state = await bridgeState();
    const req = new NextRequest(
      `http://localhost:3000/api/auth/facebook/vinsmoke-callback?code=bridge_code_123&state=${encodeURIComponent(state)}`,
      { headers: { cookie: validSessionCookie } }
    );

    const res = await handleVinsmokeCallback(req, mock.client);
    expect(res.status).toBe(307);
    const location = res.headers.get('location')!;
    expect(location).toContain('/tenant/acme/accounts?error=scope_rejected');
    expect(location).toContain('missing=pages_read_user_content');
    // Nothing was saved on a scope rejection.
    expect(mock.upsertCalls).toBe(0);
  });

  it('fails cleanly with credentials_required when the global app is not configured, without exchanging anything', async () => {
    delete process.env.FACEBOOK_APP_ID;
    delete process.env.FACEBOOK_APP_SECRET;
    const fetchMock = vi.fn();
    global.fetch = fetchMock;
    const mock = makeSupabaseMock();
    const state = await bridgeState();
    const req = new NextRequest(
      `http://localhost:3000/api/auth/facebook/vinsmoke-callback?code=bridge_code_123&state=${encodeURIComponent(state)}`,
      { headers: { cookie: validSessionCookie } }
    );

    const res = await handleVinsmokeCallback(req, mock.client);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(
      'http://localhost:3000/tenant/acme/accounts?error=credentials_required'
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mock.upsertCalls).toBe(0);
  });

  it('rejects a state without the bridge prefix', async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock;
    const mock = makeSupabaseMock();
    const now = Math.floor(Date.now() / 1000);
    const bareState = await signOAuthState(
      {
        tenantSubdomain: 'acme',
        userId,
        nonce: 'bare_nonce_1234567890',
        iat: now,
        exp: now + 600,
        redirectUri: VINSMOKE_CALLBACK_URL,
      },
      TEST_SECRET
    );
    const req = new NextRequest(
      `http://localhost:3000/api/auth/facebook/vinsmoke-callback?code=bridge_code_123&state=${encodeURIComponent(bareState)}`,
      { headers: { cookie: validSessionCookie } }
    );

    const res = await handleVinsmokeCallback(req, mock.client);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(
      'http://localhost:3000/accounts?error=invalid_oauth_state'
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mock.upsertCalls).toBe(0);
  });

  it('rejects a tampered bridge state', async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock;
    const mock = makeSupabaseMock();
    const state = await bridgeState();
    // Flip one character inside the signed payload: the HMAC no
    // longer matches, so verification must fail.
    const inner = state.slice('fbuploadpro:'.length);
    const tamperedInner =
      inner.slice(0, 10) + (inner[10] === 'a' ? 'b' : 'a') + inner.slice(11);
    const req = new NextRequest(
      `http://localhost:3000/api/auth/facebook/vinsmoke-callback?code=bridge_code_123&state=${encodeURIComponent(`fbuploadpro:${tamperedInner}`)}`,
      { headers: { cookie: validSessionCookie } }
    );

    const res = await handleVinsmokeCallback(req, mock.client);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(
      'http://localhost:3000/accounts?error=invalid_oauth_state'
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mock.upsertCalls).toBe(0);
  });

  it('rejects a bridge state whose redirect URI is not the Vinsmoke callback', async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock;
    const mock = makeSupabaseMock();
    const state = await bridgeState({
      redirectUri: 'https://acme.fbuploadpro.com/api/auth/facebook/callback',
    });
    const req = new NextRequest(
      `http://localhost:3000/api/auth/facebook/vinsmoke-callback?code=bridge_code_123&state=${encodeURIComponent(state)}`,
      { headers: { cookie: validSessionCookie } }
    );

    const res = await handleVinsmokeCallback(req, mock.client);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(
      'http://localhost:3000/accounts?error=invalid_oauth_state'
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mock.upsertCalls).toBe(0);
  });

  it('rejects a prefixed bridge state at the per-subdomain callback', async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock;
    const mock = makeSupabaseMock();
    const state = await bridgeState();
    const req = new NextRequest(
      `http://localhost:3000/api/auth/facebook/callback?code=bridge_code_123&state=${encodeURIComponent(state)}`,
      { headers: { cookie: validSessionCookie } }
    );

    const res = await handleFacebookCallback(req, mock.client);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(
      'http://localhost:3000/accounts?error=invalid_oauth_state'
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mock.upsertCalls).toBe(0);
  });

  it('completes a magic bridge flow on the app-host success page', async () => {
    mockGraphSuccess();
    const mock = makeSupabaseMock();
    const state = await bridgeState({ isMagic: true });
    const req = new NextRequest(
      `http://localhost:3000/api/auth/facebook/vinsmoke-callback?code=bridge_code_123&state=${encodeURIComponent(state)}`
    );

    const res = await handleVinsmokeCallback(req, mock.client);
    expect(res.status).toBe(307);
    const location = res.headers.get('location')!;
    expect(location).toBe(
      'http://localhost:3000/connect/facebook/success?accountName=Alex+Professional'
    );
    expect(mock.upsertCalls).toBe(1);
  });

  it('completes a white-label bridge flow and redirects to the white-label workspace (spec 313)', async () => {
    const fetchMock = mockGraphSuccess();
    const mock = makeSupabaseMock();
    const state = await bridgeState({}, 'sajidaliai:');
    const req = new NextRequest(
      `https://app.sajidaliai.online/api/auth/facebook/vinsmoke-callback?code=bridge_code_123&state=${encodeURIComponent(state)}`,
      // Host header passed explicitly: `new NextRequest(url)` does
      // not synthesise it in the test env, and both the brand
      // (return URL) and the marker derive from it.
      { headers: { cookie: validSessionCookie, host: 'app.sajidaliai.online' } }
    );

    const res = await handleVinsmokeCallback(req, mock.client);
    expect(res.status).toBe(307);
    const location = res.headers.get('location')!;
    expect(location).toBe(
      'https://acme.sajidaliai.online/accounts?connected=1&accountName=Alex+Professional'
    );
    expect(mock.upsertCalls).toBe(1);

    // Same exchange as the FBUploadPro host: global app id and the
    // Vinsmoke callback URI — the marker differs, the exchange does not.
    const exchangeUrl = new URL(String(fetchMock.mock.calls[0][0]));
    expect(exchangeUrl.searchParams.get('client_id')).toBe('fb_app_id_123');
    expect(exchangeUrl.searchParams.get('redirect_uri')).toBe(
      'https://app.vinsmokemedia.online/integrations/social/facebook'
    );
  });

  it('completes a white-label magic bridge flow on the white-label app host', async () => {
    mockGraphSuccess();
    const mock = makeSupabaseMock();
    const state = await bridgeState({ isMagic: true }, 'sajidaliai:');
    const req = new NextRequest(
      `https://app.sajidaliai.online/api/auth/facebook/vinsmoke-callback?code=bridge_code_123&state=${encodeURIComponent(state)}`,
      { headers: { host: 'app.sajidaliai.online' } }
    );

    const res = await handleVinsmokeCallback(req, mock.client);
    expect(res.status).toBe(307);
    const location = res.headers.get('location')!;
    expect(location).toBe(
      'https://app.sajidaliai.online/connect/facebook/success?accountName=Alex+Professional'
    );
    expect(mock.upsertCalls).toBe(1);
  });

  it('rejects a sajidaliai: bridge state at the per-subdomain callback', async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock;
    const mock = makeSupabaseMock();
    const state = await bridgeState({}, 'sajidaliai:');
    const req = new NextRequest(
      `http://localhost:3000/api/auth/facebook/callback?code=bridge_code_123&state=${encodeURIComponent(state)}`,
      { headers: { cookie: validSessionCookie } }
    );

    const res = await handleFacebookCallback(req, mock.client);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(
      'http://localhost:3000/accounts?error=invalid_oauth_state'
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mock.upsertCalls).toBe(0);
  });

  it('accepts either marker at either host: a fbuploadpro: state completes on the white-label host, landing on the white-label workspace', async () => {
    // The central callback is the same code on both hosts and does
    // not assume each host sees only its own marker. This is safe:
    // the session check binds the callback to the state's userId,
    // and the destination is derived from the request host — so a
    // misrouted state still lands the user on the host they came
    // from, never on the other brand.
    mockGraphSuccess();
    const mock = makeSupabaseMock();
    const state = await bridgeState({}, 'fbuploadpro:');
    const req = new NextRequest(
      `https://app.sajidaliai.online/api/auth/facebook/vinsmoke-callback?code=bridge_code_123&state=${encodeURIComponent(state)}`,
      { headers: { cookie: validSessionCookie, host: 'app.sajidaliai.online' } }
    );

    const res = await handleVinsmokeCallback(req, mock.client);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(
      'https://acme.sajidaliai.online/accounts?connected=1&accountName=Alex+Professional'
    );
    expect(mock.upsertCalls).toBe(1);
  });

  describe('reconnect after disconnect reads as a fresh connect (spec 316)', () => {
    const DISCONNECTED_ROW = { id: 'acc_disconnected', status: 'disconnected', metadata: {} };
    const ACTIVE_ROW = { id: 'acc_active', status: 'active', metadata: {} };
    const EXPIRED_ROW = { id: 'acc_expired', status: 'expired', metadata: {} };

    async function runBridge(
      existingAccount: { id: string; status: string; metadata: Record<string, unknown> } | null,
      isMagic = false
    ) {
      mockGraphSuccess();
      const mock = makeSupabaseMock({ existingAccount });
      const state = await bridgeState(isMagic ? { isMagic: true } : {});
      const req = new NextRequest(
        `http://localhost:3000/api/auth/facebook/vinsmoke-callback?code=bridge_code_123&state=${encodeURIComponent(state)}`,
        isMagic ? {} : { headers: { cookie: validSessionCookie } }
      );
      const res = await handleVinsmokeCallback(req, mock.client);
      expect(res.status).toBe(307);
      return { location: new URL(res.headers.get('location')!), mock };
    }

    it('direct: a deliberately disconnected row reconnects as a fresh "connected"', async () => {
      const { location, mock } = await runBridge(DISCONNECTED_ROW);
      expect(location.pathname).toBe('/tenant/acme/accounts');
      expect(location.searchParams.get('connected')).toBe('1');
      expect(location.searchParams.get('accountName')).toBe('Alex Professional');
      expect(mock.upsertCalls).toBe(1);
      // The row ends active with the fresh long-lived token, not the
      // stripped disconnected state.
      expect(mock.upsertPayload?.status).toBe('active');
      const decrypted = await decryptToken(
        String(mock.upsertPayload?.encrypted_access_token),
        TEST_ENCRYPTION_KEY
      );
      expect(decrypted).toBe('long_lived_token_xyz_60_days');
    });

    it('direct: a still-active row keeps the session-refresh wording', async () => {
      const { location } = await runBridge(ACTIVE_ROW);
      expect(location.searchParams.get('connected')).toBe('already');
      expect(location.searchParams.get('accountName')).toBe('Alex Professional');
    });

    it('direct: a lapsed row keeps the session-refresh wording', async () => {
      const { location } = await runBridge(EXPIRED_ROW);
      expect(location.searchParams.get('connected')).toBe('already');
    });

    it('magic: a deliberately disconnected row lands on the fresh success page', async () => {
      const { location, mock } = await runBridge(DISCONNECTED_ROW, true);
      expect(location.pathname).toBe('/connect/facebook/success');
      expect(location.searchParams.get('already_connected')).toBeNull();
      expect(location.searchParams.get('accountName')).toBe('Alex Professional');
      expect(mock.upsertCalls).toBe(1);
    });

    it('magic: a still-active row keeps the already-connected success page', async () => {
      const { location } = await runBridge(ACTIVE_ROW, true);
      expect(location.searchParams.get('already_connected')).toBe('1');
      expect(location.searchParams.get('accountName')).toBe('Alex Professional');
    });

    it('magic: a lapsed row keeps the already-connected success page', async () => {
      const { location } = await runBridge(EXPIRED_ROW, true);
      expect(location.searchParams.get('already_connected')).toBe('1');
    });
  });
});
