/**
 * Pages list + Add Page flow (spec 131 PR-131-2).
 *
 * Drives the rebuilt Pages surface in the browser against the
 * fixture-served production build: populated list (attention-first
 * ordering + scale toolbar), empty state, filtered-to-zero with
 * one-click clear, and the two-step Add Page flow (account pick →
 * discover → select → import → finish summary banner). Also carries
 * the spec 142 mobile gate for this surface: the list and the
 * multi-step dialog are exercised at 320 / 390 / 768 CSS px with
 * zero-document-overflow and compact-target assertions (the Add action is the compact 36px control height — Shahzeb 2026-10-24, spec 129 OD-4 as amended).
 *
 * All API reads/writes are fixture-served at the browser boundary
 * (fixtures/api.ts + the route overrides below) — no production
 * data, no real third-party traffic.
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

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

function fixturePage(overrides: Record<string, unknown>) {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    facebookAccountId: CONNECTED_ACCOUNT.id,
    accountDisplayName: CONNECTED_ACCOUNT.displayName,
    fbPageId: '100000000000001',
    pageName: 'E2E Test Page',
    profilePictureUrl: null,
    category: 'Business Page',
    timezone: 'UTC',
    startingFollowers: 120,
    currentFollowers: 132,
    followersGained: 12,
    followersCount: 132,
    status: 'active',
    tasks: [],
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    ...overrides,
  };
}

const FIVE_PAGES = [
  fixturePage({ id: 'a1111111-1111-4111-8111-111111111111', pageName: 'Alpha Reels', fbPageId: '100000000000011', status: 'active', createdAt: '2026-10-01T00:00:00.000Z' }),
  fixturePage({ id: 'a2222222-2222-4222-8222-222222222222', pageName: 'Beta Paused', fbPageId: '100000000000012', status: 'paused', createdAt: '2026-10-02T00:00:00.000Z' }),
  fixturePage({ id: 'a3333333-3333-4333-8333-333333333333', pageName: 'Gamma Expired', fbPageId: '100000000000013', status: 'invalid_token', createdAt: '2026-10-03T00:00:00.000Z' }),
  fixturePage({ id: 'a4444444-4444-4444-8444-444444444444', pageName: 'Delta Daily', fbPageId: '100000000000014', status: 'active', createdAt: '2026-10-04T00:00:00.000Z' }),
  fixturePage({ id: 'a5555555-5555-4555-8555-555555555555', pageName: 'Epsilon Eats', fbPageId: '100000000000015', status: 'active', createdAt: '2026-10-05T00:00:00.000Z' }),
];

async function installPagesFixtures(
  page: Page,
  pages: Array<Record<string, unknown>>
) {
  const state = createFixtureState({ accounts: [CONNECTED_ACCOUNT] });
  await installApiFixtures(page, state);
  // Spec 321: the hub stats endpoint — the fake serves the
  // workspace-global totals from the same dataset, so the stats row
  // can never change with the list filters.
  await page.route(
    (url) => url.pathname === `/api/tenant/${SUB}/pages/stats`,
    (route) => {
      const stats = {
        totalPages: pages.length,
        activePages: pages.filter((p) => p.status === 'active').length,
        followersGained: pages.reduce(
          (sum, p) => sum + Math.max(Number(p.followersGained ?? 0), 0),
          0
        ),
        totalFollowers: pages.reduce(
          (sum, p) => sum + Number(p.currentFollowers ?? 0),
          0
        ),
      };
      return json(route, { stats });
    }
  );
  // Registered after the shared fixtures so these take precedence.
  // Exact-pathname predicate + server-side filtering/slicing: the
  // client now sends ?page=&limit=&search=&status=&account=, and a
  // bare glob would not match a URL carrying a query string.
  await page.route(
    (url) => url.pathname === `/api/tenant/${SUB}/pages`,
    (route) => {
      const { items, total, page, limit, totalPages } =
        paginateFixtureList(route, pages, (p, params) => {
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
          const account = params.get('account');
          if (account && account !== 'all') {
            if (
              p.accountDisplayName !== account &&
              p.facebookAccountId !== account
            ) {
              return false;
            }
          }
          return true;
        });
      return json(route, { pages: items, total, page, limit, totalPages });
    }
  );
  // Spec 174 2A: the Schedule dialog now sends ?section=schedule, so
  // the interception matches on the exact pathname (a bare glob would
  // not match a URL carrying a query string — same reason as /pages
  // above).
  await page.route(
    (url) =>
      url.pathname ===
      `/api/tenant/${SUB}/accounts/${CONNECTED_ACCOUNT.id}/pages/discover`,
    (route) =>
      json(route, {
        accountId: CONNECTED_ACCOUNT.id,
        accountDisplayName: CONNECTED_ACCOUNT.displayName,
        pages: [
          {
            fbPageId: '100000000000099',
            pageName: 'Discovered Page',
            profilePictureUrl: null,
            category: 'Business Page',
            currentFollowers: 42,
            followersCount: 42,
            tasks: [],
            isImported: false,
          },
        ],
        total: 1,
      })
  );
  await page.route(`**/api/tenant/${SUB}/pages/import`, (route) =>
    json(route, {
      success: true,
      importedCount: 1,
      pages: [
        {
          id: 'a9999999-9999-4999-8999-999999999999',
          fbPageId: '100000000000099',
          pageName: 'Discovered Page',
        },
      ],
    })
  );
}

test.describe('in-app schedule list + add page (spec 131 PR-131-2)', () => {
  test.beforeEach(async ({ context }) => {
    await context.addCookies([SESSION_COOKIE]);
  });

  test('populated list renders attention-first with the scale toolbar', async ({ page }) => {
    await installPagesFixtures(page, FIVE_PAGES);
    await page.goto(`/tenant/${SUB}/inapp-schedule`);

    await expect(page.getByTestId('inapp-schedule-grid')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('inapp-schedule-scale-toolbar')).toBeVisible();
    // Spec 321: no subtitle anymore — the ADU-style stats row
    // carries the counts (5 total, 3 active, +60 gained, 660
    // followers across the five fixture pages).
    await expect(page.getByTestId('inapp-schedule-page-subtitle')).toHaveCount(0);
    const overview = page.getByTestId('inapp-schedule-overview');
    await expect(overview).toBeVisible();
    await expect(overview).toContainText('Total Pages');
    await expect(overview).toContainText('Active Pages');
    await expect(overview).toContainText('+60');
    await expect(overview).toContainText('660');
    // Attention-first: the invalid-token card leads the grid.
    const firstCard = page.getByTestId('inapp-schedule-grid').locator('[data-testid^="page-card-"]').first();
    await expect(firstCard).toContainText('Gamma Expired');
  });

  test('spec-155 error pages render instead of failing the list (spec 280)', async ({ page }) => {
    // Pre-fix the client schema rejected this whole response: the
    // list errored with "Couldn't load your pages" whenever a
    // visible page carried one of the six spec-155 statuses.
    const ERROR_PAGES = [
      fixturePage({ id: 'b1111111-1111-4111-8111-111111111111', pageName: 'Check Dev Page', fbPageId: '100000000000021', status: 'check_developer_app', createdAt: '2026-10-01T00:00:00.000Z' }),
      fixturePage({ id: 'b2222222-2222-4222-8222-222222222222', pageName: 'Missing Access Page', fbPageId: '100000000000022', status: 'missing_page_access', createdAt: '2026-10-02T00:00:00.000Z' }),
    ];
    await installPagesFixtures(page, ERROR_PAGES);

    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/tenant/${SUB}/inapp-schedule`);

      await expect(page.getByTestId('inapp-schedule-grid')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId('inapp-schedule-load-error')).toHaveCount(0);
      const grid = page.getByTestId('inapp-schedule-grid');
      await expect(grid).toContainText('Check Dev Page');
      await expect(grid).toContainText('Check developer app');
      await expect(grid).toContainText('Missing Access Page');
      await expect(grid).toContainText('Missing page access');
      // Spec 321: the stats row (2 total, 0 active, +24 gained,
      // 264 followers) replaces the subtitle.
      await expect(page.getByTestId('inapp-schedule-page-subtitle')).toHaveCount(0);
      const overview = page.getByTestId('inapp-schedule-overview');
      await expect(overview).toBeVisible();
      await expect(overview).toContainText('+24');
      await expect(overview).toContainText('264');
      await expectNoDocumentOverflow(page);
    }
  });

  test('empty state renders with its one primary action and the always-visible toolbar', async ({ page }) => {
    await installPagesFixtures(page, []);
    await page.goto(`/tenant/${SUB}/inapp-schedule`);

    await expect(page.getByTestId('inapp-schedule-empty-state')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('empty-state-add-page-btn')).toBeVisible();
    // Pages list redesign + pagination: the scale toolbar is no longer
    // gated on page count — always visible once loaded, including the
    // empty state, so a filtered-to-zero view always offers a way back.
    await expect(page.getByTestId('inapp-schedule-scale-toolbar')).toBeVisible();
  });

  test('filtered-to-zero echoes filters and Clear filters restores the list', async ({ page }) => {
    await installPagesFixtures(page, FIVE_PAGES);
    await page.goto(`/tenant/${SUB}/inapp-schedule`);

    await expect(page.getByTestId('inapp-schedule-grid')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('inapp-schedule-search-input').fill('no-such-page');
    await expect(page.getByTestId('inapp-schedule-filter-empty')).toBeVisible();
    await page.getByTestId('inapp-schedule-clear-filters-btn').click();
    await expect(page.getByTestId('inapp-schedule-grid')).toBeVisible({ timeout: 15_000 });
  });

  test('add page flow: pick account, discover, select, import, toast confirmation', async ({ page }) => {
    await installPagesFixtures(page, FIVE_PAGES);
    await page.goto(`/tenant/${SUB}/inapp-schedule`);

    await page.getByTestId('header-add-page-btn').click();
    await expect(page.getByTestId('add-page-modal')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId(`account-checkbox-${CONNECTED_ACCOUNT.id}`).click();
    await page.getByTestId('accounts-next-btn').click();

    await expect(page.getByTestId('discovered-pages-list')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId(`discovered-page-checkbox-${CONNECTED_ACCOUNT.id}-100000000000099`).click();
    // 4-step flow: Step 2 only continues to the timezone step.
    await page.getByTestId('pages-next-btn').click();
    await page.getByTestId('add-page-timezone-search-input').fill('Chicago');
    await page.getByTestId('add-page-timezone-option-America/Chicago').click();
    await page.getByTestId('continue-to-posting-times-btn').click();
    // Step 4 starts with one default posting time, all formats on.
    await expect(page.getByTestId('add-page-posting-time-0')).toBeVisible();
    await page.getByTestId('confirm-add-pages-btn').click();

    // Approved redesign: no persistent confirmation banner — a top-right
    // toast names the import, and the grid is not pushed down by a banner.
    await expect(page.getByTestId('pages-feedback-banner')).toHaveCount(0);
    await expect(page.locator('[data-sonner-toast]')).toContainText(
      '1 Facebook Page added'
    );
    await expect(page.getByTestId('add-page-modal')).toHaveCount(0);
  });

  test('mobile gate: list + add page dialog at 320 / 390 / 768 (spec 142)', async ({ page }) => {
    await installPagesFixtures(page, FIVE_PAGES);

    for (const width of [320, 390, 768]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`/tenant/${SUB}/inapp-schedule`);
      await expect(page.getByTestId('inapp-schedule-grid')).toBeVisible({ timeout: 15_000 });
      await expectNoDocumentOverflow(page);

      const addBtn = page.getByTestId('header-add-page-btn');
      const addBox = await addBtn.boundingBox();
      expect(addBox, 'Add Page target at ' + width).not.toBeNull();
      expect(addBox!.height).toBeGreaterThanOrEqual(36);

      await addBtn.click();
      await expect(page.getByTestId('add-page-modal')).toBeVisible({ timeout: 15_000 });
      await expectNoDocumentOverflow(page);
      const accountRow = page.getByTestId(`select-account-${CONNECTED_ACCOUNT.id}`);
      const rowBox = await accountRow.boundingBox();
      expect(rowBox, 'account row target at ' + width).not.toBeNull();
      expect(rowBox!.height).toBeGreaterThanOrEqual(44);

      await page.getByTestId(`account-checkbox-${CONNECTED_ACCOUNT.id}`).click();
      await page.getByTestId('accounts-next-btn').click();
      await expect(page.getByTestId('discovered-pages-list')).toBeVisible({ timeout: 15_000 });
      await expectNoDocumentOverflow(page);
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('add-page-modal')).toHaveCount(0);
    }
  });
});
