/**
 * Workspace list renders alphabetically (spec 305) — real-browser check.
 *
 * Layering, stated plainly: the sort itself lives in `listWorkspaces`
 * (server) and is proven by `src/lib/server/settings.test.ts`, whose
 * order assertions FAIL on the pre-305 creation-order code. This spec
 * cannot run that server function — the Playwright harness is hermetic
 * (dummy Supabase env; every backend call is intercepted at the browser
 * boundary), so the `/api/workspaces` fixture below stands in for the
 * fixed API response. The fixture is therefore served in the order the
 * fixed API returns (alphabetical, teamx names), and this spec proves
 * the switcher renders exactly that order — no client-side re-sort
 * scrambling it — at desktop (1280x720) and phone (390x844) widths,
 * with the selected row still highlighted and switching still working.
 *
 * The owner's teamx names are the fixture: "Copyright 9" must render
 * before "Copyright 10", and "teamx" last.
 */

import { test, expect, type Page } from '@playwright/test';
import { createFixtureState, installApiFixtures } from './fixtures/api';
import { SESSION_COOKIE, TENANT, mintSessionToken } from './fixtures/tenant';

const SUB = TENANT.subdomain;

const USER_SESSION_COOKIE = {
  ...SESSION_COOKIE,
  value: mintSessionToken('user', ['beta']),
};

// Teamx names in the order the fixed API returns them (alphabetical).
// The active row is "Original 4", as in the owner's screenshot — its
// subdomain is the fixture tenant's ('e2e') so the switcher marks it
// active; the other subdomains are the account's real ones.
const WORKSPACES = [
  { name: 'Copyright 1', subdomain: 'teamxuvbe', createdAt: '2026-12-09T10:49:58.000Z' },
  { name: 'Copyright 2', subdomain: 'teamxkvlu', createdAt: '2026-12-09T10:51:47.000Z' },
  { name: 'Copyright 3', subdomain: 'teamxynrr', createdAt: '2026-12-09T10:54:15.000Z' },
  { name: 'Copyright 4', subdomain: 'teamxrlot', createdAt: '2026-12-09T10:55:36.000Z' },
  { name: 'Copyright 9', subdomain: 'teamxxsql', createdAt: '2026-12-09T11:08:32.000Z' },
  { name: 'Copyright 10', subdomain: 'teamxhlkk', createdAt: '2026-12-09T11:09:35.000Z' },
  { name: 'Copyright 11', subdomain: 'teamxcbwd', createdAt: '2026-12-09T11:14:33.000Z' },
  { name: 'Copyright 12', subdomain: 'teamxfryb', createdAt: '2026-12-09T11:17:00.000Z' },
  { name: 'Copyright 13', subdomain: 'teamxldgz', createdAt: '2026-12-09T11:31:08.000Z' },
  { name: 'Original 1', subdomain: 'teamxhsuf', createdAt: '2026-12-09T10:57:04.000Z' },
  { name: 'Original 2', subdomain: 'teamxnrev', createdAt: '2026-12-09T10:59:03.000Z' },
  { name: 'Original 3', subdomain: 'teamxuzra', createdAt: '2026-12-09T11:00:52.000Z' },
  { name: 'Original 4', subdomain: SUB, createdAt: '2026-12-09T11:06:14.000Z' },
  { name: 'teamx', subdomain: 'teamx', createdAt: '2026-12-09T10:05:24.000Z' },
].map((w, i) => ({
  id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
  ownerId: TENANT.userId,
  name: w.name,
  subdomain: w.subdomain,
  createdAt: w.createdAt,
  updatedAt: w.createdAt,
}));

const EXPECTED_ORDER = WORKSPACES.map((w) => w.name);

async function installListFixtures(page: Page): Promise<void> {
  const state = createFixtureState();
  await installApiFixtures(page, state);
  await page.route('**/api/workspaces', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ workspaces: WORKSPACES }),
    });
  });
  await page.route('**/api/workspaces/switch', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON() as { subdomain: string };
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        targetSubdomain: body.subdomain,
        redirectUrl: `/tenant/${SUB}`,
      }),
    });
  });
}

async function signInToTenantHome(page: Page): Promise<void> {
  await page.context().addCookies([USER_SESSION_COOKIE]);
  await installListFixtures(page);
  await page.goto(`/tenant/${SUB}`);
  await expect(page.getByRole('heading', { name: /Welcome,/ })).toBeVisible();
}

async function openSwitcher(page: Page): Promise<void> {
  await page.getByTestId('workspace-switcher-trigger').click();
  await expect(page.getByTestId('workspace-list-scroll-region')).toBeVisible();
  await expect(page.getByTestId('workspace-option-teamxuvbe')).toBeVisible();
}

/** Row names in DOM order, inside the scroll region. */
async function renderedOrder(page: Page): Promise<string[]> {
  const region = page.getByTestId('workspace-list-scroll-region');
  return region.locator('button[data-testid^="workspace-option-"] span').allTextContents();
}

test.describe('workspace list alphabetical order at desktop width (spec 305)', () => {
  test('renders Copyright 1–13, Original 1–4, teamx last; 9 before 10', async ({
    page,
  }) => {
    await signInToTenantHome(page);
    await openSwitcher(page);

    const names = await renderedOrder(page);
    expect(names).toEqual(EXPECTED_ORDER);
    // The natural-sort pin, stated directly: 9 before 10, not after 13.
    expect(names.indexOf('Copyright 9')).toBeLessThan(names.indexOf('Copyright 10'));
    expect(names[names.length - 1]).toBe('teamx');
  });

  test('selected row is still highlighted and switching still works', async ({
    page,
  }) => {
    await signInToTenantHome(page);
    await openSwitcher(page);

    // "Original 4" is the current workspace: highlighted with the tick.
    const activeRow = page.getByTestId(`workspace-option-${SUB}`);
    await expect(activeRow).toHaveClass(/bg-active/);
    await expect(activeRow.locator('svg')).toBeVisible();

    const switchRequest = page.waitForRequest(
      (request) =>
        request.url().includes('/api/workspaces/switch') && request.method() === 'POST'
    );
    await page.getByTestId('workspace-option-teamxuvbe').click();
    const request = await switchRequest;
    expect((request.postDataJSON() as { subdomain: string }).subdomain).toBe('teamxuvbe');
    await expect(page.getByRole('heading', { name: /Welcome,/ })).toBeVisible();
  });
});

test.describe('workspace list alphabetical order at phone width (spec 305)', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('renders the same alphabetical order in the drawer', async ({ page }) => {
    await signInToTenantHome(page);

    await page.getByRole('button', { name: 'Toggle Sidebar' }).first().tap();
    await page.getByTestId('workspace-switcher-trigger').tap();
    await expect(page.getByTestId('workspace-list-scroll-region')).toBeVisible();
    await expect(page.getByTestId('workspace-option-teamxuvbe')).toBeVisible();

    const names = await renderedOrder(page);
    expect(names).toEqual(EXPECTED_ORDER);
    expect(names.indexOf('Copyright 9')).toBeLessThan(names.indexOf('Copyright 10'));
    expect(names[names.length - 1]).toBe('teamx');

    const activeRow = page.getByTestId(`workspace-option-${SUB}`);
    await expect(activeRow).toHaveClass(/bg-active/);
  });
});
