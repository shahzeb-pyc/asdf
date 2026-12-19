import { describe, expect, it } from 'vitest';
import {
  TransferAccountPagesResponseSchema,
  TransferDestinationPageInputSchema,
  TransferDestinationPageResultSchema,
  TransferPageRequestSchema,
  TRANSFER_PAGES_BULK_MAX_PAGES,
} from './transfer-pages.js';

const UUID = '11111111-1111-4111-8111-111111111111';

describe('transfer-pages contracts (spec 350)', () => {
  it('accepts a well-formed single transfer request', () => {
    expect(
      TransferPageRequestSchema.parse({
        targetAccountId: UUID,
        idempotencyKey: 'req_abc12345',
      })
    ).toEqual({ targetAccountId: UUID, idempotencyKey: 'req_abc12345' });
  });

  it('rejects a non-uuid target and a malformed idempotency key', () => {
    expect(
      TransferPageRequestSchema.safeParse({
        targetAccountId: 'not-a-uuid',
        idempotencyKey: 'req_abc12345',
      }).success
    ).toBe(false);
    expect(
      TransferPageRequestSchema.safeParse({
        targetAccountId: UUID,
        idempotencyKey: 'short',
      }).success
    ).toBe(false);
    expect(
      TransferPageRequestSchema.safeParse({
        targetAccountId: UUID,
        idempotencyKey: 'has spaces in it ok?',
      }).success
    ).toBe(false);
  });

  it('bounds the bulk response at the page cap', () => {
    const result = {
      externalPageId: '123',
      pageName: 'Page',
      profilePictureUrl: null,
      sections: ['schedule'],
      reason: 'transferred',
    };
    expect(
      TransferAccountPagesResponseSchema.safeParse({
        success: true,
        sourceAccountId: UUID,
        targetAccountId: UUID,
        targetAccountName: 'Target',
        transferredCount: 1,
        totalCount: TRANSFER_PAGES_BULK_MAX_PAGES + 1,
        results: [result],
      }).success
    ).toBe(false);
  });

  it('rejects unknown reason codes and sections in results', () => {
    expect(
      TransferDestinationPageResultSchema.safeParse({
        reason: 'moved_probably',
        destination_ids: [],
        sections: ['schedule'],
      }).success
    ).toBe(false);
    expect(
      TransferDestinationPageResultSchema.safeParse({
        reason: 'transferred',
        destination_ids: [UUID],
        sections: ['publish_now'],
      }).success
    ).toBe(false);
  });

  it('keeps unknown followers null and rejects negative counts', () => {
    const base = {
      encryptedPageToken: 'ciphertext',
      pageName: 'Page',
      avatarUrl: null,
      refreshAvatar: false,
      category: null,
      tasks: ['CREATE_CONTENT'],
    };
    expect(
      TransferDestinationPageInputSchema.parse({
        ...base,
        currentFollowers: null,
      }).currentFollowers
    ).toBeNull();
    expect(
      TransferDestinationPageInputSchema.safeParse({
        ...base,
        currentFollowers: -1,
      }).success
    ).toBe(false);
  });
});
