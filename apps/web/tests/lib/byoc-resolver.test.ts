import { describe, expect, it, vi, beforeEach } from 'vitest';
import { resolveWorkspaceFacebookCredentials } from '@/lib/server/byoc-resolver';
import { encryptToken, type DatabaseClient } from '@fbuploadpro/contracts';

const TEST_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

describe('resolveWorkspaceFacebookCredentials suite', () => {
  const subdomain = 'beta';
  const userId = '11111111-1111-4111-a111-111111111111';
  const workspaceId = '22222222-2222-4222-a222-222222222222';
  const rawSecret = 'meta_app_secret_123456789';
  let encryptedSecret: string;

  beforeEach(async () => {
    process.env.TOKEN_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
    // The global fallback reads env at call time: tests that do not
    // set it must see it unset, or a stale value from an earlier
    // test would silently turn a 422 case into a global success.
    delete process.env.FACEBOOK_APP_ID;
    delete process.env.FACEBOOK_APP_SECRET;
    encryptedSecret = await encryptToken(rawSecret, TEST_ENCRYPTION_KEY);
  });

  describe('Legacy DatabaseClient path', () => {
    it('returns 404 when workspace is not found', async () => {
      const mockLegacyClient = {
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('FROM workspaces')) return Promise.resolve([]);
          return Promise.resolve([]);
        }),
      } as unknown as DatabaseClient;

      const result = await resolveWorkspaceFacebookCredentials(mockLegacyClient, subdomain, userId);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe('WORKSPACE_NOT_FOUND');
        expect(result.status).toBe(404);
      }
    });

    it('returns 422 when BYOC credentials row is missing and no global app is configured', async () => {
      const mockLegacyClient = {
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('FROM workspaces')) return Promise.resolve([{ id: workspaceId }]);
          if (sql.includes('FROM platform_credentials')) return Promise.resolve([]);
          return Promise.resolve([]);
        }),
      } as unknown as DatabaseClient;

      const result = await resolveWorkspaceFacebookCredentials(mockLegacyClient, subdomain, userId);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe('BYOC_NOT_CONFIGURED');
        expect(result.status).toBe(422);
      }
    });

    it('returns 422 when BYOC row has missing secret or app id and no global app is configured', async () => {
      const mockLegacyClient = {
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('FROM workspaces')) return Promise.resolve([{ id: workspaceId }]);
          if (sql.includes('FROM platform_credentials')) {
            return Promise.resolve([{ client_id: 'app_123', encrypted_client_secret: '' }]);
          }
          return Promise.resolve([]);
        }),
      } as unknown as DatabaseClient;

      const result = await resolveWorkspaceFacebookCredentials(mockLegacyClient, subdomain, userId);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe('BYOC_NOT_CONFIGURED');
        expect(result.status).toBe(422);
      }
    });

    it('returns decrypted credentials when valid row exists', async () => {
      const mockLegacyClient = {
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('FROM workspaces')) return Promise.resolve([{ id: workspaceId }]);
          if (sql.includes('FROM platform_credentials')) {
            return Promise.resolve([
              {
                client_id: 'app_1234567890',
                encrypted_client_secret: encryptedSecret,
              },
            ]);
          }
          return Promise.resolve([]);
        }),
      } as unknown as DatabaseClient;

      const result = await resolveWorkspaceFacebookCredentials(mockLegacyClient, subdomain, userId);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.workspaceId).toBe(workspaceId);
        expect(result.fbAppId).toBe('app_1234567890');
        expect(result.decryptedAppSecret).toBe(rawSecret);
        expect(result.source).toBe('byoc');
      }
    });

    it('returns 422 when decryption fails, even when the global app is configured', async () => {
      // Negative control (spec 313): a present-but-undecryptable
      // BYOC secret must surface, not silently fall through to
      // the global app.
      process.env.FACEBOOK_APP_ID = '2401913903678432';
      process.env.FACEBOOK_APP_SECRET = 'global_app_secret';
      const mockLegacyClient = {
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('FROM workspaces')) return Promise.resolve([{ id: workspaceId }]);
          if (sql.includes('FROM platform_credentials')) {
            return Promise.resolve([
              {
                client_id: 'app_1234567890',
                encrypted_client_secret: 'invalid:corrupted:ciphertext',
              },
            ]);
          }
          return Promise.resolve([]);
        }),
      } as unknown as DatabaseClient;

      const result = await resolveWorkspaceFacebookCredentials(mockLegacyClient, subdomain, userId);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe('BYOC_NOT_CONFIGURED');
        expect(result.status).toBe(422);
      }
    });
  });

  describe('Global fallback (spec 313)', () => {
    const mockNoByocClient = {
      query: vi.fn().mockImplementation((sql: string) => {
        if (sql.includes('FROM workspaces')) return Promise.resolve([{ id: workspaceId }]);
        if (sql.includes('FROM platform_credentials')) return Promise.resolve([]);
        return Promise.resolve([]);
      }),
    } as unknown as DatabaseClient;

    it('falls back to the global app when no BYOC row exists', async () => {
      process.env.FACEBOOK_APP_ID = '2401913903678432';
      process.env.FACEBOOK_APP_SECRET = 'global_app_secret';

      const result = await resolveWorkspaceFacebookCredentials(mockNoByocClient, subdomain, userId);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.workspaceId).toBe(workspaceId);
        expect(result.fbAppId).toBe('2401913903678432');
        expect(result.decryptedAppSecret).toBe('global_app_secret');
        expect(result.source).toBe('global');
      }
    });

    it('falls back to the global app when the BYOC row has an empty secret', async () => {
      process.env.FACEBOOK_APP_ID = '2401913903678432';
      process.env.FACEBOOK_APP_SECRET = 'global_app_secret';
      const mockEmptyByocClient = {
        query: vi.fn().mockImplementation((sql: string) => {
          if (sql.includes('FROM workspaces')) return Promise.resolve([{ id: workspaceId }]);
          if (sql.includes('FROM platform_credentials')) {
            return Promise.resolve([{ client_id: 'app_123', encrypted_client_secret: '' }]);
          }
          return Promise.resolve([]);
        }),
      } as unknown as DatabaseClient;

      const result = await resolveWorkspaceFacebookCredentials(mockEmptyByocClient, subdomain, userId);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.source).toBe('global');
        expect(result.fbAppId).toBe('2401913903678432');
      }
    });

    it('returns 422 when neither BYOC nor the global app exists', async () => {
      const result = await resolveWorkspaceFacebookCredentials(mockNoByocClient, subdomain, userId);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe('BYOC_NOT_CONFIGURED');
        expect(result.status).toBe(422);
      }
    });

    it('returns 422 when only half the global app is configured', async () => {
      process.env.FACEBOOK_APP_ID = '2401913903678432';
      // FACEBOOK_APP_SECRET left unset: a half-configured global
      // app is no app at all, never a bare-id fallback.
      const result = await resolveWorkspaceFacebookCredentials(mockNoByocClient, subdomain, userId);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe('BYOC_NOT_CONFIGURED');
        expect(result.status).toBe(422);
      }
    });
  });

  describe('Supabase Client path', () => {
    it('returns decrypted credentials when valid row exists in Supabase', async () => {
      const mockSupabase = {
        from: vi.fn().mockImplementation((table: string) => {
          if (table === 'workspaces') {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: vi.fn().mockResolvedValue({ data: { id: workspaceId }, error: null }),
                  }),
                }),
              }),
            };
          }
          if (table === 'platform_credentials') {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                  maybeSingle: vi.fn().mockResolvedValue({
                    data: {
                      client_id: 'fb_app_9999',
                      encrypted_client_secret: encryptedSecret,
                    },
                    error: null,
                  }),
                  }),
                }),
              }),
            };
          }
          return {};
        }),
      } as any;

      const result = await resolveWorkspaceFacebookCredentials(mockSupabase, subdomain, userId);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.workspaceId).toBe(workspaceId);
        expect(result.fbAppId).toBe('fb_app_9999');
        expect(result.decryptedAppSecret).toBe(rawSecret);
        expect(result.source).toBe('byoc');
      }
    });

    it('returns 422 when supabase credentials query errors', async () => {
      const mockSupabase = {
        from: vi.fn().mockImplementation((table: string) => {
          if (table === 'workspaces') {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: vi.fn().mockResolvedValue({ data: { id: workspaceId }, error: null }),
                  }),
                }),
              }),
            };
          }
          if (table === 'platform_credentials') {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                  maybeSingle: vi.fn().mockResolvedValue({
                    data: null,
                    error: { message: 'Row not found' },
                  }),
                  }),
                }),
              }),
            };
          }
          return {};
        }),
      } as any;

      const result = await resolveWorkspaceFacebookCredentials(mockSupabase, subdomain, userId);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe('BYOC_NOT_CONFIGURED');
        expect(result.status).toBe(422);
      }
    });
  });
});
