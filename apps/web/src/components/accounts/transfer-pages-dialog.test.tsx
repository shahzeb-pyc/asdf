/** @vitest-environment jsdom */
/**
 * Transfer pages dialog (spec 350): picker excludes the source
 * account, expired accounts are disabled with the reason, a blocked
 * result renders its plain-language reason, and bulk renders the
 * per-page result list with the summary.
 */
import * as React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const apiGet = vi.fn();
const apiPost = vi.fn();

vi.mock('@/lib/api', () => ({
  api: {
    get: (...args: unknown[]) => apiGet(...args),
    post: (...args: unknown[]) => apiPost(...args),
  },
  buildTenantApiPath: (subdomain: string, path: string) =>
    `/api/tenant/${subdomain}${path}`,
  buildUrl: (path: string, query?: Record<string, unknown>) =>
    query
      ? `${path}?${new URLSearchParams(
          Object.entries(query).map(([k, v]) => [k, String(v)])
        ).toString()}`
      : path,
  isApiError: () => false,
}));
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }));

import {
  TransferPagesDialog,
  transferReasonCopy,
} from './transfer-pages-dialog';
import type { FacebookAccountItem } from './account-card';

const SRC = '33333333-3333-4333-8333-333333333333';
const TGT = '44444444-4444-4444-8444-444444444444';
const EXP = '55555555-5555-4555-8555-555555555555';
const DEST = 'a0000000-0000-4000-8000-000000000001';

function account(
  overrides: Partial<FacebookAccountItem> = {}
): FacebookAccountItem {
  return {
    id: TGT,
    fbAccountId: '999',
    displayName: 'Jordan Lee',
    profilePictureUrl: null,
    status: 'active',
    tokenExpiresAt: '2099-01-01T00:00:00.000Z',
    totalConnectedPagesCount: 0,
    createdAt: '2026-12-10T10:00:00.000Z',
    ...overrides,
  };
}

function mockAccounts() {
  apiGet.mockResolvedValue({
    accounts: [
      account({ id: SRC, displayName: 'Alex Morgan' }),
      account(),
      account({
        id: EXP,
        displayName: 'Taylor Reed',
        status: 'expired',
        tokenExpiresAt: '2020-01-01T00:00:00.000Z',
      }),
    ],
    total: 3,
  });
}

beforeEach(() => {
  apiGet.mockReset();
  apiPost.mockReset();
  mockAccounts();
});

describe('TransferPagesDialog (spec 350)', () => {
  it('picker excludes source and disables expired accounts', async () => {
    render(
      <TransferPagesDialog
        subdomain="acme"
        open
        onOpenChange={() => {}}
        target={{
          mode: 'single',
          destinationId: DEST,
          pageName: 'Morning Kitchen Recipes',
          sourceAccountId: SRC,
          sourceAccountName: 'Alex Morgan',
        }}
      />
    );
    expect(await screen.findByTestId(`transfer-account-${TGT}`)).toBeTruthy();
    expect(screen.queryByTestId(`transfer-account-${SRC}`)).toBeNull();
    const expired = screen.getByTestId(`transfer-account-${EXP}`);
    expect((expired as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Session expired')).toBeTruthy();
    expect(
      screen.getByText(/copies move together/)
    ).toBeTruthy();
  });

  it('single blocked result renders the conflict reason', async () => {
    apiPost.mockResolvedValue({
      success: false,
      result: {
        externalPageId: '1001',
        pageName: 'Morning Kitchen Recipes',
        profilePictureUrl: null,
        sections: ['schedule'],
        reason: 'conflict_existing_copy',
      },
      targetAccountId: TGT,
      targetAccountName: 'Jordan Lee',
    });
    render(
      <TransferPagesDialog
        subdomain="acme"
        open
        onOpenChange={() => {}}
        target={{
          mode: 'single',
          destinationId: DEST,
          pageName: 'Morning Kitchen Recipes',
          sourceAccountId: SRC,
          sourceAccountName: 'Alex Morgan',
        }}
      />
    );
    fireEvent.click(await screen.findByTestId(`transfer-account-${TGT}`));
    fireEvent.click(screen.getByTestId('transfer-submit-btn'));
    expect(
      await screen.findByText('This page is added more than once')
    ).toBeTruthy();
    expect(screen.getByText(/duplicate copies/)).toBeTruthy();
    expect(screen.getByText(/Nothing was moved/)).toBeTruthy();
    expect(apiPost).toHaveBeenCalledWith(
      `/api/tenant/acme/pages/${DEST}/transfer`,
      expect.objectContaining({ targetAccountId: TGT }),
      expect.anything()
    );
  });

  it('single success renders transferred state and notifies caller', async () => {
    const onTransferred = vi.fn();
    apiPost.mockResolvedValue({
      success: true,
      result: {
        externalPageId: '1001',
        pageName: 'Morning Kitchen Recipes',
        profilePictureUrl: null,
        sections: ['schedule', 'adu'],
        reason: 'transferred',
      },
      targetAccountId: TGT,
      targetAccountName: 'Jordan Lee',
    });
    render(
      <TransferPagesDialog
        subdomain="acme"
        open
        onOpenChange={() => {}}
        onTransferred={onTransferred}
        target={{
          mode: 'single',
          destinationId: DEST,
          pageName: 'Morning Kitchen Recipes',
          sourceAccountId: SRC,
          sourceAccountName: 'Alex Morgan',
        }}
      />
    );
    fireEvent.click(await screen.findByTestId(`transfer-account-${TGT}`));
    fireEvent.click(screen.getByTestId('transfer-submit-btn'));
    expect(await screen.findByText('Page transferred')).toBeTruthy();
    await waitFor(() => expect(onTransferred).toHaveBeenCalledTimes(1));
  });

  it('bulk renders per-page results and summary', async () => {
    apiPost.mockResolvedValue({
      success: false,
      sourceAccountId: SRC,
      targetAccountId: TGT,
      targetAccountName: 'Jordan Lee',
      transferredCount: 1,
      totalCount: 2,
      results: [
        {
          externalPageId: '1001',
          pageName: 'Page One',
          profilePictureUrl: null,
          sections: ['schedule'],
          reason: 'transferred',
        },
        {
          externalPageId: '1002',
          pageName: 'Page Two',
          profilePictureUrl: null,
          sections: ['adu'],
          reason: 'not_on_target_account',
        },
      ],
    });
    render(
      <TransferPagesDialog
        subdomain="acme"
        open
        onOpenChange={() => {}}
        target={{
          mode: 'bulk',
          sourceAccount: account({ id: SRC, displayName: 'Alex Morgan' }),
        }}
      />
    );
    fireEvent.click(await screen.findByTestId(`transfer-account-${TGT}`));
    fireEvent.click(screen.getByTestId('transfer-submit-btn'));
    expect(await screen.findByText(/1 of 2 pages transferred/)).toBeTruthy();
    expect(screen.getByTestId('transfer-result-1001')).toBeTruthy();
    expect(screen.getByTestId('transfer-result-1002')).toBeTruthy();
    expect(
      screen.getByText(
        "Jordan Lee doesn't have access to this page on Facebook"
      )
    ).toBeTruthy();
  });

  it('reason copy names the target and says nothing moved', () => {
    for (const reason of [
      'conflict_existing_copy',
      'not_on_target_account',
      'publishing_in_flight',
      'cap_reached',
    ] as const) {
      expect(transferReasonCopy(reason, 'Jordan Lee').detail).toContain(
        'Nothing was moved'
      );
    }
  });
});
