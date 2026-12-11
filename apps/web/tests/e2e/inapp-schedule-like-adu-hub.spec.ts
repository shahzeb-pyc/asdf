/**
 * Schedule hub like ADU (spec 321): the hub's top section and cards
 * match the ADU hub — a four-stat Analytics row, the ring pill next
 * to Add Page, a pill search + status/sort pills, the tabs at the
 * filter row's right end, 50 cards per page on the ADU grid, and
 * ADU's minimal Previous / "Page X of Y" / Next pagination.
 *
 * Hermetic, per the spec 137-A3 pattern: the shared fixture boundary
 * serves the layout, and the Schedule hub list + stats routes
 * registered below — after the shared fixtures, so they take
 * precedence — serve 55 fixture pages sliced at the new 50-per-page
 * size, with the workspace-global stats. The stub mimics the server
 * contract: the real route now asks for p_limit 50 and sorts
 * server-side (proved at the route level by the vitest sort/page-size
 * tests — reverting the route's page size or sort fails those), so the
 * stub slices at 50 and sorts by the ?sort= param. This spec proves
 * the client side in a real browser: the stats row renders, a full
 * page renders 50 cards, the pagination walks, the sort dropdown
 * reorders, and the layout holds at mobile widths.
 */
import { test, expect, type Page, type Route } from '@playwright/test';

import {
  CONNECTED_ACCOUNT,
  createFixtureState,
  installApiFixtures,
  paginateFixtureList,
} from './fixtures/api';
import { expectNoDocumentOverflow } from './fixtures/mobile';
import { SESSION_COOKIE, TENANT } from './fixtures/tenant';

const SUB = TENANT.subdomain;
const PAGE_SIZE = 50;

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

function fixturePage(i: number) {
  const status =
    i === 3 ? 'invalid_token' : i >= 54 ? 'paused' : 'active';
  return {
    // UUID id: the client parses the list through the Zod view
    // schema (id must be a UUID) — 'hub-01' style ids fail the
    // parse and the hub renders the load-error state instead.
    id: `33333333-3333-4333-8333-3333333333${String(i).padStart(2, '0')}`,
    facebookAccountId: CONNECTED_ACCOUNT.id,
    accountDisplayName: CONNECTED_ACCOUNT.displayName,
    fbPageId: `100000000000${100 + i}`,
    pageName: `Hub Page ${String(i).padStart(2, '0')}`,
    profilePictureUrl: null,
    category: 'Business Page',
    timezone: 'UTC',
    startingFollowers: 0,
    currentFollowers: i * 100,
    followersGained: i,
    followersCount: i * 100,
    status,
    tasks: [],
    createdAt: new Date(Date.UTC(2026, 10, i)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 10, i)).toISOString(),
  };
}

// 55 pages: total 55, active 52, gained 1+…+55 = 1,540,
// followers 100 × 1,540 = 154,000. Page 03 is the attention page
// (invalid_token); page 55 has the most followers (5,500).
const HUB_PAGES = Array.from({ length: 55 }, (_, i) => fixturePage(i + 1));

function sortFixturePages(
  pages: Array<Record<string, unknown>>,
  params: URLSearchParams
) {
  const sort = params.get('sort') ?? 'attention';
  const createdDesc = (a: Record<string, unknown>, b: Record<string, unknown>) =>
    Date.parse(String(b.createdAt)) - Date.parse(String(a.createdAt));
  const rank = (status: unknown) =>
    ['invalid_token', 'page_checkpoint', 'fb_rate_limited'].includes(
      String(status)
    )
      ? 0
      : status === 'paused'
        ? 1
        : status === 'active'
          ? 2
          : 3;
  switch (sort) {
    case 'newest':
      return [...pages].sort(createdDesc);
    case 'most_followers':
      return [...pages].sort(
        (a, b) =>
          Number(b.currentFollowers) - Number(a.currentFollowers) ||
          createdDesc(a, b)
      );
    case 'most_gained':
      return [...pages].sort(
        (a, b) =>
          Math.max(Number(b.followersGained), 0) -
            Math.max(Number(a.followersGained), 0) || createdDesc(a, b)
      );
    case 'least_followers':
      return [...pages].sort(
        (a, b) =>
          Number(a.currentFollowers) - Number(b.currentFollowers) ||
          createdDesc(a, b)
      );
    default:
      return [...pages].sort(
        (a, b) => rank(a.status) - rank(b.status) || createdDesc(a, b)
      );
  }
}

async function installHubFixtures(page: Page) {
  const state = createFixtureState({ accounts: [CONNECTED_ACCOUNT] });
  await installApiFixtures(page, state);
  await page.route(
    (url) => url.pathname === `/api/tenant/${SUB}/pages/stats`,
    (route) =>
      json(route, {
        stats: {
          totalPages: HUB_PAGES.length,
          activePages: HUB_PAGES.filter((p) => p.status === 'active').length,
          followersGained: HUB_PAGES.reduce((sum, p) => sum + p.followersGained, 0),
          totalFollowers: HUB_PAGES.reduce((sum, p) => sum + p.currentFollowers, 0),
        },
      })
  );
  await page.route(
    (url) => url.pathname === `/api/tenant/${SUB}/pages`,
    (route) => {
      const params = new URL(route.request().url()).searchParams;
      const { items, total, page, limit, totalPages } =
        paginateFixtureList(route, sortFixturePages(HUB_PAGES, params), (p, params) => {
          const search = params.get('search')?.trim().toLowerCase();
          if (
            search &&
            !String(p.pageName ?? '').toLowerCase().includes(search)
          ) {
            return false;
          }
          const status = params.get('status');
          if (status && status !== 'all') {
            if (status === 'needs_attention') {
              if (
                !['invalid_token', 'page_checkpoint', 'fb_rate_limited'].includes(
                  String(p.status ?? '')
                )
              ) {
                return false;
              }
            } else if (p.status !== status) {
              return false;
            }
          }
          return true;
        });
      return json(route, { pages: items, total, page, limit, totalPages });
    }
  );
}

test.describe('schedule hub like ADU (spec 321)', () => {
  test.beforeEach(async ({ context }) => {
    await context.addCookies([SESSION_COOKIE]);
  });

  test('stats row renders the four ADU stats and no subtitle', async ({ page }) => {
    await installHubFixtures(page);
    await page.goto(`/tenant/${SUB}/inapp-schedule`);

    await expect(page.getByTestId('inapp-schedule-grid')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('inapp-schedule-page-subtitle')).toHaveCount(0);
    const overview = page.getByTestId('inapp-schedule-overview');
    await expect(overview).toBeVisible();
    await expect(overview).toContainText('Total Pages');
    await expect(overview).toContainText('Active Pages');
    await expect(overview).toContainText('Followers Gained');
    await expect(overview).toContainText('Total Followers');
    // 55 total, 52 active, +1,540 gained, 154,000 followers.
    await expect(overview).toContainText('55');
    await expect(overview).toContainText('52');
    await expect(overview).toContainText('+1,540');
    await expect(overview).toContainText('154,000');
  });

  test('50 cards per page with ADU minimal pagination', async ({ page }) => {
    await installHubFixtures(page);
    await page.goto(`/tenant/${SUB}/inapp-schedule`);

    const grid = page.getByTestId('inapp-schedule-grid');
    await expect(grid).toBeVisible({ timeout: 15_000 });
    // Direct children only: each card also carries a nested
    // `page-card-arrow`, so the bare prefix selector counts 100.
    const cards = grid.locator(':scope > [data-testid^="page-card-"]');
    await expect(cards).toHaveCount(PAGE_SIZE);

    const pagination = page.getByTestId('inapp-schedule-pagination');
    await expect(pagination).toBeVisible();
    await expect(pagination).toContainText('Page 1 of 2');
    await expect(page.getByTestId('inapp-schedule-prev-page-btn')).toBeDisabled();
    await expect(page.getByTestId('inapp-schedule-next-page-btn')).toBeEnabled();

    await page.getByTestId('inapp-schedule-next-page-btn').click();
    await expect(pagination).toContainText('Page 2 of 2');
    await expect(cards).toHaveCount(5);
    await expect(page.getByTestId('inapp-schedule-next-page-btn')).toBeDisabled();
    await expect(page.getByTestId('inapp-schedule-prev-page-btn')).toBeEnabled();

    await page.getByTestId('inapp-schedule-prev-page-btn').click();
    await expect(pagination).toContainText('Page 1 of 2');
    await expect(cards).toHaveCount(PAGE_SIZE);
  });

  test('sort dropdown reorders by Most Followers, Attention First restores', async ({ page }) => {
    await installHubFixtures(page);
    await page.goto(`/tenant/${SUB}/inapp-schedule`);

    const grid = page.getByTestId('inapp-schedule-grid');
    await expect(grid).toBeVisible({ timeout: 15_000 });
    const cards = grid.locator(':scope > [data-testid^="page-card-"]');
    // Default attention-first: the invalid-token page leads.
    await expect(cards.first()).toContainText('Hub Page 03');

    await page.getByLabel('Sort pages').click();
    await page.getByRole('option', { name: 'Most Followers', exact: true }).click();
    await expect(cards.first()).toContainText('Hub Page 55');

    await page.getByLabel('Sort pages').click();
    await page.getByRole('option', { name: 'Attention First', exact: true }).click();
    await expect(cards.first()).toContainText('Hub Page 03');
  });

  test('mobile gate: stats row stays four across with no overflow at 390', async ({ page }) => {
    await installHubFixtures(page);
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(`/tenant/${SUB}/inapp-schedule`);

    await expect(page.getByTestId('inapp-schedule-grid')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('inapp-schedule-overview')).toBeVisible();
    await expect(page.getByTestId('inapp-schedule-scale-toolbar')).toBeVisible();
    await expect(page.getByTestId('inapp-schedule-filter-needs-attention')).toBeVisible();
    await expectNoDocumentOverflow(page);
  });
});
