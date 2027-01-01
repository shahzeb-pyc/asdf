/**
 * ADU hub status dropdown: small and scrollable (spec 291).
 *
 * The status filter menu lists 16 options (All Statuses + Posting
 * group + Errors group) and ran off the bottom of the screen with no
 * scroll. The fix caps this menu only (max-h-72 on the status
 * SelectContent instance) so roughly 7 rows show and the rest is
 * reachable by scrolling inside the menu.
 *
 * Hermetic, per the spec 137-A3 pattern: the shared fixture boundary
 * serves the layout, and the ADU hub list route registered below —
 * after the shared fixtures, so it takes precedence — serves three
 * configs plus the five-field stats. The entitlement route serves a
 * paid cap (2,932 / 5,000) so the ring pill renders. No live
 * network, no real backend. The production build itself (routing,
 * middleware session verification, tenant layout, components) runs
 * for real.
 *
 * Every claim is measured with computed layout, not asserted from
 * markup: the open menu's height against the max-h-72 cap, the
 * scrollable overflow inside the menu, and the last option's
 * bounding box before/after scrolling inside the menu.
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
    failedToday: 1,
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
];

const PAID_ENTITLEMENT = {
  plan: 'paid',
  active: true,
  counts: { facebook: 5000, instagram: 0, threads: 0, x: 0, tiktok: 0, youtube: 0 },
  usage: { facebook: 2932, instagram: 0, threads: 0, x: 0, tiktok: 0, youtube: 0 },
  periodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
  periodStartsAt: '2026-12-01T00:00:00.000Z',
  canPost: true,
  readOnly: false,
  reason: null,
  hasPriorPeriod: true,
};

/** Serves the ADU hub list + stats endpoints and the paid entitlement for this spec. */
async function installAduHubFixtures(page: import('@playwright/test').Page) {
  await page.route(
    (url) => url.pathname === `/api/tenant/${TENANT.subdomain}/auto-download-upload`,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          configs: CONFIGS,
          stats: { totalPages: 3, activePages: 2, followersGained: 232, totalFollowers: 232, errorPages: 1 },
          totalPages: 2,
          page: 1,
        }),
      }),
  );
  await page.route(
    (url) => url.pathname === `/api/tenant/${TENANT.subdomain}/billing/entitlement`,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(PAID_ENTITLEMENT),
      }),
  );
}

/** The menu's content element, found from the open listbox. */
async function menuContent(page: import('@playwright/test').Page) {
  return page.getByRole('listbox').evaluate((listbox) => {
    const content = listbox.closest('[data-slot="select-content"]') as HTMLElement;
    const rect = content.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, height: rect.height };
  });
}

/** The first element inside the menu whose content overflows (the scroller), if any. */
async function menuScroller(page: import('@playwright/test').Page) {
  return page.getByRole('listbox').evaluate((listbox) => {
    const content = listbox.closest('[data-slot="select-content"]') as HTMLElement;
    const els: Element[] = [content, ...content.querySelectorAll('*')];
    const found = els.find((el) => el.scrollHeight > el.clientHeight + 1);
    if (!found) return null;
    return { scrollHeight: found.scrollHeight, clientHeight: found.clientHeight };
  });
}

/** The menu scroller's current scrollTop (0 when the menu does not scroll). */
async function menuScrollTop(page: import('@playwright/test').Page) {
  return page.getByRole('listbox').evaluate((listbox) => {
    const content = listbox.closest('[data-slot="select-content"]') as HTMLElement;
    const els: Element[] = [content, ...content.querySelectorAll('*')];
    const found = els.find((el) => el.scrollHeight > el.clientHeight + 1);
    return found ? found.scrollTop : 0;
  });
}

/**
 * Scroll the menu to the bottom with real wheel events over the menu.
 * A programmatic scrollTop assignment does not work here: Radix resets
 * the viewport's scrollTop (measured: assignment leaves scrollTop at 4
 * while the options do not move). Wheel input is also what a real user
 * does. Stops as soon as scrollTop stops increasing, so no wheel event
 * ever escapes to the page behind.
 */
async function scrollMenuToBottom(page: import('@playwright/test').Page) {
  const center = await page.getByRole('listbox').evaluate((listbox) => {
    const content = listbox.closest('[data-slot="select-content"]') as HTMLElement;
    const rect = content.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  });
  await page.mouse.move(center.x, center.y);
  for (let i = 0; i < 6; i++) {
    const before = await menuScrollTop(page);
    await page.mouse.wheel(0, 400);
    await page.waitForTimeout(100);
    const after = await menuScrollTop(page);
    if (after === before) break;
  }
}

async function optionBox(page: import('@playwright/test').Page, name: string) {
  return page.getByRole('option', { name, exact: true }).evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom };
  });
}

for (const viewport of [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844 },
]) {
  test.describe(`ADU status dropdown scroll — ${viewport.name} (${viewport.width}px)`, () => {
    test.beforeEach(async ({ page, context }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await context.addCookies([SESSION_COOKIE]);
      const state = createFixtureState();
      await installApiFixtures(page, state);
      await installAduHubFixtures(page);
    });

    test('status menu is capped at ~7 rows and scrolls; last option reachable and selectable', async ({
      page,
    }) => {
      await page.goto(`/tenant/${TENANT.subdomain}/auto-download-upload`);
      await expect(page.getByTestId('adu-page-card-cfg-1')).toBeVisible();
      // Settle webfonts before measuring — a font swap mid-test
      // would move text by a fraction of a pixel.
      await page.evaluate(() => document.fonts.ready);

      await page.getByLabel('Filter by status').click();
      const content = page.locator('[data-slot="select-content"]');
      await expect(content).toBeVisible();

      // Capped height: max-h-72 (288px) + 2px border — well under
      // the viewport at both widths, and the whole menu fits on
      // screen (its bottom edge is inside the viewport).
      const contentBox = await menuContent(page);
      expect(contentBox.height).toBeLessThanOrEqual(300);
      expect(contentBox.height).toBeLessThan(viewport.height);
      expect(contentBox.bottom).toBeLessThanOrEqual(viewport.height);

      // All 16 options still present in the menu.
      await expect(page.getByRole('option')).toHaveCount(16);

      // The menu scrolls: an element inside it overflows.
      const scroller = await menuScroller(page);
      expect(scroller).not.toBeNull();
      expect(scroller!.scrollHeight).toBeGreaterThan(scroller!.clientHeight);

      // ~7 rows show on open: the 7th row (Needs Attention) sits fully
      // inside the menu, while the last option is cut off below
      // the menu's bottom edge.
      const needsAttentionRow = await optionBox(page, 'Needs Attention');
      expect(needsAttentionRow.bottom).toBeLessThanOrEqual(contentBox.bottom);
      const lastRowBefore = await optionBox(page, 'Missing Permission');
      expect(lastRowBefore.top).toBeGreaterThanOrEqual(contentBox.bottom);

      // Scroll inside the menu to the bottom: the last option
      // becomes fully visible — and stays selectable. The page
      // behind does not move (the menu scrolls, not the page).
      const pageScrollBefore = await page.evaluate(() => window.scrollY);
      await scrollMenuToBottom(page);
      const lastRowAfter = await optionBox(page, 'Missing Permission');
      expect(lastRowAfter.bottom).toBeLessThanOrEqual(contentBox.bottom + 1);
      const pageScrollAfter = await page.evaluate(() => window.scrollY);
      expect(pageScrollAfter).toBe(pageScrollBefore);
      await page.getByRole('option', { name: 'Missing Permission', exact: true }).click();
      await expect(page).toHaveURL(/status=Missing\+Permission/);
      await expect(page.getByLabel('Filter by status')).toContainText('Missing Permission');
    });

    test('sort menu unchanged: 4 options, still selectable', async ({ page }) => {
      await page.goto(`/tenant/${TENANT.subdomain}/auto-download-upload`);
      await expect(page.getByTestId('adu-page-card-cfg-1')).toBeVisible();
      await page.getByLabel('Sort pages').click();
      await expect(page.getByRole('option')).toHaveCount(4);
      await page.getByRole('option', { name: 'Most Followers Gained' }).click();
      await expect(page).toHaveURL(/sort=Most\+Followers\+Gained/);
    });
  });
}
