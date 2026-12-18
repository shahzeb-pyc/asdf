/**
 * Client Pages schemas (spec 280): the list/detail responses must
 * parse for pages in every spec-155 status, and the client status
 * enum must never drift from the contracts enum again.
 *
 * The parse test fails on the pre-fix client enum (which knew only
 * the original six statuses): a workspace whose visible pages are
 * all `check_developer_app` had its whole list rejected client-side
 * with "The server returned data in an unexpected shape."
 */

import { describe, expect, it } from 'vitest';

import { FacebookPageStatusSchema as ContractsFacebookPageStatusSchema } from '@fbuploadpro/contracts';

import {
  DiscoveredPageSchema,
  FacebookPageStatusSchema,
  ListFacebookPagesResponseSchema,
} from './pages';

/** The six spec-155 detail statuses (contracts enum is the authority). */
const SPEC_155_STATUSES = [
  'page_not_accessible',
  'missing_page_access',
  'missing_permission',
  'check_developer_app',
  'account_suspended',
  '2fa_required_on_BM',
] as const;

function pageWithStatus(status: string, index: number) {
  return {
    id: `11111111-1111-4111-8111-1111111111${String(index).padStart(2, '0')}`,
    facebookAccountId: '22222222-2222-4222-8222-222222222222',
    fbPageId: `1000000000000${String(index).padStart(2, '0')}`,
    pageName: `Status Page ${index}`,
    profilePictureUrl: null,
    category: 'Business Page',
    timezone: 'UTC',
    startingFollowers: 100,
    currentFollowers: 120,
    followersGained: 20,
    followersCount: 120,
    status,
    tasks: [],
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
  };
}

describe('FacebookPageStatusSchema (spec 280)', () => {
  it('parses a list response with a page in each of the six spec-155 statuses', () => {
    const pages = SPEC_155_STATUSES.map((status, i) =>
      pageWithStatus(status, i + 1)
    );
    const parsed = ListFacebookPagesResponseSchema.safeParse({
      pages,
      total: pages.length,
      page: 1,
      limit: 30,
      totalPages: 1,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.pages.map((p) => p.status)).toEqual([
        ...SPEC_155_STATUSES,
      ]);
    }
  });

  it('still rejects an unknown status instead of passing anything through', () => {
    const parsed = ListFacebookPagesResponseSchema.safeParse({
      pages: [pageWithStatus('bogus_status', 1)],
      total: 1,
    });
    expect(parsed.success).toBe(false);
  });

  it('stays identical to the contracts enum, in both directions', () => {
    const client = [...FacebookPageStatusSchema.options].sort();
    const contracts = [...ContractsFacebookPageStatusSchema.options].sort();
    expect(client).toEqual(contracts);
    for (const status of SPEC_155_STATUSES) {
      expect(FacebookPageStatusSchema.options).toContain(status);
      expect(ContractsFacebookPageStatusSchema.options).toContain(status);
    }
  });
});

describe('DiscoveredPageSchema followers (spec 346)', () => {
  const base = {
    fbPageId: 'page_1',
    pageName: 'Page One',
    profilePictureUrl: null,
    category: null,
    tasks: [],
    isImported: false,
  };

  it('parses null and absent followers as unknown, and a real 0 as 0', () => {
    const unknown = DiscoveredPageSchema.parse({
      ...base,
      currentFollowers: null,
      followersCount: null,
    });
    expect(unknown.currentFollowers).toBeNull();
    expect(unknown.followersCount).toBeNull();

    const absent = DiscoveredPageSchema.parse(base);
    expect(absent.currentFollowers).toBeNull();
    expect(absent.followersCount).toBeNull();

    const realZero = DiscoveredPageSchema.parse({
      ...base,
      currentFollowers: 0,
      followersCount: 0,
    });
    expect(realZero.currentFollowers).toBe(0);
    expect(realZero.followersCount).toBe(0);
  });
});
