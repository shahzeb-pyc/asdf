/**
 * ADU unknown followers stay unknown (spec 347): a page Facebook
 * gave no follower count for shows NO follower number anywhere —
 * not "0 followers" — and sorts last in the Add Page dialog in
 * both directions. A real 0 still shows. Gained appears only when
 * both numbers are known; the detail Followers Gained tile shows
 * an em dash when unknown.
 *
 * Hermetic, per the spec 137-A3 pattern: shared fixtures serve the
 * layout; the routes below serve the hub list, options, discover,
 * and detail config. No live network, no real backend.
 */
import { test, expect } from '@playwright/test';
import { createFixtureState, installApiFixtures } from './fixtures/api';
import { SESSION_COOKIE, TENANT } from './fixtures/tenant';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';

function hubConfig(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cfg-1',
    destinationId: 'dest-1',
    destinationName: 'Unknown Page',
    destinationExternalId: 'fb-page-201',
    destinationAvatarUrl: null,
    sourcePlatform: 'tiktok',
    sourceUsername: 'someone',
    sourceIdentity: '@someone',
    sourceLink: 'https://tiktok.com/@someone',
    destinationStatus: 'active',
    accountName: 'First Account',
    status: 'active',
    displayStatus: 'Active',
    followersCount: null,
    followersGained: null,
    followersUpdatedAt: null,
    timezone: 'Asia/Karachi',
    createdAt: '2026-12-01T00:00:00.000Z',
    postedCount: 0,
    pendingCount: 0,
    failedCount: 0,
    postedToday: 0,
    pendingToday: 0,
    failedToday: 0,
    postsPerDay: 2,
    ...overrides,
  };
}

const HUB_CONFIGS = [
  hubConfig(),
  hubConfig({
    id: 'cfg-2',
    destinationId: 'dest-2',
    destinationName: 'Known Page',
    destinationExternalId: 'fb-page-202',
    followersCount: null,
    followersGained: 5000,
  }),
  hubConfig({
    id: 'cfg-3',
    destinationId: 'dest-3',
    destinationName: 'Grown Page',
    destinationExternalId: 'fb-page-203',
    followersCount: 1000,
    followersGained: 5000,
  }),
];

function discoverPage(fbPageId: string, pageName: string, followers: number | null) {
  return {
    fbPageId,
    pageName,
    profilePictureUrl: null,
    category: 'Creator',
    currentFollowers: followers,
    followersCount: followers,
    tasks: [],
    isImported: false,
  };
}

async function installFixtures(page: import('@playwright/test').Page) {
  await page.route(
    (url) => url.pathname === `/api/tenant/${TENANT.subdomain}/auto-download-upload`,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          configs: HUB_CONFIGS,
          stats: { totalPages: 3, activePages: 3, followersGained: 4000, totalFollowers: 10000, errorPages: 0 },
          totalPages: 1,
          page: 1,
        }),
      }),
  );
  await page.route(
    (url) =>
      url.pathname ===
      `/api/tenant/${TENANT.subdomain}/auto-download-upload/options`,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          accounts: [
            {
              id: ACCOUNT,
              external_account_id: '111',
              display_name: 'First Account',
              avatar_url: null,
              status: 'connected',
            },
          ],
          pages: [],
          configured: [],
        }),
      }),
  );
  await page.route(
    (url) =>
      url.pathname ===
      `/api/tenant/${TENANT.subdomain}/accounts/${ACCOUNT}/pages/discover`,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          accountId: ACCOUNT,
          accountDisplayName: 'First Account',
          pages: [
            discoverPage('fb-page-201', 'Unknown Page', null),
            discoverPage('fb-page-202', 'Zero Page', 0),
            discoverPage('fb-page-203', 'Known Page', 500),
          ],
          total: 3,
          truncated: false,
          partial: false,
          droppedCount: 0,
        }),
      }),
  );
  await page.route(
    `**/api/tenant/${TENANT.subdomain}/auto-download-upload/cfg-1**`,
    (route) => {
      const url = new URL(route.request().url());
      const json = (body: unknown) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(body),
        });
      if (url.pathname.endsWith('/reels')) return json({ reels: [] });
      if (url.pathname.endsWith('/failed')) return json({ jobs: [] });
      return json({
        config: {
          ...hubConfig(),
          accountAvatarUrl: null,
          scheduleType: 'dailyrandom',
          postingTimes: [],
          syncStatus: 'synced',
          destinationFbStatus: null,
          alert: null,
        },
      });
    },
  );
}

for (const viewport of [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844 },
]) {
  test.describe(`ADU unknown followers — ${viewport.name} (${viewport.width}px)`, () => {
    test.beforeEach(async ({ page, context }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await context.addCookies([SESSION_COOKIE]);
      const state = createFixtureState();
      await installApiFixtures(page, state);
      await installFixtures(page);
    });

    test('hub cards: unknown shows no followers line, gained only when both known', async ({ page }) => {
      await page.goto(`/tenant/${TENANT.subdomain}/auto-download-upload`);
      const unknown = page.getByTestId('adu-page-card-cfg-1');
      await expect(unknown).toBeVisible();
      await expect(unknown.getByTestId('adu-page-followers-line')).toHaveCount(0);
      await expect(unknown.getByTestId('adu-page-followers-gained')).toHaveCount(0);

      const known = page.getByTestId('adu-page-card-cfg-2');
      await expect(known.getByTestId('adu-page-followers-line')).toContainText('5,000');
      await expect(known.getByTestId('adu-page-followers-gained')).toHaveCount(0);

      const grown = page.getByTestId('adu-page-card-cfg-3');
      await expect(grown.getByTestId('adu-page-followers-gained')).toContainText('+4,000 gained');
    });

    test('dialog: unknown has no followers segment and sorts last both ways; real 0 shows', async ({ page }) => {
      await page.goto(`/tenant/${TENANT.subdomain}/auto-download-upload`);
      await page.getByRole('button', { name: 'Add Page' }).click();
      await expect(page.getByText('Step 1 of 4: Select Accounts')).toBeVisible();
      await page.getByTestId(`adu-account-checkbox-${ACCOUNT}`).click();
      await page.getByTestId('adu-accounts-next-btn').click();
      await expect(page.getByText('Step 2 of 4: Select Pages')).toBeVisible();

      const rows = page.locator('[data-testid^="adu-page-row-"]');
      await expect(rows).toHaveCount(3);
      await expect(page.getByText('Creator', { exact: true })).toBeVisible();
      await expect(page.getByText('Creator • 0 followers')).toBeVisible();
      await expect(page.getByText('Creator • 500 followers')).toBeVisible();

      const rowNames = async () =>
        (await rows.allTextContents()).map((text) =>
          ['Unknown Page', 'Zero Page', 'Known Page'].find((name) => text.includes(name)),
        );

      await page.getByRole('combobox', { name: 'Sort pages by followers' }).click();
      await page.getByRole('option', { name: 'Highest first' }).click();
      expect(await rowNames()).toEqual(['Known Page', 'Zero Page', 'Unknown Page']);

      await page.getByRole('combobox', { name: 'Sort pages by followers' }).click();
      await page.getByRole('option', { name: 'Lowest first' }).click();
      expect(await rowNames()).toEqual(['Zero Page', 'Known Page', 'Unknown Page']);
    });

    test('detail: unknown shows no followers meta and an em-dash gained tile', async ({ page }) => {
      await page.goto(`/tenant/${TENANT.subdomain}/auto-download-upload/cfg-1`);
      await expect(page.getByRole('heading', { name: 'Unknown Page' })).toBeVisible();
      await expect(page.getByTestId('adu-detail-followers')).toHaveCount(0);
      const tile = page.locator('div', { has: page.getByText('Followers Gained', { exact: true }) }).last();
      await expect(tile).toContainText('—');
    });
  });
}
