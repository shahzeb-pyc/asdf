/**
 * ADU Add Page dialog — a disconnected page is re-addable (spec 307).
 *
 * The limbo bug: disconnecting an ADU page stripped its destination
 * (status `disconnected`, token removed) but left the `adu_configs`
 * row behind, so the Add Page dialog said "Already added" while the
 * ADU hub hid the page — invisible and un-addable. The dialog must
 * treat a disconnected destination as addable again.
 *
 * - Disconnected + configured (stale config) -> selectable, no
 *   "Already added" label.
 * - Active + configured -> still "Already added", disabled, checked.
 * - Paused (disconnected + `fb_status: 'paused'`) + configured ->
 *   still "Already added": pausing is a live state, not a removal.
 *
 * Hermetic, per the spec 137-A3 pattern: the shared fixture boundary
 * serves the layout, and the routes registered below — after the
 * shared fixtures, so they take precedence — serve the hub list, the
 * options picker data, and the live-discover call. No live network,
 * no real backend. The production build itself (routing, middleware
 * session verification, tenant layout, components) runs for real.
 *
 * The limbo case MUST fail on today's code: the dialog reads
 * configuredDestinationIds straight from `adu_configs` with no
 * destination-status filter, so the disconnected page says
 * "Already added" (3 labels instead of 2) and its checkbox is
 * disabled.
 */
import { test, expect } from '@playwright/test';
import { createFixtureState, installApiFixtures } from './fixtures/api';
import { SESSION_COOKIE, TENANT } from './fixtures/tenant';

const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';

function discoverPayload(accountId: string, accountName: string, pages: { fbPageId: string; pageName: string }[]) {
  return {
    accountId,
    accountDisplayName: accountName,
    pages: pages.map((p) => ({
      fbPageId: p.fbPageId,
      pageName: p.pageName,
      profilePictureUrl: null,
      category: 'Digital creator',
      currentFollowers: 10,
      followersCount: 10,
      tasks: [],
      isImported: false,
    })),
    total: pages.length,
    truncated: false,
    partial: false,
    droppedCount: 0,
  };
}

async function installDialogFixtures(page: import('@playwright/test').Page) {
  await page.route(
    (url) => url.pathname === `/api/tenant/${TENANT.subdomain}/auto-download-upload`,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          configs: [],
          stats: { totalPages: 0, activePages: 0, followersGained: 0, totalFollowers: 0, errorPages: 0 },
          totalPages: 0,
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
            { id: ACCOUNT_A, external_account_id: '111', display_name: 'Shahzeb Malik', avatar_url: null, status: 'connected' },
          ],
          pages: [
            {
              id: 'dest-disconnected',
              account_id: ACCOUNT_A,
              external_destination_id: 'fb-page-109',
              name: 'Disconnected ADU Page',
              avatar_url: null,
              status: 'disconnected',
              metadata: { category: 'Digital creator', current_followers: 1200 },
            },
            {
              id: 'dest-active',
              account_id: ACCOUNT_A,
              external_destination_id: 'fb-page-101',
              name: 'Ellie Blossom',
              avatar_url: null,
              status: 'active',
              metadata: { category: 'Digital creator', current_followers: 1 },
            },
            {
              id: 'dest-paused',
              account_id: ACCOUNT_A,
              external_destination_id: 'fb-page-110',
              name: 'Paused ADU Page',
              avatar_url: null,
              status: 'disconnected',
              metadata: { category: 'Digital creator', fb_status: 'paused', current_followers: 50 },
            },
          ],
          configured: [
            { destination_id: 'dest-disconnected', source_platform: 'tiktok', source_username: 'gone' },
            { destination_id: 'dest-active', source_platform: 'tiktok', source_username: 'live' },
            { destination_id: 'dest-paused', source_platform: 'tiktok', source_username: 'paused' },
          ],
        }),
      }),
  );
  await page.route(
    (url) =>
      url.pathname ===
      `/api/tenant/${TENANT.subdomain}/accounts/${ACCOUNT_A}/pages/discover`,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          discoverPayload(ACCOUNT_A, 'Shahzeb Malik', [
            { fbPageId: 'fb-page-109', pageName: 'Disconnected ADU Page' },
            { fbPageId: 'fb-page-101', pageName: 'Ellie Blossom' },
            { fbPageId: 'fb-page-110', pageName: 'Paused ADU Page' },
          ]),
        ),
      }),
  );
}

/** Opens the dialog, picks the account, and walks to step 2. */
async function openStep2(page: import('@playwright/test').Page) {
  await page.goto(`/tenant/${TENANT.subdomain}/auto-download-upload`);
  await page.getByRole('button', { name: 'Add Page' }).click();
  await expect(page.getByText('Step 1 of 4: Select Accounts')).toBeVisible();
  await page.getByTestId(`adu-account-checkbox-${ACCOUNT_A}`).click();
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByText('Step 2 of 4: Select Pages')).toBeVisible();
}

for (const viewport of [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844 },
]) {
  test.describe(`ADU Add Page disconnected re-add — ${viewport.name} (${viewport.width}px)`, () => {
    test.beforeEach(async ({ page, context }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await context.addCookies([SESSION_COOKIE]);
      const state = createFixtureState();
      await installApiFixtures(page, state);
    });

    test('a disconnected page with a stale config is selectable; active and paused pages stay Already added', async ({
      page,
    }) => {
      await installDialogFixtures(page);
      await openStep2(page);

      await expect(page.getByText('Disconnected ADU Page', { exact: true })).toBeVisible();
      await expect(page.getByText('Ellie Blossom', { exact: true })).toBeVisible();
      await expect(page.getByText('Paused ADU Page', { exact: true })).toBeVisible();

      // Exactly two "Already added" labels: the active page and the
      // paused page. The disconnected page must NOT carry one — on
      // today's code it does, so this count is 3 and the test fails.
      await expect(page.getByText('Already added')).toHaveCount(2);

      // The disconnected page's checkbox is enabled and unchecked —
      // the page can be picked again.
      const disconnectedBox = page.getByTestId(`adu-page-checkbox-${ACCOUNT_A}-fb-page-109`);
      await expect(disconnectedBox).toBeEnabled();
      await expect(disconnectedBox).toHaveAttribute('data-state', 'unchecked');

      // The active and paused pages stay checked-and-disabled.
      const activeBox = page.getByTestId(`adu-page-checkbox-${ACCOUNT_A}-fb-page-101`);
      await expect(activeBox).toBeDisabled();
      await expect(activeBox).toHaveAttribute('data-state', 'checked');
      const pausedBox = page.getByTestId(`adu-page-checkbox-${ACCOUNT_A}-fb-page-110`);
      await expect(pausedBox).toBeDisabled();
      await expect(pausedBox).toHaveAttribute('data-state', 'checked');

      // And the disconnected page is actually selectable: clicking
      // it checks it and lets the flow continue to step 3.
      await disconnectedBox.click();
      await expect(disconnectedBox).toHaveAttribute('data-state', 'checked');
      await page.getByRole('button', { name: 'Next' }).click();
      await expect(page.getByText('Step 3 of 4: Sources')).toBeVisible();
    });
  });
}
