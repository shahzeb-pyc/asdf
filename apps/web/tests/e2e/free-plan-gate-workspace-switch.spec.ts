/**
 * Free-plan gate trap (spec 352, owner decision 2026-12-20 option 1):
 * a proven-Free user on a gated route gets the hard-block upgrade
 * dialog, whose overlay used to cover the sidebar footer — clicking
 * the user section did literally nothing and the workspace menu
 * never opened, so a free user in an empty workspace could not
 * switch workspace without first using Back to Home.
 *
 * The fix raises the sidebar (desktop), the sidebar trigger + sheet
 * (phone), and the switcher dropdown above the gate overlay, scoped
 * to exactly when the gate dialog is open. Workspace switching is
 * now a third exit beside Upgrade / Back to Home. The dialog, its
 * copy, and the dim over the main content are unchanged.
 *
 * Honest labelling: this fixes the reproduced gate trap. The
 * original reporter (yasirmunir6545@gmail.com) was paid/expired,
 * never free, so his own case was never proven to be this.
 *
 * Real browser, production build, hermetic fixtures (spec 137-A3
 * pattern): entitlement, workspaces, and the switch route are
 * intercepted at the browser boundary; nothing touches real data.
 * Desktop 1280 and phone 390 — jsdom cannot catch a trapped
 * overlay, so this lives in Playwright.
 */

import { test, expect, type Page } from '@playwright/test';
import { createFixtureState, installApiFixtures } from './fixtures/api';
import { SESSION_COOKIE, TENANT, mintSessionToken } from './fixtures/tenant';

const SUB = TENANT.subdomain;
const OTHER_SUB = 'beta';

const USER_SESSION_COOKIE = {
  ...SESSION_COOKIE,
  value: mintSessionToken('user', [OTHER_SUB]),
};

const WORKSPACES = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    ownerId: TENANT.userId,
    name: 'Empty Workspace',
    subdomain: SUB,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    ownerId: TENANT.userId,
    name: 'Beta Workspace',
    subdomain: OTHER_SUB,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
  },
];

const FREE_ENTITLEMENT = {
  plan: 'free',
  active: false,
  counts: {
    facebook: 10,
    instagram: 0,
    threads: 0,
    x: 0,
    tiktok: 0,
    youtube: 0,
  },
  usage: {
    facebook: 0,
    instagram: 0,
    threads: 0,
    x: 0,
    tiktok: 0,
    youtube: 0,
  },
  periodEndsAt: null,
  periodStartsAt: null,
  canPost: false,
  readOnly: true,
  reason: 'Your plan is Free, which covers the Prompt Library only.',
  hasPriorPeriod: false,
};

async function installGateFixtures(page: Page): Promise<void> {
  const state = createFixtureState();
  await installApiFixtures(page, state);
  // Registered after installApiFixtures so these win over the
  // catch-all (Playwright matches routes in reverse order).
  await page.route(`**/api/tenant/${SUB}/billing/entitlement`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(FREE_ENTITLEMENT),
    })
  );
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

async function openGatedRouteWithGateDialog(page: Page): Promise<void> {
  await page.context().addCookies([USER_SESSION_COOKIE]);
  await installGateFixtures(page);
  await page.goto(`/tenant/${SUB}/inapp-schedule`);
  await expect(page.getByTestId('free-plan-upgrade-dialog')).toBeVisible();
  await expect(page.getByText("You're on the Free plan")).toBeVisible();
}

async function expectSwitchToBeta(page: Page): Promise<void> {
  const switchRequest = page.waitForRequest(
    (request) =>
      request.url().includes('/api/workspaces/switch') &&
      request.method() === 'POST'
  );
  await page.getByTestId(`workspace-option-${OTHER_SUB}`).click();
  const request = await switchRequest;
  expect((request.postDataJSON() as { subdomain: string }).subdomain).toBe(
    OTHER_SUB
  );
  // The switch redirects (here back to the same home) and the page
  // loads again with no gate dialog on the exempt Home route.
  await expect(page).toHaveURL(new RegExp(`/tenant/${SUB}/?$`));
  await expect(page.getByTestId('free-plan-upgrade-dialog')).toHaveCount(0);
}

test.describe('free-plan gate: workspace switching stays reachable (spec 352)', () => {
  test('desktop 1280: user section opens above the gate and switching fires', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openGatedRouteWithGateDialog(page);

    // The trap: this click used to land on the gate overlay and do
    // nothing. The menu must open while the dialog stays up.
    await page.getByTestId('workspace-switcher-trigger').click();
    await expect(page.getByTestId('workspace-switcher-dropdown')).toBeVisible();
    await expect(page.getByTestId(`workspace-option-${OTHER_SUB}`)).toBeVisible();
    await expect(page.getByTestId('free-plan-upgrade-dialog')).toBeVisible();

    await expectSwitchToBeta(page);
  });

  test('phone 390: sidebar trigger, sheet, and user section work above the gate', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openGatedRouteWithGateDialog(page);

    // On the phone the user section lives in the sidebar sheet, and
    // the gate overlay covered the trigger that opens it. Located
    // by slot, not role: the modal dialog aria-hides everything
    // outside it, so the trigger has no accessible role while the
    // gate is open (the known keyboard/AT limit — pointer and
    // touch are what this fix opens up).
    await page.locator('[data-slot="sidebar-trigger"]').first().click();
    await page.getByTestId('workspace-switcher-trigger').click();
    await expect(page.getByTestId('workspace-switcher-dropdown')).toBeVisible();
    await expect(page.getByTestId(`workspace-option-${OTHER_SUB}`)).toBeVisible();

    await expectSwitchToBeta(page);
  });
});
