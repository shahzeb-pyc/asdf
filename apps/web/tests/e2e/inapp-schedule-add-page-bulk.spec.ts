/**
 * Spec 342 — bulk Add Page in a real browser: select-all accounts,
 * combined page list from two accounts, select-all pages, timezone,
 * posting times, one import call per account, toast. Desktop + phone.
 * Hermetic fixture boundary, same pattern as inapp-schedule-list.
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
const SECOND_ACCOUNT = {
  ...CONNECTED_ACCOUNT,
  id: '44444444-4444-4444-8444-444444444444',
  fbAccountId: '100000000000100',
  displayName: 'E2E Second Account',
  totalConnectedPagesCount: 0,
  scheduleConnectedPagesCount: 0,
};

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

async function installBulkFixtures(page: Page) {
  const state = createFixtureState({
    accounts: [
      { ...CONNECTED_ACCOUNT, scheduleConnectedPagesCount: 1 },
      SECOND_ACCOUNT,
    ],
  });
  await installApiFixtures(page, state);
  await page.route(
    (url) => url.pathname === `/api/tenant/${SUB}/pages/stats`,
    (route) =>
      json(route, {
        stats: {
          totalPages: 0,
          activePages: 0,
          followersGained: 0,
          totalFollowers: 0,
        },
      })
  );
  await page.route(
    (url) => url.pathname === `/api/tenant/${SUB}/pages`,
    (route) => {
      const { items, total, page: pageNum, limit, totalPages } =
        paginateFixtureList(route, [], () => true);
      return json(route, { pages: items, total, page: pageNum, limit, totalPages });
    }
  );
  const discovered: Record<string, unknown[]> = {
    [CONNECTED_ACCOUNT.id]: [
      {
        fbPageId: '100000000000201',
        pageName: 'Alpha Bulk Page',
        profilePictureUrl: null,
        category: 'Business Page',
        currentFollowers: 120,
        followersCount: 120,
        tasks: [],
        isImported: false,
      },
    ],
    [SECOND_ACCOUNT.id]: [
      {
        fbPageId: '100000000000202',
        pageName: 'Beta Bulk Page',
        profilePictureUrl: null,
        category: 'Media',
        currentFollowers: 340,
        followersCount: 340,
        tasks: [],
        isImported: false,
      },
    ],
  };
  for (const account of [CONNECTED_ACCOUNT, SECOND_ACCOUNT]) {
    await page.route(
      (url) =>
        url.pathname ===
        `/api/tenant/${SUB}/accounts/${account.id}/pages/discover`,
      (route) =>
        json(route, {
          accountId: account.id,
          accountDisplayName: account.displayName,
          pages: discovered[account.id],
          total: 1,
          truncated: false,
          partial: false,
          droppedCount: 0,
        })
    );
  }
  const importBodies: Array<Record<string, unknown>> = [];
  await page.route(`**/api/tenant/${SUB}/pages/import`, (route) => {
    const body = route.request().postDataJSON() as {
      accountId: string;
      selectedPageIds: string[];
    };
    importBodies.push(body);
    return json(route, {
      success: true,
      importedCount: body.selectedPageIds.length,
      pages: body.selectedPageIds.map((fbPageId, i) => ({
        id: `a9999999-9999-4999-8999-99999999999${i}`,
        fbPageId,
        pageName: fbPageId,
      })),
    });
  });
  return { importBodies };
}

for (const viewport of [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844 },
]) {
  test.describe(`bulk Add Page — ${viewport.name}`, () => {
    test.beforeEach(async ({ page, context }) => {
      await page.setViewportSize({
        width: viewport.width,
        height: viewport.height,
      });
      await context.addCookies([SESSION_COOKIE]);
    });

    test('select all accounts, combined pages, import per account', async ({
      page,
    }) => {
      const fixture = await installBulkFixtures(page);
      await page.goto(`/tenant/${SUB}/inapp-schedule`);
      await page.getByTestId('header-add-page-btn').click();
      await expect(page.getByTestId('add-page-modal')).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByText('Step 1 of 4: Select Accounts')).toBeVisible();
      await expectNoDocumentOverflow(page);

      await page.getByTestId('select-all-accounts-btn').click();
      await expect(page.getByText('2 accounts selected')).toBeVisible();
      await page.getByTestId('accounts-next-btn').click();

      await expect(page.getByTestId('discovered-pages-list')).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByText('Alpha Bulk Page')).toBeVisible();
      await expect(page.getByText('Beta Bulk Page')).toBeVisible();
      await expect(page.getByText('via E2E Connected Account')).toBeVisible();
      await expect(page.getByText('via E2E Second Account')).toBeVisible();
      await expectNoDocumentOverflow(page);

      await page.getByTestId('select-all-pages-btn').click();
      await page.getByTestId('pages-next-btn').click();
      await page.getByTestId('add-page-timezone-search-input').fill('Karachi');
      await page
        .getByTestId('add-page-timezone-option-Asia/Karachi')
        .click();
      await page.getByTestId('continue-to-posting-times-btn').click();
      await expect(page.getByText('Step 4 of 4: Set Posting Times')).toBeVisible();
      await expect(page.getByTestId('timing-scope-all-btn')).toBeVisible();
      await expect(page.getByTestId('timing-scope-separate-btn')).toBeVisible();
      await page.getByTestId('confirm-add-pages-btn').click();

      await expect(page.locator('[data-sonner-toast]')).toContainText(
        '2 Facebook Pages added'
      );
      await expect(page.getByTestId('add-page-modal')).toHaveCount(0);
      expect(fixture.importBodies).toHaveLength(2);
      expect(
        fixture.importBodies.map((b) => b.accountId).sort()
      ).toEqual([CONNECTED_ACCOUNT.id, SECOND_ACCOUNT.id].sort());
    });
  });
}
