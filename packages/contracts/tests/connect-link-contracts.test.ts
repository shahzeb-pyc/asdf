/**
 * Spec 326 — connect-link short code + external reference contracts.
 */
import { describe, expect, it } from 'vitest';
import {
  BulkGenerateMagicLinksRequestSchema,
  BulkGenerateMagicLinksResponseSchema,
  ConnectLinkCodeRowSchema,
  ExternalReferenceSchema,
  FacebookAccountViewSchema,
  GenerateMagicLinkRequestSchema,
  GenerateMagicLinkResponseSchema,
  IssueConnectLinkCodeInputSchema,
  IssueConnectLinkCodeResultSchema,
  OAuthStatePayloadSchema,
} from '../src/index.js';

describe('ExternalReferenceSchema', () => {
  it('accepts 1-64 URL-safe chars', () => {
    expect(ExternalReferenceSchema.parse('143')).toBe('143');
    expect(ExternalReferenceSchema.parse('Profile_9-x')).toBe('Profile_9-x');
    expect(ExternalReferenceSchema.parse('x'.repeat(64))).toHaveLength(64);
  });

  it('rejects empty, over-long, and non-URL-safe values', () => {
    for (const bad of ['', 'x'.repeat(65), 'has space', 'a/b', 'a.b', 'é']) {
      expect(ExternalReferenceSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('GenerateMagicLinkRequestSchema', () => {
  it('empty body means a normal link (no hints, no reference)', () => {
    expect(GenerateMagicLinkRequestSchema.parse({})).toEqual({});
  });

  it('carries hints and a reference together', () => {
    const parsed = GenerateMagicLinkRequestSchema.parse({
      expectedFbAccountId: '123',
      expectedDisplayName: 'Name',
      externalReference: '143',
    });
    expect(parsed.externalReference).toBe('143');
  });

  it('rejects a malformed reference instead of dropping it', () => {
    expect(
      GenerateMagicLinkRequestSchema.safeParse({ externalReference: '' })
        .success
    ).toBe(false);
  });
});

describe('GenerateMagicLinkResponseSchema', () => {
  it('normal link keeps the pre-326 shape', () => {
    const parsed = GenerateMagicLinkResponseSchema.parse({
      success: true,
      magicUrl: 'https://app.fbuploadpro.com/connect/facebook?token=abc',
      expiresAt: '2026-12-12T00:15:00.000Z',
      expiresInSeconds: 900,
    });
    expect(parsed.expiresInSeconds).toBe(900);
  });

  it('reference link carries null expiry, echoes the reference, and reports revocations', () => {
    const parsed = GenerateMagicLinkResponseSchema.parse({
      success: true,
      magicUrl: 'https://app.fbuploadpro.com/connect/facebook?token=abc',
      expiresAt: null,
      expiresInSeconds: null,
      externalReference: '143',
      revokedCount: 1,
    });
    expect(parsed.expiresAt).toBeNull();
    expect(parsed.externalReference).toBe('143');
    expect(parsed.revokedCount).toBe(1);
  });

  it('requires revokedCount for reference links and forbids it on normal links', () => {
    expect(
      GenerateMagicLinkResponseSchema.safeParse({
        success: true,
        magicUrl: 'https://app.fbuploadpro.com/connect/facebook',
        expiresAt: null,
        expiresInSeconds: null,
        externalReference: '143',
      }).success
    ).toBe(false);
    expect(
      GenerateMagicLinkResponseSchema.safeParse({
        success: true,
        magicUrl: 'https://app.fbuploadpro.com/connect/facebook',
        expiresAt: '2026-12-12T00:15:00.000Z',
        expiresInSeconds: 900,
        revokedCount: 0,
      }).success
    ).toBe(false);
  });
});

describe('BulkGenerateMagicLinksRequestSchema', () => {
  it('accepts 1..500 unique references', () => {
    expect(
      BulkGenerateMagicLinksRequestSchema.parse({ references: ['1'] })
        .references
    ).toEqual(['1']);
    expect(
      BulkGenerateMagicLinksRequestSchema.parse({
        references: Array.from({ length: 500 }, (_, i) => `r${i}`),
      }).references
    ).toHaveLength(500);
  });

  it('rejects empty, over-cap, duplicate, and malformed lists', () => {
    expect(
      BulkGenerateMagicLinksRequestSchema.safeParse({ references: [] }).success
    ).toBe(false);
    expect(
      BulkGenerateMagicLinksRequestSchema.safeParse({
        references: Array.from({ length: 501 }, (_, i) => `r${i}`),
      }).success
    ).toBe(false);
    expect(
      BulkGenerateMagicLinksRequestSchema.safeParse({
        references: ['1', '1'],
      }).success
    ).toBe(false);
    expect(
      BulkGenerateMagicLinksRequestSchema.safeParse({
        references: ['ok', 'bad ref'],
      }).success
    ).toBe(false);
  });
});

describe('BulkGenerateMagicLinksResponseSchema revoked count', () => {
  it('reports how many active links the batch replaced', () => {
    const parsed = BulkGenerateMagicLinksResponseSchema.parse({
      success: true,
      revokedCount: 3,
      links: [
        {
          externalReference: '101',
          magicUrl: 'https://app.fbuploadpro.com/connect/facebook',
        },
      ],
    });
    expect(parsed.revokedCount).toBe(3);
  });

  it('rejects a missing, negative, or over-cap revoked count', () => {
    for (const revokedCount of [undefined, -1, 501]) {
      expect(
        BulkGenerateMagicLinksResponseSchema.safeParse({
          success: true,
          revokedCount,
          links: [],
        }).success
      ).toBe(false);
    }
  });
});

describe('IssueConnectLinkCodeResultSchema', () => {
  it('carries the atomic per-code revoked count', () => {
    expect(
      IssueConnectLinkCodeResultSchema.parse({
        id: '00000000-0000-4000-8000-000000000001',
        external_reference: '143',
        revoked_count: 1,
      }).revoked_count
    ).toBe(1);
  });

  it('rejects a missing or impossible revoked count', () => {
    for (const revoked_count of [undefined, -1, 2]) {
      expect(
        IssueConnectLinkCodeResultSchema.safeParse({
          id: '00000000-0000-4000-8000-000000000001',
          external_reference: '143',
          revoked_count,
        }).success
      ).toBe(false);
    }
  });
});

const baseRow = {
  id: '00000000-0000-4000-8000-000000000001',
  code_hash: 'a'.repeat(64),
  workspace_id: '22222222-2222-4222-8222-222222222222',
  tenant_subdomain: 'acme',
  user_id: '11111111-1111-4111-a111-111111111111',
  platform: 'facebook',
  expected_fb_account_id: null,
  expected_display_name: null,
  revoked_at: null,
  created_at: '2026-12-12T00:00:00.000Z',
  updated_at: '2026-12-12T00:00:00.000Z',
};

describe('ConnectLinkCodeRowSchema expiry pairing', () => {
  it('normal code: no reference, expiry present', () => {
    expect(
      ConnectLinkCodeRowSchema.safeParse({
        ...baseRow,
        external_reference: null,
        expires_at: '2026-12-12T00:15:00.000Z',
      }).success
    ).toBe(true);
  });

  it('reference code: reference present, no expiry', () => {
    expect(
      ConnectLinkCodeRowSchema.safeParse({
        ...baseRow,
        external_reference: '143',
        expires_at: null,
      }).success
    ).toBe(true);
  });

  it('rejects a reference code with an expiry and a normal code without one', () => {
    expect(
      ConnectLinkCodeRowSchema.safeParse({
        ...baseRow,
        external_reference: '143',
        expires_at: '2026-12-12T00:15:00.000Z',
      }).success
    ).toBe(false);
    expect(
      ConnectLinkCodeRowSchema.safeParse({
        ...baseRow,
        external_reference: null,
        expires_at: null,
      }).success
    ).toBe(false);
  });
});

describe('IssueConnectLinkCodeInputSchema expiry pairing', () => {
  it('enforces the same pairing as the stored row', () => {
    const base = {
      code_hash: 'b'.repeat(64),
      expected_fb_account_id: null,
      expected_display_name: null,
    };
    expect(
      IssueConnectLinkCodeInputSchema.safeParse({
        ...base,
        external_reference: '143',
        expires_at: null,
      }).success
    ).toBe(true);
    expect(
      IssueConnectLinkCodeInputSchema.safeParse({
        ...base,
        external_reference: '143',
        expires_at: '2026-12-12T00:15:00.000Z',
      }).success
    ).toBe(false);
  });
});

describe('OAuthStatePayloadSchema external reference', () => {
  const base = {
    tenantSubdomain: 'acme',
    userId: '11111111-1111-4111-a111-111111111111',
    nonce: 'test_nonce_12345678',
    iat: 1,
    exp: 2,
  };

  it('carries the reference when present, absent otherwise', () => {
    expect(
      OAuthStatePayloadSchema.parse({ ...base, externalReference: '143' })
        .externalReference
    ).toBe('143');
    expect(OAuthStatePayloadSchema.parse(base).externalReference).toBeUndefined();
  });

  it('rejects a malformed reference in state', () => {
    expect(
      OAuthStatePayloadSchema.safeParse({ ...base, externalReference: 'a b' })
        .success
    ).toBe(false);
  });
});

describe('FacebookAccountViewSchema external reference', () => {
  const base = {
    id: '33333333-3333-4333-8333-333333333333',
    fbAccountId: 'fb_a',
    displayName: 'Account A',
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  it('defaults to null for pre-326 payloads', () => {
    expect(FacebookAccountViewSchema.parse(base).externalReference).toBeNull();
  });

  it('carries the stamped reference', () => {
    expect(
      FacebookAccountViewSchema.parse({ ...base, externalReference: '143' })
        .externalReference
    ).toBe('143');
  });
});
