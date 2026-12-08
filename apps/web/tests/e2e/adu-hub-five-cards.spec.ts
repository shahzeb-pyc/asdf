/**
 * ADU hub grid fits 5 same-size cards per row (spec 299): the body
 * column widens into the empty side space at two new breakpoints
 * (3xl 1846px → 4 columns in a max-w-397 container, 4xl 2235px →
 * 5 columns in a max-w-495 container) while the card keeps its exact
 * width — never stretched, never narrowed. Below the switches the
 * count steps down 4 → 3 → 2 → 1, as before.
 *
 * Hermetic, per the spec 137-A3 pattern: the shared fixture boundary
 * serves the layout, and the ADU hub list route registered below —
 * after the shared fixtures, so it takes precedence — serves six
 * identical-structure configs (six, so a 5-in-a-row is observable).
 * No live network, no real backend. The production build itself
 * (routing, middleware session verification, tenant layout,
 * components) runs for real.
 *
 * The "same size" claim is measured, not asserted from markup: every
 * card's width and the grid's computed column count are recorded at
 * nine widths. The expected widths are derived from the layout, not
 * copied from a run: sidebar w-64 (256px), body px-6 (48px total),
 * grid gap-4 (16px). Container caps: max-w-300 = 1200px,
 * max-w-397 = 1588px, max-w-495 = 1980px.
 *   1280: content 1024 → container 1024, 3 cols → (1024-48-32)/3 = 314.67
 *   1600: content 1344 → container 1200, 3 cols → (1200-48-32)/3 = 373.33
 *   1845: content 1589 → container 1200, 3 cols → 373.33 (switch not yet on)
 *   1846: content 1590 → container 1588, 4 cols → (1588-48-48)/4 = 373
 *   1920: content 1664 → container 1588, 4 cols → 373
 *   2234: content 1978 → container 1588, 4 cols → 373 (switch not yet on)
 *   2235: content 1979 → container 1979, 5 cols → (1979-48-64)/5 = 373.4
 *   2240: content 1984 → container 1980, 5 cols → (1980-48-64)/5 = 373.6
 * Compared within 1px: the browser splits the row width across
 * columns with sub-pixel rounding.
 */
import { test, expect } from '@playwright/test';
import { createFixtureState, installApiFixtures } from './fixtures/api';
import { SESSION_COOKIE, TENANT } from './fixtures/tenant';

const CONFIGS = [
  {
    id: 'cfg-1',
    destinationId: 'dest-1',
    destinationName: 'Ellie Blossom',
    destinationExternalId: '432724216597352',
    destinationAvatarUrl: null,
    sourcePlatform: 'tiktok',
    sourceUsername: 'sdf',
    sourceIdentity: '@sdf',
    sourceLink: 'https://www.tiktok.com/@sdf',
    destinationStatus: 'active',
    accountName: 'Shahzeb Malik',
    status: 'active',
    displayStatus: 'Active posting',
    timezone: 'Asia/Karachi',
    followersCount: 150,
    followersGained: 150,
    followersUpdatedAt: null,
    createdAt: '2026-11-02T10:00:00.000Z',
    postedCount: 12,
    pendingCount: 5,
    failedCount: 2,
    postedToday: 0,
    pendingToday: 1,
    failedToday: 0,
    postsPerDay: 1,
  },
  {
    id: 'cfg-2',
    destinationId: 'dest-2',
    destinationName: 'Basit khan',
    destinationExternalId: '100000000000002',
    destinationAvatarUrl: null,
    sourcePlatform: 'tiktok',
    sourceUsername: 'dreamingartsus',
    sourceIdentity: '@dreamingartsus.com',
    sourceLink: 'https://www.tiktok.com/@dreamingartsus',
    destinationStatus: 'active',
    accountName: 'Luna Olive',
    status: 'active',
    displayStatus: 'Active posting',
    timezone: 'Asia/Karachi',
    followersCount: 2,
    followersGained: 2,
    followersUpdatedAt: null,
    createdAt: '2026-11-08T10:00:00.000Z',
    postedCount: 1,
    pendingCount: 998,
    failedCount: 2,
    postedToday: 0,
    pendingToday: 4,
    failedToday: 0,
    postsPerDay: 1,
  },
  {
    id: 'cfg-3',
    destinationId: 'dest-3',
    destinationName: 'Amira Shah',
    destinationExternalId: '100000000000003',
    destinationAvatarUrl: null,
    sourcePlatform: 'tiktok',
    sourceUsername: 'amira',
    sourceIdentity: '@amira',
    sourceLink: 'https://www.tiktok.com/@amira',
    destinationStatus: 'paused',
    accountName: 'Shahzeb Malik',
    status: 'paused',
    displayStatus: 'Paused',
    timezone: 'Asia/Karachi',
    followersCount: 80,
    followersGained: 80,
    followersUpdatedAt: null,
    createdAt: '2026-11-05T10:00:00.000Z',
    postedCount: 128,
    pendingCount: 42,
    failedCount: 9,
    postedToday: 3,
    pendingToday: 0,
    failedToday: 1,
    postsPerDay: 1,
  },
  {
    id: 'cfg-4',
    destinationId: 'dest-4',
    destinationName: 'Noor Valley',
    destinationExternalId: '100000000000004',
    destinationAvatarUrl: null,
    sourcePlatform: 'tiktok',
    sourceUsername: 'noorv',
    sourceIdentity: '@noorv',
    sourceLink: 'https://www.tiktok.com/@noorv',
    destinationStatus: 'active',
    accountName: 'Shahzeb Malik',
    status: 'active',
    displayStatus: 'Active posting',
    timezone: 'Asia/Karachi',
    followersCount: 40,
    followersGained: 40,
    followersUpdatedAt: null,
    createdAt: '2026-11-06T10:00:00.000Z',
    postedCount: 7,
    pendingCount: 21,
    failedCount: 0,
    postedToday: 1,
    pendingToday: 2,
    failedToday: 0,
    postsPerDay: 1,
  },
  {
    id: 'cfg-5',
    destinationId: 'dest-5',
    destinationName: 'Zara Heights',
    destinationExternalId: '100000000000005',
    destinationAvatarUrl: null,
    sourcePlatform: 'tiktok',
    sourceUsername: 'zarah',
    sourceIdentity: '@zarah',
    sourceLink: 'https://www.tiktok.com/@zarah',
    destinationStatus: 'active',
    accountName: 'Luna Olive',
    status: 'active',
    displayStatus: 'Active posting',
    timezone: 'Asia/Karachi',
    followersCount: 300,
    followersGained: 300,
    followersUpdatedAt: null,
    createdAt: '2026-11-07T10:00:00.000Z',
    postedCount: 20,
    pendingCount: 11,
    failedCount: 1,
    postedToday: 0,
    pendingToday: 0,
    failedToday: 0,
    postsPerDay: 1,
  },
  {
    id: 'cfg-6',
    destinationId: 'dest-6',
    destinationName: 'Ivy Crescent',
    destinationExternalId: '100000000000006',
    destinationAvatarUrl: null,
    sourcePlatform: 'tiktok',
    sourceUsername: 'ivyc',
    sourceIdentity: '@ivyc',
    sourceLink: 'https://www.tiktok.com/@ivyc',
    destinationStatus: 'paused',
    accountName: 'Shahzeb Malik',
    status: 'paused',
    displayStatus: 'Paused',
    timezone: 'Asia/Karachi',
    followersCount: 12,
    followersGained: 12,
    followersUpdatedAt: null,
    createdAt: '2026-11-09T10:00:00.000Z',
    postedCount: 3,
    pendingCount: 8,
    failedCount: 0,
    postedToday: 0,
    pendingToday: 1,
    failedToday: 0,
    postsPerDay: 1,
  },
];

/** Serves the ADU hub list + stats endpoints for this spec. */
async function installAduHubFixtures(page: import('@playwright/test').Page) {
  await page.route(
    (url) => url.pathname === `/api/tenant/${TENANT.subdomain}/auto-download-upload`,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          configs: CONFIGS,
          stats: { totalPages: 6, activePages: 4, followersGained: 584, totalFollowers: 584, errorPages: 0 },
          totalPages: 1,
          page: 1,
        }),
      })
  );
}

const within1px = (a: number, b: number) => Math.abs(a - b) < 1;

const VIEWPORTS = [
  { name: 'phone', width: 390, height: 844, columns: 1, cardWidth: null as number | null, containerWidth: null as number | null },
  { name: 'desktop', width: 1280, height: 900, columns: 3, cardWidth: 314.67, containerWidth: 1024 },
  { name: 'wide-3col', width: 1600, height: 900, columns: 3, cardWidth: 373.33, containerWidth: 1200 },
  { name: 'switch-3to4-below', width: 1845, height: 900, columns: 3, cardWidth: 373.33, containerWidth: 1200 },
  { name: 'switch-3to4', width: 1846, height: 900, columns: 4, cardWidth: 373, containerWidth: 1588 },
  { name: 'mid-4col', width: 1920, height: 900, columns: 4, cardWidth: 373, containerWidth: 1588 },
  { name: 'switch-4to5-below', width: 2234, height: 900, columns: 4, cardWidth: 373, containerWidth: 1588 },
  { name: 'switch-4to5', width: 2235, height: 900, columns: 5, cardWidth: 373.4, containerWidth: 1979 },
  { name: 'owner-wide', width: 2240, height: 900, columns: 5, cardWidth: 373.6, containerWidth: 1980 },
];

for (const viewport of VIEWPORTS) {
  test.describe(`ADU hub five cards — ${viewport.name} (${viewport.width}px)`, () => {
    test.beforeEach(async ({ page, context }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await context.addCookies([SESSION_COOKIE]);
      const state = createFixtureState();
      await installApiFixtures(page, state);
      await installAduHubFixtures(page);
    });

    test('grid steps columns with the card width unchanged', async ({ page }) => {
      await page.goto(`/tenant/${TENANT.subdomain}/auto-download-upload`);
      for (const config of CONFIGS) {
        await expect(page.getByTestId(`adu-page-card-${config.id}`)).toBeVisible();
      }
      // Settle webfonts before measuring — a font swap mid-test
      // would move text by a fraction of a pixel.
      await page.evaluate(() => document.fonts.ready);

      const gridColumns = await page
        .getByTestId('adu-page-card-cfg-1')
        .evaluate((el) =>
          getComputedStyle(el.parentElement!).gridTemplateColumns.split(' ').length
        );
      expect(gridColumns).toBe(viewport.columns);

      const cardWidth = async (id: string) =>
        page
          .getByTestId(`adu-page-card-${id}`)
          .evaluate((el) => el.getBoundingClientRect().width);
      const widths = await Promise.all(CONFIGS.map((c) => cardWidth(c.id)));
      // Recorded for the before/after comparison against main.
      console.log(`hub-five-cards ${viewport.name}: columns=${gridColumns} widths=${JSON.stringify(widths)}`);
      // All cards in the row share one width (sub-pixel rounding aside).
      for (const w of widths) {
        expect(within1px(w, widths[0])).toBe(true);
      }
      if (viewport.cardWidth !== null) {
        // The card keeps its size across every switch: the 3-column
        // capped width (373.33) is the width at 4 and 5 columns too.
        expect(within1px(widths[0], viewport.cardWidth)).toBe(true);
      }
      if (viewport.containerWidth !== null) {
        // The body column widens into the empty side space: the
        // overview block is a direct child of the body container.
        const containerWidth = await page
          .getByTestId('adu-hub-overview')
          .evaluate((el) => el.parentElement!.getBoundingClientRect().width);
        expect(within1px(containerWidth, viewport.containerWidth)).toBe(true);
      }

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth
      );
      expect(overflow).toBe(0);
    });
  });
}
