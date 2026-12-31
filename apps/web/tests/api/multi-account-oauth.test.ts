import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { decryptToken, encryptToken, signOAuthState, signSessionToken } from '@fbuploadpro/contracts';
import { handleFacebookCallback, refreshConnectedPageTokens } from '../../src/app/api/auth/facebook/callback/route';
import { getConnectErrorCopy } from '@/app/connect/facebook/error/page';
import * as authModule from '@/lib/auth/clients';
import type { Database } from '@fbuploadpro/contracts';
import type { SupabaseClient } from '@supabase/supabase-js';

const TEST_SECRET = 'super-secret-session-signing-key-minimum-32-chars-long';
const TEST_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

describe('Multi-Account Facebook OAuth Connection (User Story 1 - T059 & Spec 031)', () => {
  const userId = '11111111-1111-4111-a111-111111111111';
  let validSessionCookie: string;
  let validEncryptedFbAppSecret: string;

  beforeEach(async () => {
    process.env.SESSION_SECRET = TEST_SECRET;
    process.env.TOKEN_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
    process.env.FACEBOOK_APP_ID = 'fb_app_id_123';
    process.env.FACEBOOK_APP_SECRET = 'fb_app_secret_456';
    process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
    delete process.env.NEXT_PUBLIC_ROOT_DOMAIN;

    validEncryptedFbAppSecret = await encryptToken('fb_app_secret_456', TEST_ENCRYPTION_KEY);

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

  function createMockAccountStore() {
    // Emulates the UNIFIED tables (Phase 7): accounts live in
    // social_accounts keyed by (workspace_id, platform,
    // external_account_id) with gender/account_link inside metadata;
    // pages live in destinations keyed by account row id, with the
    // destination token in encrypted_destination_token and a paused
    // page represented as status 'disconnected' + metadata.fb_status.
    const WORKSPACE_ID = 'ws_multi_123';
    const storedAccounts = new Map<
      string,
      {
        id: string;
        fbAccountId: string;
        displayName: string;
        token: string;
        profilePictureUrl: string | null;
        gender: string | null;
        accountLink: string | null;
        status: string;
      }
    >();

    const storedPages = new Map<
      string,
      {
        id: string;
        accountId: string;
        fbPageId: string;
        encryptedPageToken: string;
        status: string;
        metadata: Record<string, unknown>;
      }
    >();

    const storedAduConfigs = new Map<
      string,
      {
        id: string;
        destinationId: string;
        workspaceId: string;
        status: string;
      }
    >();

    const mockSupabase = {
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'social_accounts') {
          return {
            select: vi.fn().mockImplementation((_cols: string) => {
              let selectedFbAccountId = '';
              const chain = {
                eq: vi.fn().mockImplementation((col: string, val: string) => {
                  if (col === 'external_account_id') selectedFbAccountId = val;
                  return chain;
                }),
                maybeSingle: vi.fn().mockImplementation(() => {
                  const existing = storedAccounts.get(`${WORKSPACE_ID}:${selectedFbAccountId}`);
                  return Promise.resolve({
                    data: existing
                      ? {
                          id: existing.id,
                          status: existing.status,
                          metadata: {
                            gender: existing.gender,
                            account_link: existing.accountLink,
                          },
                        }
                      : null,
                    error: null,
                  });
                }),
              };
              return chain;
            }),
            upsert: vi.fn().mockImplementation((record: Record<string, any>) => {
              const fbAccountId = record.external_account_id as string;
              const existing = storedAccounts.get(`${WORKSPACE_ID}:${fbAccountId}`);
              const rowId = existing?.id ?? `acc_${fbAccountId}`;
              const metadata = (record.metadata ?? {}) as Record<string, unknown>;
              storedAccounts.set(`${WORKSPACE_ID}:${fbAccountId}`, {
                id: rowId,
                fbAccountId,
                displayName: record.display_name,
                token: record.encrypted_access_token,
                profilePictureUrl: record.avatar_url ?? null,
                gender: (metadata.gender as string | null) ?? null,
                accountLink: (metadata.account_link as string | null) ?? null,
                status: 'active',
              });
              return {
                select: vi.fn().mockReturnValue({
                  single: vi.fn().mockResolvedValue({
                    data: { id: rowId },
                    error: null,
                  }),
                }),
              };
            }),
          };
        }

        if (table === 'destinations') {
          return {
            select: vi.fn().mockImplementation((_cols: string) => {
              let filterAccountId = '';
              let filterPageIds: string[] | null = null;
              const chain: any = {
                eq: vi.fn().mockImplementation((col: string, val: string) => {
                  if (col === 'account_id') filterAccountId = val;
                  return chain;
                }),
                // Spec 365 reconnect matching: page-overlap lookup.
                in: vi.fn().mockImplementation((_col: string, vals: string[]) => {
                  filterPageIds = vals;
                  return chain;
                }),
                order: vi.fn().mockImplementation(() => chain),
                range: vi.fn().mockImplementation(() => chain),
                limit: vi.fn().mockImplementation(() => chain),
                then: (resolve: (val: any) => void) => {
                  const matching = Array.from(storedPages.values())
                    .filter((p) => !filterAccountId || p.accountId === filterAccountId)
                    .filter((p) => !filterPageIds || filterPageIds.includes(p.fbPageId))
                    .map((p) => ({
                      id: p.id,
                      account_id: p.accountId,
                      external_destination_id: p.fbPageId,
                      status: p.status,
                      metadata: p.metadata,
                    }));
                  return Promise.resolve({ data: matching, error: null }).then(resolve);
                },
              };
              return chain;
            }),
            update: vi.fn().mockImplementation((updates: Record<string, any>) => {
              let targetPageId = '';
              const applyUpdates = () => {
                const existingPage = storedPages.get(targetPageId);
                if (existingPage) {
                  if (updates.encrypted_destination_token) {
                    existingPage.encryptedPageToken = updates.encrypted_destination_token;
                  }
                  if (updates.status) {
                    existingPage.status = updates.status;
                  }
                }
              };
              const chain: any = {
                eq: vi.fn().mockImplementation((col: string, val: string) => {
                  if (col === 'id') targetPageId = val;
                  applyUpdates();
                  return chain;
                }),
                then: (resolve: (val: any) => void) => {
                  applyUpdates();
                  return Promise.resolve({ error: null }).then(resolve);
                },
              };
              return chain;
            }),
          };
        }

        if (table === 'workspaces') {
          const wsQuery = {
            eq: vi.fn().mockImplementation(() => wsQuery),
            maybeSingle: vi.fn().mockResolvedValue({
              data: { id: 'ws_multi_123', subdomain: 'acme' },
              error: null,
            }),
          };
          return {
            select: vi.fn().mockReturnValue(wsQuery),
          };
        }

        if (table === 'platform_credentials') {
          const credsBuilder: any = {
            eq: vi.fn(() => credsBuilder),
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                client_id: 'fb_app_id_123',
                encrypted_client_secret: validEncryptedFbAppSecret,
              },
              error: null,
            }),
          };
          return {
            select: vi.fn().mockReturnValue(credsBuilder),
          };
        }

        if (table === 'adu_configs') {
          // ADU statuses (B2): reconnect flips invalid_token configs
          // under a refreshed destination. The mock applies the
          // update to rows matching the query's eq filters, like the
          // real table — without this branch the flip throws
          // "supabase.from(...).update is not a function" and aborts
          // the whole page-token refresh.
          return {
            update: vi.fn().mockImplementation((updates: Record<string, any>) => {
              const filters: Record<string, string | undefined> = {};
              const chain: any = {
                eq: vi.fn().mockImplementation((col: string, val: string) => {
                  filters[col] = val;
                  return chain;
                }),
                then: (resolve: (val: any) => void) => {
                  for (const cfg of storedAduConfigs.values()) {
                    if (
                      (filters.destination_id === undefined ||
                        cfg.destinationId === filters.destination_id) &&
                      (filters.workspace_id === undefined ||
                        cfg.workspaceId === filters.workspace_id) &&
                      (filters.status === undefined || cfg.status === filters.status)
                    ) {
                      if (updates.status) cfg.status = updates.status;
                    }
                  }
                  return Promise.resolve({ error: null }).then(resolve);
                },
              };
              return chain;
            }),
          };
        }

        return {};
      }),
    } as unknown as SupabaseClient<Database>;

    return { storedAccounts, storedPages, storedAduConfigs, mockSupabase };
  }

  it('allows connecting multiple distinct Facebook accounts under the same workspace without collisions', async () => {
    const statePayload = {
      tenantSubdomain: 'acme',
      userId,
      nonce: 'nonce_multi_12345',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 600,
    };
    const validState = await signOAuthState(statePayload, TEST_SECRET);
    const { storedAccounts, mockSupabase } = createMockAccountStore();

    // Simulate Account 1 connection (with picture.data.url, gender, and link)
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'short_1', token_type: 'bearer' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'long_1', token_type: 'bearer', expires_in: 5184000 })))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'fb_user_alpha',
            name: 'Alpha Agency Profile',
            gender: 'female',
            link: 'https://www.facebook.com/app_scoped_user_id/fb_user_alpha/',
            picture: { data: { url: 'https://platform-lookaside.fbsbx.com/platform/profilepic/alpha.jpg' } },
          })
        )
      );

    const req1 = new NextRequest(
      `http://localhost:3000/api/auth/facebook/callback?code=code_alpha&state=${validState}`,
      { headers: { cookie: validSessionCookie } }
    );
    await handleFacebookCallback(req1, mockSupabase);

    // Simulate Account 2 connection (without picture, gender, or link -> null fallback)
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'short_2', token_type: 'bearer' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'long_2', token_type: 'bearer', expires_in: 5184000 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'fb_user_beta', name: 'Beta Personal Profile' })));

    const req2 = new NextRequest(
      `http://localhost:3000/api/auth/facebook/callback?code=code_beta&state=${validState}`,
      { headers: { cookie: validSessionCookie } }
    );
    await handleFacebookCallback(req2, mockSupabase);

    // Verify both distinct accounts are preserved in the workspace with profile_picture_url, gender, and account_link
    expect(storedAccounts.size).toBe(2);
    expect(storedAccounts.get(`ws_multi_123:fb_user_alpha`)?.displayName).toBe('Alpha Agency Profile');
    expect(storedAccounts.get(`ws_multi_123:fb_user_alpha`)?.profilePictureUrl).toBe(
      'https://platform-lookaside.fbsbx.com/platform/profilepic/alpha.jpg'
    );
    expect(storedAccounts.get(`ws_multi_123:fb_user_alpha`)?.gender).toBe('female');
    expect(storedAccounts.get(`ws_multi_123:fb_user_alpha`)?.accountLink).toBe(
      'https://www.facebook.com/app_scoped_user_id/fb_user_alpha/'
    );
    expect(storedAccounts.get(`ws_multi_123:fb_user_beta`)?.displayName).toBe('Beta Personal Profile');
    expect(storedAccounts.get(`ws_multi_123:fb_user_beta`)?.profilePictureUrl).toBeNull();
    expect(storedAccounts.get(`ws_multi_123:fb_user_beta`)?.gender).toBeNull();
    expect(storedAccounts.get(`ws_multi_123:fb_user_beta`)?.accountLink).toBeNull();
  });

  it('updates existing credentials, profile_picture_url, gender, and account_link when reconnecting the same Facebook account', async () => {
    const statePayload = {
      tenantSubdomain: 'acme',
      userId,
      nonce: 'nonce_multi_reconnect',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 600,
    };
    const validState = await signOAuthState(statePayload, TEST_SECRET);
    const { storedAccounts, mockSupabase } = createMockAccountStore();

    // Initial connection
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'short_1', token_type: 'bearer' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'long_initial', token_type: 'bearer', expires_in: 5184000 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'fb_user_same', name: 'Same Profile' })));

    const req1 = new NextRequest(
      `http://localhost:3000/api/auth/facebook/callback?code=code_1&state=${validState}`,
      { headers: { cookie: validSessionCookie } }
    );
    await handleFacebookCallback(req1, mockSupabase);

    // Reconnection of same fbAccountId with updated avatar, gender, and link
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'short_2', token_type: 'bearer' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'long_refreshed', token_type: 'bearer', expires_in: 5184000 })))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'fb_user_same',
            name: 'Same Profile Renamed',
            gender: 'male',
            link: 'https://www.facebook.com/app_scoped_user_id/fb_user_same/',
            picture: { data: { url: 'https://platform-lookaside.fbsbx.com/platform/profilepic/refreshed.jpg' } },
          })
        )
      );

    const req2 = new NextRequest(
      `http://localhost:3000/api/auth/facebook/callback?code=code_2&state=${validState}`,
      { headers: { cookie: validSessionCookie } }
    );
    const res2 = await handleFacebookCallback(req2, mockSupabase);

    // Standard connect flow for already-connected account redirects with ?connected=already&accountName=...
    expect(res2.status).toBe(307);
    expect(res2.headers.get('location')).toBe(
      'http://localhost:3000/tenant/acme/accounts?connected=already&accountName=Same+Profile+Renamed'
    );

    // Size remains 1 (no duplicate rows created)
    expect(storedAccounts.size).toBe(1);
    expect(storedAccounts.get(`ws_multi_123:fb_user_same`)?.displayName).toBe('Same Profile Renamed');
    expect(storedAccounts.get(`ws_multi_123:fb_user_same`)?.profilePictureUrl).toBe(
      'https://platform-lookaside.fbsbx.com/platform/profilepic/refreshed.jpg'
    );
    expect(storedAccounts.get(`ws_multi_123:fb_user_same`)?.gender).toBe('male');
    expect(storedAccounts.get(`ws_multi_123:fb_user_same`)?.accountLink).toBe(
      'https://www.facebook.com/app_scoped_user_id/fb_user_same/'
    );
  });

  it('auto-refreshes the destination token for all linked pages on reconnect and sets status = active ONLY for error (invalid-token) pages without importing unlinked pages (Spec 031)', async () => {
    const { storedAccounts, storedPages, storedAduConfigs, mockSupabase } =
      createMockAccountStore();
    storedAccounts.set(`ws_multi_123:fb-john`, {
      id: 'acc_fb-john',
      fbAccountId: 'fb-john',
      displayName: 'John Doe',
      token: 'old_encrypted_token',
      profilePictureUrl: null,
      gender: 'male',
      accountLink: null,
      status: 'expired',
    });

    // Unified destination states: the legacy 'invalid_token' page is
    // status 'error'; the legacy 'paused' page is status
    // 'disconnected' carrying the fb_status paused marker.
    storedPages.set('page_row_a', {
      id: 'page_row_a',
      accountId: 'acc_fb-john',
      fbPageId: 'fb_page_a',
      encryptedPageToken: 'stale_token_a',
      status: 'error',
      metadata: {},
    });
    storedPages.set('page_row_b', {
      id: 'page_row_b',
      accountId: 'acc_fb-john',
      fbPageId: 'fb_page_b',
      encryptedPageToken: 'stale_token_b',
      status: 'disconnected',
      metadata: { fb_status: 'paused' },
    });
    storedPages.set('page_row_c', {
      id: 'page_row_c',
      accountId: 'acc_fb-john',
      fbPageId: 'fb_page_c',
      encryptedPageToken: 'stale_token_c',
      status: 'active',
      metadata: {},
    });

    // ADU statuses (B2): one invalid_token config under the refreshed
    // error page (must flip to active on reconnect) and one
    // rate-limited config under the paused page (must keep its own
    // recovery path — reconnect cannot fix it).
    storedAduConfigs.set('cfg_a_invalid', {
      id: 'cfg_a_invalid',
      destinationId: 'page_row_a',
      workspaceId: 'ws_multi_123',
      status: 'invalid_token',
    });
    storedAduConfigs.set('cfg_b_rate', {
      id: 'cfg_b_rate',
      destinationId: 'page_row_b',
      workspaceId: 'ws_multi_123',
      status: 'fb_rate_limited',
    });

    const reconnectState = await signOAuthState(
      {
        tenantSubdomain: 'acme',
        userId,
        nonce: 'nonce_page_sync_12345',
        expectedFbAccountId: 'fb-john',
        expectedDisplayName: 'John Doe',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 600,
      },
      TEST_SECRET
    );

    global.fetch = vi
      .fn()
      // 1. Short-lived token
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'short_john', token_type: 'bearer' }))
      )
      // 2. Long-lived token
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: 'long_john_fresh',
            token_type: 'bearer',
            expires_in: 5184000,
          })
        )
      )
      // 3. /me
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'fb-john', name: 'John Doe' }))
      )
      // 4. /me/permissions — hard scope check: all seven requested
      // scopes granted, so the reconnect proceeds (inserted by the
      // Facebook settings fixes; without it the accounts response
      // below would be consumed here and misread as no scopes granted).
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [
              { permission: 'pages_show_list', status: 'granted' },
              { permission: 'pages_read_engagement', status: 'granted' },
              { permission: 'pages_manage_posts', status: 'granted' },
              { permission: 'pages_manage_engagement', status: 'granted' },
              { permission: 'business_management', status: 'granted' },
              { permission: 'read_insights', status: 'granted' },
              { permission: 'public_profile', status: 'granted' },
            ],
          })
        )
      )
      // 5. /me/accounts?fields=id,access_token (includes 3 linked pages + 1 unlinked page)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [
              { id: 'fb_page_a', access_token: 'fresh_page_token_a' },
              { id: 'fb_page_b', access_token: 'fresh_page_token_b' },
              { id: 'fb_page_c', access_token: 'fresh_page_token_c' },
              { id: 'fb_page_unlinked_d', access_token: 'fresh_page_token_d' },
            ],
          })
        )
      );

    const req = new NextRequest(
      `http://localhost:3000/api/auth/facebook/callback?code=code_john&state=${reconnectState}`,
      { headers: { cookie: validSessionCookie } }
    );
    const res = await handleFacebookCallback(req, mockSupabase);

    expect(res.status).toBe(307);
    // The direct-flow redirect now carries accountName so the Accounts
    // page can toast the connected account by name (Option B dialogue).
    expect(res.headers.get('location')).toBe(
      'http://localhost:3000/tenant/acme/accounts?connected=already&accountName=John+Doe'
    );

    // Verify all 3 linked pages had their tokens encrypted and updated
    expect(
      await decryptToken(storedPages.get('page_row_a')!.encryptedPageToken, TEST_ENCRYPTION_KEY)
    ).toBe('fresh_page_token_a');
    expect(
      await decryptToken(storedPages.get('page_row_b')!.encryptedPageToken, TEST_ENCRYPTION_KEY)
    ).toBe('fresh_page_token_b');
    expect(
      await decryptToken(storedPages.get('page_row_c')!.encryptedPageToken, TEST_ENCRYPTION_KEY)
    ).toBe('fresh_page_token_c');

    // Verify status transition: error -> active, paused (disconnected
    // + marker) -> still paused, active -> active
    expect(storedPages.get('page_row_a')!.status).toBe('active');
    expect(storedPages.get('page_row_b')!.status).toBe('disconnected');
    expect(storedPages.get('page_row_b')!.metadata.fb_status).toBe('paused');
    expect(storedPages.get('page_row_c')!.status).toBe('active');

    // Verify unlinked page was NOT auto-imported
    expect(storedPages.size).toBe(3);

    // ADU statuses (B2): reconnect flips ONLY the invalid_token
    // config under a refreshed destination; the rate-limited config
    // keeps its status (auto-recovers after its cooldown).
    expect(storedAduConfigs.get('cfg_a_invalid')!.status).toBe('active');
    expect(storedAduConfigs.get('cfg_b_rate')!.status).toBe('fb_rate_limited');
  });

  it('saves the newly authenticated account AND redirects with ?reconnected_mismatch=1 when Facebook returns a different account than expectedFbAccountId (Spec 031)', async () => {
    const { storedAccounts, mockSupabase } = createMockAccountStore();
    storedAccounts.set(`ws_multi_123:fb-john`, {
      id: 'acc_fb-john',
      fbAccountId: 'fb-john',
      displayName: 'John Doe',
      token: 'expired_token',
      profilePictureUrl: null,
      gender: 'male',
      accountLink: null,
      status: 'expired',
    });

    const mismatchState = await signOAuthState(
      {
        tenantSubdomain: 'acme',
        userId,
        nonce: 'nonce_mismatch_12345',
        expectedFbAccountId: 'fb-john',
        expectedDisplayName: 'John Doe',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 600,
      },
      TEST_SECRET
    );

    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'short_jane', token_type: 'bearer' }))
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: 'long_jane',
            token_type: 'bearer',
            expires_in: 5184000,
          })
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'fb-jane', name: 'Jane Smith' }))
      );

    const req = new NextRequest(
      `http://localhost:3000/api/auth/facebook/callback?code=code_jane&state=${mismatchState}`,
      { headers: { cookie: validSessionCookie } }
    );
    const res = await handleFacebookCallback(req, mockSupabase);

    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(
      'http://localhost:3000/tenant/acme/accounts?reconnected_mismatch=1&newAccountName=Jane+Smith&expectedAccountName=John+Doe'
    );

    // Jane Smith is saved as active while John Doe remains untouched in the store
    expect(storedAccounts.get(`ws_multi_123:fb-jane`)?.displayName).toBe('Jane Smith');
    expect(storedAccounts.get(`ws_multi_123:fb-jane`)?.status).toBe('active');
    expect(storedAccounts.get(`ws_multi_123:fb-john`)?.status).toBe('expired');
  });

  it('updates destinations with encrypted_destination_token and no token_expires_at via Supabase, logging errors if any occur', async () => {
    const updateSpy = vi.fn();
    const selectEqMock: any = {
      eq: vi.fn().mockImplementation(() => selectEqMock),
      then: (resolve: (val: any) => void) =>
        Promise.resolve({
          data: [
            { id: 'page_123', external_destination_id: 'fb_p_1', status: 'error', metadata: {} },
          ],
          error: null,
        }).then(resolve),
    };
    const updateEqMock = {
      eq: vi.fn().mockImplementation((col: string) => {
        if (col === 'workspace_id') {
          return Promise.resolve({ error: { message: 'database permission denied' } });
        }
        return updateEqMock;
      }),
    };

    const mockSupabase = {
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'destinations') {
          return {
            select: vi.fn().mockReturnValue(selectEqMock),
            update: updateSpy.mockReturnValue(updateEqMock),
          };
        }
        return {};
      }),
    };

    vi.spyOn(authModule, 'getSupabaseAdminClient').mockReturnValue(mockSupabase as any);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    global.fetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: [{ id: 'fb_p_1', access_token: 'fresh_page_secret' }],
        })
      )
    );

    await refreshConnectedPageTokens(
      null,
      userId,
      'ws_123',
      'acc_123',
      'long_access_token_123',
      new Date(),
      TEST_ENCRYPTION_KEY
    );

    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        encrypted_destination_token: expect.any(String),
        status: 'active',
      })
    );
    expect(updateSpy.mock.calls[0][0]).not.toHaveProperty('token_expires_at');
    expect(updateSpy.mock.calls[0][0]).not.toHaveProperty('encrypted_page_token');
    expect(updateSpy.mock.calls[0][0]).not.toHaveProperty('encrypted_access_token');

    expect(warnSpy).toHaveBeenCalledWith(
      '[FacebookOAuth] Failed to update destination token:',
      'database permission denied'
    );

    warnSpy.mockRestore();
    vi.restoreAllMocks();
  });

  // ------------------------------------------------------------------
  // Hard scope rejection (Facebook settings fixes, PR #113 send-back).
  // These tests lock in the callback-level behaviour that the
  // pure-comparison tests in facebook-permissions.test.ts and the
  // banner tests in accounts-helpers-scope.test.ts cannot catch: a
  // declined scope must save nothing and redirect to the rejection
  // surface, while a permissions-check failure must connect as
  // before. Fetch order mirrors the callback: short token, long
  // token, /me, then /me/permissions.
  // ------------------------------------------------------------------

  const ALL_SCOPES_GRANTED = [
    { permission: 'pages_show_list', status: 'granted' },
    { permission: 'pages_read_engagement', status: 'granted' },
    { permission: 'pages_manage_posts', status: 'granted' },
    { permission: 'pages_manage_engagement', status: 'granted' },
    { permission: 'business_management', status: 'granted' },
    { permission: 'read_insights', status: 'granted' },
    { permission: 'public_profile', status: 'granted' },
  ];

  function tablesTouched(mockSupabase: SupabaseClient<Database>): string[] {
    return ((mockSupabase.from as any).mock.calls as Array<[string]>).map(
      (call) => call[0]
    );
  }

  it('rejects a first connect with a declined scope: nothing saved, no page-token refresh, redirect carries error=scope_rejected with the missing scope', async () => {
    const statePayload = {
      tenantSubdomain: 'acme',
      userId,
      nonce: 'nonce_scope_rejected_123',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 600,
    };
    const validState = await signOAuthState(statePayload, TEST_SECRET);
    const { storedAccounts, storedPages, mockSupabase } = createMockAccountStore();

    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'short_declined', token_type: 'bearer' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'long_declined', token_type: 'bearer', expires_in: 5184000 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'fb_user_declined', name: 'Declined Profile' })))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: ALL_SCOPES_GRANTED.map((entry) =>
              entry.permission === 'pages_manage_posts'
                ? { ...entry, status: 'declined' }
                : entry
            ),
          })
        )
      );

    const req = new NextRequest(
      `http://localhost:3000/api/auth/facebook/callback?code=code_declined&state=${validState}`,
      { headers: { cookie: validSessionCookie } }
    );
    const res = await handleFacebookCallback(req, mockSupabase);

    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(
      'http://localhost:3000/tenant/acme/accounts?error=scope_rejected&missing=pages_manage_posts'
    );
    // Nothing saved, and the save / refresh paths were never entered:
    // no social_accounts table access (lookup or upsert) and no
    // destinations access (page-token refresh).
    expect(storedAccounts.size).toBe(0);
    expect(storedPages.size).toBe(0);
    expect(tablesTouched(mockSupabase)).not.toContain('social_accounts');
    expect(tablesTouched(mockSupabase)).not.toContain('destinations');
  });

  it('rejects a first connect when read_insights is declined: nothing saved, redirect names read_insights', async () => {
    const statePayload = {
      tenantSubdomain: 'acme',
      userId,
      nonce: 'nonce_scope_rejected_read_insights',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 600,
    };
    const validState = await signOAuthState(statePayload, TEST_SECRET);
    const { storedAccounts, storedPages, mockSupabase } = createMockAccountStore();

    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'short_declined_ri', token_type: 'bearer' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'long_declined_ri', token_type: 'bearer', expires_in: 5184000 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'fb_user_declined_ri', name: 'Declined Profile' })))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: ALL_SCOPES_GRANTED.map((entry) =>
              entry.permission === 'read_insights'
                ? { ...entry, status: 'declined' }
                : entry
            ),
          })
        )
      );

    const req = new NextRequest(
      `http://localhost:3000/api/auth/facebook/callback?code=code_declined_ri&state=${validState}`,
      { headers: { cookie: validSessionCookie } }
    );
    const res = await handleFacebookCallback(req, mockSupabase);

    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(
      'http://localhost:3000/tenant/acme/accounts?error=scope_rejected&missing=read_insights'
    );
    expect(storedAccounts.size).toBe(0);
    expect(storedPages.size).toBe(0);
    expect(tablesTouched(mockSupabase)).not.toContain('social_accounts');
    expect(tablesTouched(mockSupabase)).not.toContain('destinations');
  });

  it('rejects a first connect when public_profile is declined: nothing saved, redirect names public_profile', async () => {
    const statePayload = {
      tenantSubdomain: 'acme',
      userId,
      nonce: 'nonce_scope_rejected_public_profile',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 600,
    };
    const validState = await signOAuthState(statePayload, TEST_SECRET);
    const { storedAccounts, storedPages, mockSupabase } = createMockAccountStore();

    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'short_declined_pp', token_type: 'bearer' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'long_declined_pp', token_type: 'bearer', expires_in: 5184000 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'fb_user_declined_pp', name: 'Declined Profile' })))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: ALL_SCOPES_GRANTED.map((entry) =>
              entry.permission === 'public_profile'
                ? { ...entry, status: 'declined' }
                : entry
            ),
          })
        )
      );

    const req = new NextRequest(
      `http://localhost:3000/api/auth/facebook/callback?code=code_declined_pp&state=${validState}`,
      { headers: { cookie: validSessionCookie } }
    );
    const res = await handleFacebookCallback(req, mockSupabase);

    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(
      'http://localhost:3000/tenant/acme/accounts?error=scope_rejected&missing=public_profile'
    );
    expect(storedAccounts.size).toBe(0);
    expect(storedPages.size).toBe(0);
    expect(tablesTouched(mockSupabase)).not.toContain('social_accounts');
    expect(tablesTouched(mockSupabase)).not.toContain('destinations');
  });

  it('rejects a magic-link connect with a declined scope on the app-host error page, and that page shows the approved banner text for the missing scope', async () => {
    const magicState = await signOAuthState(
      {
        tenantSubdomain: 'acme',
        userId,
        nonce: 'nonce_scope_magic_12345',
        isMagic: true,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 600,
      },
      TEST_SECRET
    );
    const { storedAccounts, mockSupabase } = createMockAccountStore();

    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'short_magic', token_type: 'bearer' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'long_magic', token_type: 'bearer', expires_in: 5184000 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'fb_user_magic', name: 'Magic Profile' })))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: ALL_SCOPES_GRANTED.map((entry) =>
              entry.permission === 'pages_manage_posts'
                ? { ...entry, status: 'declined' }
                : entry
            ),
          })
        )
      );

    // No session cookie: the magic flow has none by design.
    const req = new NextRequest(
      `http://localhost:3000/api/auth/facebook/callback?code=code_magic&state=${magicState}`
    );
    const res = await handleFacebookCallback(req, mockSupabase);

    // This locks in commit 24290604 (magic redirect built from the
    // request URL string): a regression to the undefined `request`
    // binding throws inside the rejection helper, the callback's
    // outer catch answers internal_oauth_error, and this assertion
    // on reason=scope_rejected fails instead of passing silently.
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(
      'http://localhost:3000/connect/facebook/error?reason=scope_rejected&missing=pages_manage_posts'
    );
    expect(storedAccounts.size).toBe(0);
    expect(tablesTouched(mockSupabase)).not.toContain('social_accounts');
    expect(tablesTouched(mockSupabase)).not.toContain('destinations');

    // The error page itself must render the approved banner text for
    // this reason — the redirect alone does not prove the copy.
    expect(getConnectErrorCopy('scope_rejected', 'pages_manage_posts')).toEqual({
      title: 'Facebook Account Not Connected',
      description:
        'This Facebook account was not connected. A required permission — posting to Pages — was declined. Please reconnect and allow all requested permissions to continue.',
    });
  });

  it('connects as before when /me/permissions returns a non-OK response (fail-open by design, scope outcome unknown)', async () => {
    const statePayload = {
      tenantSubdomain: 'acme',
      userId,
      nonce: 'nonce_perm_nonok_12345',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 600,
    };
    const validState = await signOAuthState(statePayload, TEST_SECRET);
    const { storedAccounts, mockSupabase } = createMockAccountStore();

    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'short_nonok', token_type: 'bearer' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'long_nonok', token_type: 'bearer', expires_in: 5184000 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'fb_user_nonok', name: 'Fail Open Profile' })))
      .mockResolvedValueOnce(new Response('graph error', { status: 500 }));

    const req = new NextRequest(
      `http://localhost:3000/api/auth/facebook/callback?code=code_nonok&state=${validState}`,
      { headers: { cookie: validSessionCookie } }
    );
    const res = await handleFacebookCallback(req, mockSupabase);

    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(
      'http://localhost:3000/tenant/acme/accounts?connected=1&accountName=Fail+Open+Profile'
    );
    expect(res.headers.get('location')).not.toContain('scope_rejected');
    expect(storedAccounts.size).toBe(1);
    expect(storedAccounts.get(`ws_multi_123:fb_user_nonok`)?.displayName).toBe('Fail Open Profile');
    expect(storedAccounts.get(`ws_multi_123:fb_user_nonok`)?.status).toBe('active');
  });

  it('connects as before when the /me/permissions fetch throws (fail-open by design, scope outcome unknown)', async () => {
    const statePayload = {
      tenantSubdomain: 'acme',
      userId,
      nonce: 'nonce_perm_throw_12345',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 600,
    };
    const validState = await signOAuthState(statePayload, TEST_SECRET);
    const { storedAccounts, mockSupabase } = createMockAccountStore();

    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'short_throw', token_type: 'bearer' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'long_throw', token_type: 'bearer', expires_in: 5184000 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'fb_user_throw', name: 'Fail Open Profile' })))
      .mockRejectedValueOnce(new Error('Graph unreachable'));

    const req = new NextRequest(
      `http://localhost:3000/api/auth/facebook/callback?code=code_throw&state=${validState}`,
      { headers: { cookie: validSessionCookie } }
    );
    const res = await handleFacebookCallback(req, mockSupabase);

    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(
      'http://localhost:3000/tenant/acme/accounts?connected=1&accountName=Fail+Open+Profile'
    );
    expect(res.headers.get('location')).not.toContain('scope_rejected');
    expect(storedAccounts.size).toBe(1);
    expect(storedAccounts.get(`ws_multi_123:fb_user_throw`)?.displayName).toBe('Fail Open Profile');
    expect(storedAccounts.get(`ws_multi_123:fb_user_throw`)?.status).toBe('active');
  });
});

