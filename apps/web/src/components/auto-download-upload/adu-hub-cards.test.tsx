/**
 * ADU hub cards — followers last-updated line (spec 162).
 *
 * The card shows "Updated <date time>" under the follower total
 * once the daily worker (or ADU creation) has stamped
 * followers_updated_at, in the config's posting timezone — and
 * nothing at all before the first stamp, never a faked time.
 * @vitest-environment jsdom
 */
import * as React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AduHubPage } from './adu-hub-page';

vi.mock('next/image', () => ({
  default: (props: { src?: string; alt?: string }) =>
    React.createElement('img', { src: props.src, alt: props.alt }),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
  useRouter: () => ({ push: pushMock, replace: vi.fn() }),
}));

vi.mock('@/components/billing/entitlement-provider', () => ({
  useSharedEntitlement: () => ({ entitlement: null, isLoading: false }),
}));

function renderHub() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AduHubPage subdomain="testws" />
    </QueryClientProvider>,
  );
}

// The card's navigation target, captured so the link tests can
// prove a link click never navigates while a card click does.
// vi.hoisted: the next/navigation mock factory runs before this
// file's top-level statements.
const { pushMock } = vi.hoisted(() => ({ pushMock: vi.fn() }));

function config(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cfg-1',
    destinationId: 'dest-1',
    destinationName: 'Ellie Blossom',
    destinationExternalId: 'fb-page-101',
    destinationAvatarUrl: null,
    sourcePlatform: 'tiktok',
    sourceUsername: 'someone',
    sourceIdentity: '@someone',
    sourceLink: 'https://tiktok.com/@someone',
    destinationStatus: 'active',
    accountName: 'Shahzeb Malik',
    status: 'active',
    displayStatus: 'Active',
    followersCount: 1000,
    followersGained: 5000,
    followersUpdatedAt: '2026-11-10T22:00:00.000Z',
    timezone: 'Asia/Karachi',
    createdAt: '2026-10-12T00:00:00.000Z',
    postedCount: 3,
    pendingCount: 1,
    failedCount: 0,
    postedToday: 1,
    pendingToday: 0,
    failedToday: 0,
    postsPerDay: 3,
    ...overrides,
  };
}

function stubFetch(configs: unknown[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        configs,
        stats: { totalPages: configs.length, activePages: configs.length, followersGained: 4000, totalFollowers: 5000, errorPages: 0 },
        totalPages: 1,
        migrationMissing: false,
      }),
    }))
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AduHubPage followers last-updated (spec 162)', () => {
  it('shows when the stored total was last updated, in the posting timezone', async () => {
    stubFetch([config()]);
    renderHub();
    // 22:00 UTC = 03:00 next day in Asia/Karachi.
    const line = await screen.findByTestId('adu-page-followers-updated');
    expect(line.textContent).toContain('Updated 11 Nov 2026, 03:00');
  });

  it('shows no Updated line before the first stamp (timestamp null)', async () => {
    stubFetch([config({ followersUpdatedAt: null })]);
    renderHub();
    await screen.findByTestId('adu-page-followers-line');
    expect(screen.queryByTestId('adu-page-followers-updated')).toBeNull();
  });

  it('unknown current shows no followers line and no gained (spec 347)', async () => {
    stubFetch([config({ followersCount: null, followersGained: null, followersUpdatedAt: null })]);
    renderHub();
    await screen.findByTestId('adu-page-card-cfg-1');
    expect(screen.queryByTestId('adu-page-followers-line')).toBeNull();
    expect(screen.queryByTestId('adu-page-followers-gained')).toBeNull();
  });

  it('known current with unknown baseline shows the count, no gained (spec 347)', async () => {
    stubFetch([config({ followersCount: null, followersGained: 5000 })]);
    renderHub();
    const line = await screen.findByTestId('adu-page-followers-line');
    expect(line.textContent).toContain('5,000');
    expect(screen.queryByTestId('adu-page-followers-gained')).toBeNull();
  });

  it('shows a Facebook link to the page, opening in a new tab', async () => {
    stubFetch([config()]);
    renderHub();
    const link = await screen.findByTestId('adu-page-facebook-link');
    expect(link).toHaveTextContent('Facebook');
    expect(link.getAttribute('href')).toBe('https://www.facebook.com/fb-page-101');
    expect(link.getAttribute('target')).toBe('_blank');
  });

  it('clicking the Facebook link does not navigate, clicking the card does', async () => {
    stubFetch([config()]);
    renderHub();
    await screen.findByTestId('adu-page-facebook-link');
    fireEvent.click(screen.getByTestId('adu-page-facebook-link'));
    expect(pushMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('adu-page-card-cfg-1'));
    expect(pushMock).toHaveBeenCalledWith('/tenant/testws/auto-download-upload/cfg-1');
  });
});
