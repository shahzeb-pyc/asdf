/** @vitest-environment jsdom */
/**
 * ADU detail page — lazy tabs, targeted updates, reels pagination
 * (adu-opt-c F13/F14/F15/F17/F18/F19).
 *
 * Behavioural pins, not markup: an Overview landing fetches the
 * config only; the Reels tab fetches on first visit and pages with
 * keepPreviousData; a caption save never sends an empty caption and
 * never refetches; expanding a card prefills its draft, and skip/delete
 * remove the row locally and expand the next reel; a config failure
 * after reels loaded does not discard the reels; Insights receives
 * the config timezone.
 */
import * as React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AduDetailPage } from './adu-detail-page';

const navMocks = vi.hoisted(() => ({
  searchParams: new URLSearchParams(''),
  push: vi.fn(),
  replace: vi.fn(),
}));

vi.mock('next/image', () => ({
  default: (props: { src?: string; alt?: string }) =>
    React.createElement('img', { src: props.src, alt: props.alt }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: navMocks.push, replace: navMocks.replace }),
  useSearchParams: () => navMocks.searchParams,
}));

vi.mock('@/components/pages/dedicated', () => ({
  PageTabInsights: ({ pageTimezone }: { pageTimezone?: string }) => (
    <div data-testid="page-tab-insights">tz:{pageTimezone ?? 'none'}</div>
  ),
}));

const BASE = '/api/tenant/testws/auto-download-upload/cfg-1';

function makeConfig(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cfg-1',
    destinationId: 'dest-1',
    destinationName: 'Ellie Blossom',
    destinationExternalId: 'fb-page-101',
    destinationAvatarUrl: null,
    accountName: 'Shahzeb Malik',
    accountAvatarUrl: null,
    sourcePlatform: 'tiktok',
    sourceUsername: 'someone',
    sourceLink: 'https://tiktok.com/@someone',
    sourceIdentity: '@someone',
    timezone: 'Asia/Karachi',
    postsPerDay: 3,
    scheduleType: 'dailyrandom',
    postingTimes: ['09:00', '13:00', '18:00'],
    status: 'active',
    syncStatus: 'synced',
    displayStatus: 'Active posting',
    destinationStatus: 'active',
    destinationFbStatus: null,
    alert: null,
    followersCount: 1000,
    followersGained: 5000,
    followersUpdatedAt: null,
    createdAt: '2026-10-12T00:00:00.000Z',
    postedCount: 3,
    pendingCount: 2,
    failedCount: 0,
    postedToday: 1,
    pendingToday: 2,
    failedToday: 0,
    ...overrides,
  };
}

const REEL1 = { id: 'r1', source_reel_id: 'sr-1', caption: 'First caption', media_url: 'https://example.com/r1.mp4', status: 'downloaded', downloaded_at: '2026-11-12T10:00:00.000Z' };
const REEL2 = { id: 'r2', source_reel_id: 'sr-2', caption: 'Second caption', media_url: null, status: 'downloaded', downloaded_at: '2026-11-12T09:00:00.000Z' };
const REEL3 = { id: 'r3', source_reel_id: 'sr-3', caption: 'Third caption', media_url: null, status: 'downloaded', downloaded_at: '2026-11-12T08:00:00.000Z' };

function jsonResponse(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body };
}

interface FetchCall {
  url: string;
  method: string;
  body?: unknown;
}

/** `failPatch`: a config PATCH (e.g. the automation switch) 500s. `config`: overrides for the fetched config. `deferPatch`: hold config PATCHes until `releasePatch()` is called, so a second click can land while the first request is in flight. */
function setupFetch(opts: { failPatch?: boolean; config?: Record<string, unknown>; deferPatch?: boolean } = {}) {
  const calls: FetchCall[] = [];
  const patchReleasers: Array<() => void> = [];
  const fetchMock = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(init.body) : undefined });
    if (url === BASE && method === 'GET') {
      return jsonResponse({ config: makeConfig(opts.config ?? {}) });
    }
    if (url === BASE && method === 'PATCH') {
      if (opts.failPatch) return jsonResponse({ error: 'Boom.' }, false, 500);
      if (opts.deferPatch) {
        await new Promise<void>((resolve) => {
          patchReleasers.push(resolve);
        });
      }
      const body = init?.body ? JSON.parse(init.body) : {};
      return jsonResponse({
        config: makeConfig({ ...(opts.config ?? {}), ...(body.status ? { status: body.status } : {}) }),
      });
    }
    if (url === `${BASE}/reels` && method === 'POST') return jsonResponse({ queued: true });
    if (url.startsWith(`${BASE}/reels?`) && method === 'GET') {
      const page = new URL(url, 'http://x').searchParams.get('page');
      if (page === '2') {
        return jsonResponse({ reels: [REEL3], page: 2, pageSize: 24, total: 26, totalPages: 2 });
      }
      return jsonResponse({ reels: [REEL1, REEL2], page: 1, pageSize: 24, total: 26, totalPages: 2 });
    }
    if (url === `${BASE}/failed`) return jsonResponse({ jobs: [] });
    if (url.startsWith(`${BASE}/reels/`) && method === 'PATCH') return jsonResponse({ updated: true });
    if (url.startsWith(`${BASE}/reels/`) && method === 'POST') return jsonResponse({ skipped: true });
    if (url.startsWith(`${BASE}/reels/`) && method === 'DELETE') return jsonResponse({ deleted: true });
    return jsonResponse({ error: `not mocked: ${method} ${url}` }, false, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return {
    calls,
    fetchMock,
    releasePatch: () => {
      patchReleasers.splice(0).forEach((resolve) => resolve());
    },
  };
}

function renderPage() {
  return render(<AduDetailPage subdomain="testws" configId="cfg-1" />);
}

async function openReelsTab() {
  // Radix TabsTrigger activates on mousedown, which fireEvent.click
  // never fires — use a real user click for tab switches.
  await userEvent.setup().click(screen.getByTestId('adu-detail-tab-reels-btn'));
  // Nothing is expanded on first visit (spec 179), so wait on the
  // pagination label instead of any editor content.
  await screen.findByTestId('adu-reels-page-label');
}

// The card is the only way into the editor (spec 179): click the
// compact card, then the caption editor belongs to that reel.
function expandCard(caption: string) {
  fireEvent.click(screen.getByRole('button', { name: new RegExp(caption) }));
}

async function clickTab(testId: string) {
  await userEvent.setup().click(screen.getByTestId(testId));
}

function getCalls(calls: FetchCall[], method: string, urlPrefix: string) {
  return calls.filter((c) => c.method === method && c.url.startsWith(urlPrefix));
}

describe('AduDetailPage (adu-opt-c)', { timeout: 20000 }, () => {
  beforeEach(() => {
    vi.clearAllMocks();
    navMocks.searchParams = new URLSearchParams('');
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('F13: an Overview landing fetches the config only — no reels, no failed jobs', async () => {
    const { calls } = setupFetch();
    renderPage();
    await screen.findByText('Ellie Blossom');
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`GET ${BASE}`]);
  });

  it('F13/F15: first Reels visit fetches page 1; a page turn fetches page 2 and keeps page-1 rows visible while loading', async () => {
    const { calls } = setupFetch();
    renderPage();
    await screen.findByText('Ellie Blossom');
    await openReelsTab();
    expect(screen.getByTestId('adu-reels-page-label')).toHaveTextContent('Page 1 of 2 · 26 reels');
    expect(getCalls(calls, 'GET', `${BASE}/reels?`)).toHaveLength(1);
    expect(getCalls(calls, 'GET', `${BASE}/failed`)).toHaveLength(0);

    fireEvent.click(screen.getByTestId('adu-reels-next-page'));
    // keepPreviousData: the page-1 rows are still on screen while
    // the page-2 fetch is in flight.
    expect(screen.getAllByText('First caption').length).toBeGreaterThan(0);
    await screen.findByText('Page 2 of 2 · 26 reels');
    expect(screen.getAllByText('Third caption').length).toBeGreaterThan(0);
    expect(getCalls(calls, 'GET', `${BASE}/reels?page=2`)).toHaveLength(1);
  });

  it('F13: a ?tab=reels landing fetches reels on mount, still no failed jobs', async () => {
    navMocks.searchParams = new URLSearchParams('tab=reels');
    const { calls } = setupFetch();
    renderPage();
    await screen.findByTestId('adu-reels-page-label');
    expect(getCalls(calls, 'GET', `${BASE}/reels?`)).toHaveLength(1);
    expect(getCalls(calls, 'GET', `${BASE}/failed`)).toHaveLength(0);
  });

  it('F13: the Failed tab fetches failed jobs on first visit only', async () => {
    const { calls } = setupFetch();
    renderPage();
    await screen.findByText('Ellie Blossom');
    await clickTab('adu-detail-tab-failed-btn');
    await screen.findByText('No Failed Posts Found');
    expect(getCalls(calls, 'GET', `${BASE}/failed`)).toHaveLength(1);
    expect(getCalls(calls, 'GET', `${BASE}/reels?`)).toHaveLength(0);
  });

  it('F19/F14: the caption draft starts from the expanded reel, and Save sends that caption with no refetch', async () => {
    const { calls } = setupFetch();
    renderPage();
    await screen.findByText('Ellie Blossom');
    await openReelsTab();
    // Clicking the card expands it in place: its caption is the
    // draft — never an empty string that would wipe it on save.
    expandCard('First caption');
    expect(screen.getByDisplayValue('First caption')).toBeInTheDocument();
    const getsBefore = getCalls(calls, 'GET', BASE).length;
    fireEvent.click(screen.getByRole('button', { name: 'Save Caption' }));
    await screen.findByText('Caption saved.');
    const patch = calls.find((c) => c.method === 'PATCH' && c.url === `${BASE}/reels/r1`);
    expect(patch?.body).toEqual({ caption: 'First caption' });
    expect(getCalls(calls, 'GET', BASE).length).toBe(getsBefore);
    expect(getCalls(calls, 'GET', `${BASE}/reels?`).length).toBe(1);
    expect(screen.getAllByText('First caption').length).toBeGreaterThan(0);
  });

  it('F19/F14: Skip removes the row locally, expands the next reel, and never refetches', async () => {
    const { calls } = setupFetch();
    renderPage();
    await screen.findByText('Ellie Blossom');
    await openReelsTab();
    expandCard('First caption');
    const getsBefore = calls.filter((c) => c.method === 'GET').length;
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    await screen.findByText('Reel skipped.');
    expect(calls.find((c) => c.method === 'POST' && c.url === `${BASE}/reels/r1`)?.body).toEqual({ action: 'skip' });
    // The skipped reel is gone; the next reel expands with ITS
    // caption — a later save cannot 400 on the skipped reel.
    expect(screen.queryByText('First caption')).not.toBeInTheDocument();
    expect(await screen.findByDisplayValue('Second caption')).toBeInTheDocument();
    expect(calls.filter((c) => c.method === 'GET').length).toBe(getsBefore);
  });

  it('F19/F14: Delete removes the row locally and expands the next reel', async () => {
    setupFetch();
    renderPage();
    await screen.findByText('Ellie Blossom');
    await openReelsTab();
    expandCard('First caption');
    // Spec 295: the page header button is "Remove page" now, so the
    // reel card's "Delete" is the only one; it removes the reel.
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove reel' }));
    await screen.findByText('Reel removed.');
    expect(screen.queryByText('First caption')).not.toBeInTheDocument();
    expect(await screen.findByDisplayValue('Second caption')).toBeInTheDocument();
  });

  it('Spec 179: Escape collapses the expanded card and the compact card returns', async () => {
    setupFetch();
    renderPage();
    await screen.findByText('Ellie Blossom');
    await openReelsTab();
    expandCard('First caption');
    expect(screen.getByDisplayValue('First caption')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId('adu-reels-grid'), { key: 'Escape' });
    expect(screen.queryByDisplayValue('First caption')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /First caption/ })).toBeInTheDocument();
  });

  it('Spec 179: the Close editor button collapses the expanded card', async () => {
    setupFetch();
    renderPage();
    await screen.findByText('Ellie Blossom');
    await openReelsTab();
    expandCard('First caption');
    fireEvent.click(screen.getByRole('button', { name: 'Close editor' }));
    expect(screen.queryByDisplayValue('First caption')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /First caption/ })).toBeInTheDocument();
  });

  it('F17: a failed automation PATCH shows the error and keeps the reels on screen', async () => {
    const { calls } = setupFetch({ failPatch: true });
    renderPage();
    await screen.findByText('Ellie Blossom');
    await openReelsTab();
    // The automation toggle PATCHes the config; the 500 surfaces as
    // an error banner and the loaded reels stay on screen.
    await userEvent.setup().click(screen.getByRole('switch', { name: /Automation/ }));
    expect(await screen.findByText('Something went wrong')).toBeInTheDocument();
    expect(screen.getByText('Boom.')).toBeInTheDocument();
    expect(screen.getAllByText('First caption').length).toBeGreaterThan(0);
    expect(calls.find((c) => c.method === 'PATCH' && c.url === BASE)).toBeDefined();
  });

  it('Spec 255: double-clicking the automation switch fires exactly one PATCH and shows Updating... while pending', async () => {
    const { calls, releasePatch } = setupFetch({ deferPatch: true });
    renderPage();
    await screen.findByText('Ellie Blossom');
    const toggle = screen.getByRole('switch', { name: /Automation/ });
    // Two clicks in the same tick: the second lands while the first
    // PATCH is still in flight.
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    // Exactly one request for the two clicks.
    expect(calls.filter((c) => c.method === 'PATCH' && c.url === BASE)).toHaveLength(1);
    // Explicit working state while pending, and the switch is disabled
    // so no further click can fire. (The label reads "Automation
    // Updating..." — match by test id, not by the bare word.)
    expect(screen.getByTestId('adu-automation-label')).toHaveTextContent('Updating...');
    expect(toggle).toBeDisabled();
    // Release: the returned config flips the switch, still one PATCH.
    releasePatch();
    await screen.findByText('Automation saved.');
    expect(screen.getByTestId('adu-automation-label')).toHaveTextContent('Automation Paused');
    expect(toggle).toBeEnabled();
    expect(calls.filter((c) => c.method === 'PATCH' && c.url === BASE)).toHaveLength(1);
  });

  it('Spec 255: a failed automation PATCH leaves the switch at its previous state and re-enables it', async () => {
    const { calls } = setupFetch({ failPatch: true });
    renderPage();
    await screen.findByText('Ellie Blossom');
    const toggle = screen.getByRole('switch', { name: /Automation/ });
    await userEvent.setup().click(toggle);
    expect(await screen.findByText('Something went wrong')).toBeInTheDocument();
    expect(screen.getByTestId('adu-automation-label')).toHaveTextContent('Automation Active');
    expect(toggle).toBeEnabled();
    expect(calls.filter((c) => c.method === 'PATCH' && c.url === BASE)).toHaveLength(1);
  });

  it('F18: Insights receives the config timezone, not UTC', async () => {
    setupFetch();
    renderPage();
    await screen.findByText('Ellie Blossom');
    await clickTab('adu-detail-tab-insights-btn');
    expect(await screen.findByTestId('page-tab-insights')).toHaveTextContent('tz:Asia/Karachi');
  });

  it('return links: hub page 2 + filters are carried back — the Back link keeps page, search, sort and status, and drops tab', async () => {
    navMocks.searchParams = new URLSearchParams('page=2&q=ellie&status=Active&sort=Most+Followers&tab=reels');
    setupFetch();
    renderPage();
    await screen.findByText('Ellie Blossom');
    const expected = '/tenant/testws/auto-download-upload?q=ellie&status=Active&sort=Most+Followers&page=2';
    expect(screen.getByRole('link', { name: 'Back' }).getAttribute('href')).toBe(expected);
    // Spec 295: no breadcrumb line and no "Back to Hub" button any more.
    expect(screen.queryByRole('link', { name: 'Auto Download/Upload' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Back to Hub' })).not.toBeInTheDocument();
  });

  it('return links: a filtered page-1 hub keeps the filter and adds no page param', async () => {
    navMocks.searchParams = new URLSearchParams('status=Active');
    setupFetch();
    renderPage();
    await screen.findByText('Ellie Blossom');
    const expected = '/tenant/testws/auto-download-upload?status=Active';
    expect(screen.getByRole('link', { name: 'Back' }).getAttribute('href')).toBe(expected);
  });

  it('return links: no hub query on the detail URL keeps the bare hub path', async () => {
    setupFetch();
    renderPage();
    await screen.findByText('Ellie Blossom');
    const expected = '/tenant/testws/auto-download-upload';
    expect(screen.getByRole('link', { name: 'Back' }).getAttribute('href')).toBe(expected);
  });

  it('Spec 295: status is a pill next to the title; the account is shown exactly once as its own Connected via row', async () => {
    setupFetch();
    renderPage();
    await screen.findByText('Ellie Blossom');
    const mark = screen.getByTestId('adu-detail-status-mark');
    expect(mark).toHaveTextContent('Active posting');
    expect(mark).toHaveAttribute('data-status', 'operational');
    // The pill sits in the title row, next to the heading.
    expect(screen.getByTestId('adu-detail-title-row')).toContainElement(mark);
    expect(mark.className).toContain('rounded-full');
    // The account name appears once, in its own row — no "Connected
    // via" in the meta line and no "Owner:" anywhere.
    expect(screen.getAllByText('Connected via')).toHaveLength(1);
    expect(screen.getByTestId('adu-detail-account-row')).toHaveTextContent('Shahzeb Malik');
    expect(screen.queryByText(/Owner:/)).not.toBeInTheDocument();
    // The source links are chips.
    for (const name of ['Facebook Page', 'Source: @someone']) {
      expect(screen.getByRole('link', { name }).className).toContain('rounded-full');
    }
  });

  it('Spec 295: followers carry the people icon and the gain tucks beside the count; no gain item when zero', async () => {
    setupFetch();
    renderPage();
    await screen.findByText('Ellie Blossom');
    // Fixture: followersCount 1000, followersGained 5000 — current
    // 5,000, net gain +4,000.
    const followers = screen.getByTestId('adu-detail-followers');
    expect(followers).toHaveTextContent('5,000 followers');
    expect(followers).toHaveTextContent('+4,000 gained');
    // People icon + up arrow.
    expect(followers.querySelectorAll('svg')).toHaveLength(2);
  });

  it('Spec 295: no gained item when the page has not grown', async () => {
    setupFetch({ config: { followersCount: 1000, followersGained: 1000 } });
    renderPage();
    await screen.findByText('Ellie Blossom');
    const followers = screen.getByTestId('adu-detail-followers');
    expect(followers).toHaveTextContent('1,000 followers');
    expect(followers).not.toHaveTextContent('gained');
    expect(followers.querySelectorAll('svg')).toHaveLength(1);
  });

  it('Spec 347: unknown current shows no followers meta and an em-dash gained tile', async () => {
    setupFetch({ config: { followersCount: null, followersGained: null } });
    renderPage();
    await screen.findByText('Ellie Blossom');
    expect(screen.queryByTestId('adu-detail-followers')).toBeNull();
    const tile = screen.getByText('Followers Gained').parentElement;
    expect(tile?.textContent).toContain('—');
    expect(tile?.textContent).not.toContain('0');
  });

  it('Spec 347: known current with unknown baseline shows the count, no gained, em-dash tile', async () => {
    setupFetch({ config: { followersCount: null, followersGained: 5000 } });
    renderPage();
    await screen.findByText('Ellie Blossom');
    const followers = screen.getByTestId('adu-detail-followers');
    expect(followers).toHaveTextContent('5,000 followers');
    expect(followers).not.toHaveTextContent('gained');
    const tile = screen.getByText('Followers Gained').parentElement;
    expect(tile?.textContent).toContain('—');
  });

  it('Spec 295: Remove page opens the corrected dialog; Cancel closes it', async () => {
    setupFetch();
    renderPage();
    await screen.findByText('Ellie Blossom');
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove page' }));
    expect(await screen.findByRole('heading', { name: 'Remove page' })).toBeInTheDocument();
    expect(
      screen.getByText('This page and its reels will be removed from FBUploadPro. This cannot be undone.')
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(
        screen.queryByText('This page and its reels will be removed from FBUploadPro. This cannot be undone.')
      ).not.toBeInTheDocument()
    );
  });

  it('Spec 204: an error destination with a checkpoint marker shows the verification alert even when the config is active', async () => {
    // The beekainternational shape: the config was reactivated, so
    // the config alone reads active — the destination's marker is
    // the only record of the checkpoint.
    setupFetch({
      config: {
        status: 'active',
        syncStatus: 'synced',
        destinationStatus: 'error',
        destinationFbStatus: 'checkpoint',
      },
    });
    renderPage();
    // Copy from the detail page's own local alert switch
    // (getAduDetailStatusAlert in adu-detail-page.tsx), not the
    // contracts copy — the component renders the local one.
    await screen.findByText('Facebook Verification Required');
    expect(
      screen.getByText(
        'Complete identity or phone verification in the Meta app on your mobile device. This is not a token error — do not reconnect. After verification, turn automation on using the toggle.',
      ),
    ).toBeInTheDocument();
  });

  it('Spec 204: an error destination with no marker shows no alert when the config is active (no fabricated reason)', async () => {
    setupFetch({
      config: {
        status: 'active',
        syncStatus: 'synced',
        destinationStatus: 'error',
        destinationFbStatus: null,
      },
    });
    renderPage();
    await screen.findByText('Ellie Blossom');
    expect(screen.queryByText('Facebook Verification Required')).not.toBeInTheDocument();
  });
});
