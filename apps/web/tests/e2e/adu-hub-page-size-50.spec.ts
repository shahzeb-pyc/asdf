/**
 * ADU hub shows 50 cards per page, not 9 (spec 302): the Facebook hub
 * list page size is 50, fixed, on every tab. Instagram/Threads hubs
 * stay at 9 and the detail Reels tab stays at 24.
 *
 * Hermetic, per the spec 137-A3 pattern: the shared fixture boundary
 * serves the layout, and the ADU hub list route registered below —
 * after the shared fixtures, so it takes precedence — serves 215
 * error configs (the owner's workspace: 258 configs, Needs Attention tab 215)
 * sliced at the new 50-per-page size, with the workspace-global
 * stats. No live network, no real backend. The production build
 * itself (routing, middleware session verification, tenant layout,
 * components) runs for real.
 *
 * The stub mimics the server contract: the real route now asks
 * adu_hub_list for p_limit 50 (proved at the route level by the
 * vitest page-size tests — reverting the route's page size fails
 * those), so the stub slices at 50 and reports totalPages 5 for the
 * 215 Error pages. This spec proves the client side in a real
 * browser: a full page renders 50 cards, the pagination reads
 * "Page 1 of 5", Next walks the pages, search still filters, and the
 * card size is unchanged (spec 299's layout untouched).
 */
import { test, expect } from '@playwright/test';
import { createFixtureState, installApiFixtures } from './fixtures/api';
import { SESSION_COOKIE, TENANT } from './fixtures/tenant';

const PAGE_SIZE = 50;
const TOTAL_ERROR = 215;
const TOTAL_PAGES = 5;

const ACCOUNT_NAMES = ['Kanha Sambath', 'Kola Bahi', 'Dara Leap'];

function makeErrorConfig(n: number) {
  return {
    id: `cfg-${n}`,
    destinationId: `dest-${n}`,
    destinationName: `Error Page ${n}`,
    destinationExternalId: `100000000000${String(n).padStart(3, '0')}`,
    destinationAvatarUrl: null,
    sourcePlatform: 'tiktok',
    sourceUsername: `source${n}`,
    sourceIdentity: `@source${n}`,
    sourceLink: `https://www.tiktok.com/@source${n}`,
    destinationStatus: 'error',
    accountName: ACCOUNT_NAMES[n % ACCOUNT_NAMES.length],
    status: 'invalid_token',
    displayStatus: 'Invalid token',
    timezone: 'Asia/Karachi',
    followersCount: 0,
    followersGained: 0,
    followersUpdatedAt: null,
    createdAt: '2026-12-02T10:00:00.000Z',
    postedCount: 5,
    pendingCount: 250,
    failedCount: 1,
    postedToday: 0,
    pendingToday: 4,
    failedToday: 0,
    postsPerDay: 1,
  };
}

const CONFIGS = Array.from({ length: TOTAL_ERROR }, (_, i) => makeErrorConfig(i + 1));

const GLOBAL_STATS = {
  totalPages: 258,
  activePages: 150,
  followersGained: 7381,
  totalFollowers: 7381,
  errorPages: 215,
};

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
    (route) => {
      // The stub behaves like the real server at the new page size:
      // the requested page's 50 configs, the filtered total, and
      // totalPages from that total — while the stats stay the
      // workspace-global values (spec 296: the Overview and the Needs Attention
      // tab count never follow search or filters).
      const params = new URL(route.request().url()).searchParams;
      const q = (params.get('q') ?? '').trim().toLowerCase();
      const status = params.get('status') ?? 'All Statuses';
      const pageNum = Math.max(1, Number(params.get('page') ?? '1') || 1);
      const filtered = CONFIGS.filter((c) => {
        const matchesQ =
          q === '' ||
          c.destinationName.toLowerCase().includes(q) ||
          c.sourceIdentity.toLowerCase().includes(q);
        const matchesStatus = status === 'All Statuses' || status === 'Error';
        return matchesQ && matchesStatus;
      });
      const start = (pageNum - 1) * PAGE_SIZE;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          configs: filtered.slice(start, start + PAGE_SIZE),
          stats: GLOBAL_STATS,
          total: filtered.length,
          totalPages: Math.max(1, Math.ceil(filtered.length / PAGE_SIZE)),
          page: pageNum,
        }),
      });
    },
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

const within1px = (a: number, b: number) => Math.abs(a - b) < 1;

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844 },
] as const;

for (const viewport of VIEWPORTS) {
  test.describe(`ADU hub page size 50 — ${viewport.name}`, () => {
    test.beforeEach(async ({ page, context }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await context.addCookies([SESSION_COOKIE]);
      const state = createFixtureState();
      await installApiFixtures(page, state);
      await installAduHubFixtures(page);
    });

    test('Needs Attention tab shows 50 cards and Page 1 of 5', async ({ page }) => {
      await page.goto(`/tenant/${TENANT.subdomain}/auto-download-upload?status=Error`);
      await expect(page.getByTestId('adu-page-card-cfg-1')).toBeVisible();
      await expect(page.getByTestId('adu-status-tab-error')).toContainText('(215)');
      // A full page: exactly 50 cards, first to last of page 1. The
      // `cfg-` prefix matters: every card also carries an
      // `adu-page-card-arrow`, so the bare `adu-page-card-` prefix
      // would count 100.
      await expect(page.locator('[data-testid^="adu-page-card-cfg-"]')).toHaveCount(50);
      await expect(page.getByTestId('adu-page-card-cfg-50')).toBeVisible();
      await expect(page.getByTestId('adu-page-card-cfg-51')).toHaveCount(0);
      const pagination = page.getByTestId('adu-hub-pagination');
      await expect(pagination).toBeVisible();
      await expect(pagination).toContainText('Page 1 of 5');
      await expect(page.getByRole('button', { name: 'Previous' })).toBeDisabled();
      // Card size unchanged by the page-size change: at 1280px the
      // container is 1024px, 3 columns, so (1024-48-32)/3 = 314.67
      // (spec 299's baseline). The grid layout is untouched here.
      if (viewport.name === 'desktop') {
        const cardWidth = await page
          .getByTestId('adu-page-card-cfg-1')
          .evaluate((el) => el.getBoundingClientRect().width);
        expect(within1px(cardWidth, 314.67)).toBe(true);
      } else {
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow).toBe(0);
      }
    });

    test('Next walks to page 2 with the next 50 cards', async ({ page }) => {
      await page.goto(`/tenant/${TENANT.subdomain}/auto-download-upload?status=Error`);
      await expect(page.getByTestId('adu-page-card-cfg-1')).toBeVisible();
      await page.getByRole('button', { name: 'Next' }).click();
      await expect(page).toHaveURL(/page=2/);
      const pagination = page.getByTestId('adu-hub-pagination');
      await expect(pagination).toContainText('Page 2 of 5');
      await expect(page.locator('[data-testid^="adu-page-card-cfg-"]')).toHaveCount(50);
      await expect(page.getByTestId('adu-page-card-cfg-51')).toBeVisible();
      await expect(page.getByTestId('adu-page-card-cfg-100')).toBeVisible();
      await expect(page.getByTestId('adu-page-card-cfg-1')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Previous' })).toBeEnabled();
    });

    test('search still filters to one card and drops the pagination', async ({ page }) => {
      await page.goto(`/tenant/${TENANT.subdomain}/auto-download-upload?status=Error`);
      await expect(page.getByTestId('adu-page-card-cfg-1')).toBeVisible();
      const search = page.getByLabel('Search pages or sources');
      await search.fill('Error Page 215');
      await expect(page).toHaveURL(/q=Error\+Page\+215/);
      await expect(page.locator('[data-testid^="adu-page-card-cfg-"]')).toHaveCount(1);
      await expect(page.getByTestId('adu-page-card-cfg-215')).toBeVisible();
      // A single result is one page, so the pagination row is gone
      // (it renders only when totalPages > 1).
      await expect(page.getByTestId('adu-hub-pagination')).toHaveCount(0);
    });
  });
}
