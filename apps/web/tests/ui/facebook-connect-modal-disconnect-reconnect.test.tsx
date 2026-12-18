/**
 * Facebook connect modal — reconnect after disconnect (spec 316).
 *
 * The modal polls the accounts list while the magic link waits. When
 * the reconnected account comes back from a deliberately disconnected
 * baseline, the poll must report a fresh connect — and the modal toast
 * must read "John Doe connected", not "already connected — session
 * refreshed". Mounted test: the magic flow is driven with fake timers
 * and a mocked API client, mirroring instagram-connect-modal-magic.
 */
import React from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';

const apiPost = vi.fn();
const apiGet = vi.fn();

vi.mock('@/lib/api', () => ({
  api: {
    get: (...args: unknown[]) => apiGet(...args),
    post: (...args: unknown[]) => apiPost(...args),
  },
  buildTenantApiPath: (subdomain: string, path: string) =>
    `/api/tenant/${encodeURIComponent(subdomain)}${path.startsWith('/') ? path : `/${path}`}`,
  isApiError: (err: unknown) =>
    Boolean(err && typeof err === 'object' && 'code' in (err as Record<string, unknown>)),
}));

import { ConnectAccountModal } from '@/components/accounts/connect-account-modal';

const JOHN_ID = '11111111-1111-4111-a111-111111111111';

function johnView(status: 'disconnected' | 'active', updatedAt: string) {
  return {
    id: JOHN_ID,
    fbAccountId: 'fb-john',
    displayName: 'John Doe',
    profilePictureUrl: null,
    status,
    tokenExpiresAt: null,
    totalConnectedPagesCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt,
  };
}

describe('ConnectAccountModal reconnect after disconnect (spec 316)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    apiPost.mockResolvedValue({
      success: true,
      magicUrl: 'http://localhost:3000/connect/facebook?token=magic_123',
      expiresAt: '2026-12-11T16:30:00.000Z',
      expiresInSeconds: 900,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('toasts "John Doe connected" when a disconnected account reconnects via the magic poll', async () => {
    const onConnectionNotice = vi.fn();
    const onAccountConnected = vi.fn();
    const onOpenChange = vi.fn();

    // First poll tick sees the disconnected baseline; later ticks see
    // the reconnected account.
    apiGet
      .mockResolvedValueOnce({
        accounts: [johnView('disconnected', '2026-01-01T00:00:00.000Z')],
        total: 1,
        totalPages: 1,
      })
      .mockResolvedValue({
        accounts: [johnView('active', '2026-02-01T00:00:00.000Z')],
        total: 1,
        totalPages: 1,
      });

    render(
      <ConnectAccountModal
        subdomain="acme"
        open
        onOpenChange={onOpenChange}
        onAccountConnected={onAccountConnected}
        onConnectionNotice={onConnectionNotice}
        existingAccountIds={[JOHN_ID]}
        initialAccounts={[johnView('disconnected', '2026-01-01T00:00:00.000Z')]}
      />
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('connect-option-magic'));
    });
    expect(screen.getByTestId('magic-url-input')).toHaveValue(
      'http://localhost:3000/connect/facebook?token=magic_123'
    );

    // Tick 1 establishes the full-list baseline (disconnected) and
    // never matches; tick 2 sees the reconnected account.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(onConnectionNotice).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });

    expect(onConnectionNotice).toHaveBeenCalledTimes(1);
    expect(onConnectionNotice).toHaveBeenCalledWith({
      type: 'success',
      message: 'John Doe connected',
      accountId: JOHN_ID,
    });
    expect(onAccountConnected).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
