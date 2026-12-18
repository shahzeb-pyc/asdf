/** @vitest-environment jsdom */
/**
 * AccountCard avatar (spec 170 F4): the Facebook profile photo must load
 * directly from its stored URL — never through the Vercel image optimiser
 * (`/_next/image`), which 402s on these URLs
 * (OPTIMIZED_IMAGE_REQUEST_PAYMENT_REQUIRED) and left every card on
 * initials. These tests pin the direct img element: the rendered src is the
 * stored URL verbatim, at 56px in the coloured status ring (spec 300:
 * Pages-card size), with the initials fallback intact when the URL is
 * absent or the image fails.
 */
import * as React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { AccountCard, type FacebookAccountItem } from './account-card';

const AVATAR_URL = 'https://graph.facebook.com/1234567890/picture?type=large';
const PAGE_AVATAR_URL = 'https://graph.facebook.com/0987654321/picture?type=small';

function makeAccount(
  overrides: Partial<FacebookAccountItem> = {}
): FacebookAccountItem {
  return {
    id: '11111111-1111-4111-a111-111111111111',
    fbAccountId: '1234567890',
    displayName: 'Shahzeb Malik',
    profilePictureUrl: AVATAR_URL,
    status: 'active',
    tokenExpiresAt: '2099-01-01T00:00:00.000Z',
    totalConnectedPagesCount: 0,
    createdAt: '2026-11-01T10:00:00.000Z',
    ...overrides,
  };
}

describe('AccountCard avatar (spec 170 F4, spec 300 size)', () => {
  it('renders the stored avatar URL directly, never via /_next/image', () => {
    const { container } = render(<AccountCard account={makeAccount()} />);
    const img = screen.getByTestId('account-avatar-img');
    expect(img.tagName).toBe('IMG');
    // A next/image optimiser URL would be /_next/image?url=... — the
    // direct load keeps the stored URL verbatim.
    expect(img.getAttribute('src')).toBe(AVATAR_URL);
    expect(container.innerHTML).not.toContain('/_next/image');
  });

  it('keeps the 56px circle and the connected status ring', () => {
    render(<AccountCard account={makeAccount()} />);
    const img = screen.getByTestId('account-avatar-img');
    expect(img.getAttribute('width')).toBe('56');
    expect(img.getAttribute('height')).toBe('56');
    expect(img.className).toContain('size-14');
    expect(img.className).toContain('rounded-full');
    expect(img.className).toContain('border-signal-operational');
  });

  it('falls back to initials when no avatar URL is stored', () => {
    render(
      <AccountCard
        account={makeAccount({ profilePictureUrl: null })}
      />
    );
    expect(screen.queryByTestId('account-avatar-img')).not.toBeInTheDocument();
    const initials = screen.getByTestId('account-avatar-initials');
    expect(initials).toHaveTextContent('SM');
    expect(initials.className).toContain('size-14');
    expect(initials.className).toContain('rounded-full');
    expect(initials.className).toContain('border-signal-operational');
  });

  it('falls back to initials when the avatar image fails to load', () => {
    render(<AccountCard account={makeAccount()} />);
    const img = screen.getByTestId('account-avatar-img');
    fireEvent.error(img);
    expect(screen.queryByTestId('account-avatar-img')).not.toBeInTheDocument();
    expect(screen.getByTestId('account-avatar-initials')).toHaveTextContent('SM');
  });

  it('shows initials when the avatar is forced into error', () => {
    render(<AccountCard account={makeAccount()} forceAvatarError />);
    expect(screen.queryByTestId('account-avatar-img')).not.toBeInTheDocument();
    expect(screen.getByTestId('account-avatar-initials')).toHaveTextContent('SM');
  });
});

describe('AccountCard pages-linked removal (spec 300)', () => {
  it('renders no pages-linked affordance, count, or linked-pages list even when pages are linked', () => {
    const { container } = render(
      <AccountCard
        account={makeAccount({
          totalConnectedPagesCount: 3,
          totalConnectedPages: [
            {
              id: 'page-1',
              pageName: 'Baby Boss Diaries',
              profilePictureUrl: PAGE_AVATAR_URL,
            },
            { id: 'page-2', pageName: 'Tech Resistance Daily', profilePictureUrl: null },
            { id: 'page-3', pageName: 'Future Chronicles', profilePictureUrl: null },
          ],
        })}
      />
    );
    expect(screen.queryByTestId('account-pages-toggle')).not.toBeInTheDocument();
    expect(screen.queryByTestId('account-pages-count')).not.toBeInTheDocument();
    expect(screen.queryByTestId('account-linked-pages-list')).not.toBeInTheDocument();
    expect(screen.queryByText('Baby Boss Diaries')).not.toBeInTheDocument();
    expect(screen.queryByText('Tech Resistance Daily')).not.toBeInTheDocument();
    expect(screen.queryByText('Future Chronicles')).not.toBeInTheDocument();
    expect(container.textContent).not.toMatch(/pages? linked/);
  });

  it('renders no pages-linked affordance when no pages are linked either', () => {
    render(<AccountCard account={makeAccount()} />);
    expect(screen.queryByTestId('account-pages-toggle')).not.toBeInTheDocument();
    expect(screen.queryByTestId('account-pages-count')).not.toBeInTheDocument();
    expect(screen.queryByText(/pages? linked/)).not.toBeInTheDocument();
  });

  it('keeps the title-size name, Connected date, health mark, and Disconnect in the footer', () => {
    render(<AccountCard account={makeAccount()} />);
    const name = screen.getByTestId('account-name');
    expect(name.className).toContain('text-lg');
    expect(name.className).toContain('font-bold');
    expect(screen.getByTestId('account-connected-date')).toHaveTextContent(
      'Connected Nov 1, 2026'
    );
    expect(screen.getByTestId('account-health-label')).toHaveTextContent('Connected');
    expect(screen.getByTestId('account-disconnect-button')).toBeInTheDocument();
    expect(screen.queryByTestId('account-reconnect-button')).not.toBeInTheDocument();
  });
});
