/**
 * ADU Add Page dialog discover progress (spec 343): clicking Next
 * on step 1 swaps the account list for a centred progress view —
 * "Loading pages from X of Y accounts…", the sub-line, and a gold
 * bar — while discover runs in parallel. X counts settled accounts
 * (ready or error), the subtitle stays on step 1, Next is
 * disabled, and step 2 opens only when every account has settled.
 *
 * Hermetic, per the spec 137-A3 pattern: the shared fixture
 * boundary serves the layout, and the routes registered below —
 * after the shared fixtures, so they take precedence — serve the
 * hub list, the options picker data, and the live-discover call
 * per account. Each discover response is gated on a promise the
 * test releases one account at a time, so the count is observed
 * mid-run deterministically. Account B settles as an auth-dead 403
 * (never retried): it must still count toward X, and its error +
 * Retry must render on the pages step with the other accounts'
 * pages listed. No live network, no real backend. The production
 * build itself (routing, middleware session verification, tenant
 * layout, components) runs for real.
 */
import { test, expect } from '@playwright/test';
import { createFixtureState, installApiFixtures } from './fixtures/api';
import { SESSION_COOKIE, TENANT } from './fixtures/tenant';

const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_B = '22222222-2222-4222-8222-222222222222';
const ACCOUNT_C = '33333333-3333-4333-8333-333333333333';

const ACCOUNTS = [
  { id: ACCOUNT_A, name: 'First Account', page: 'First Page' },
  { id: ACCOUNT_B, name: 'Second Account', page: 'Second Page' },
  { id: ACCOUNT_C, name: 'Third Account', page: 'Third Page' },
] as const;

function discoverPayload(accountId: string, accountName: string, pageName: string) {
  return {
    accountId,
    accountDisplayName: accountName,
    pages: [
      {
        fbPageId: `fb-${pageName.toLowerCase().replaceAll(' ', '-')}`,
        pageName,
        profilePictureUrl: null,
        category: 'Digital creator',
        currentFollowers: 10,
        followersCount: 10,
        tasks: [],
        isImported: false,
      },
    ],
    total: 1,
    truncated: false,
    partial: false,
    droppedCount: 0,
  };
}

/**
 * Registers the hub list, options, and per-account discover routes.
 * Every discover response waits on its account's gate; the test
 * releases gates to settle accounts one at a time. Account B
 * settles as a 403 once released. Returns the release functions.
 */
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
          accounts: ACCOUNTS.map((a) => ({
            id: a.id,
            external_account_id: a.id.slice(0, 3),
            display_name: a.name,
            avatar_url: null,
            status: 'connected',
          })),
          pages: [],
          configured: [],
        }),
      }),
  );
  const gates = new Map<string, { promise: Promise<void>; release: () => void }>();
  for (const account of ACCOUNTS) {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    gates.set(account.id, { promise, release });
    await page.route(
      (url) =>
        url.pathname ===
        `/api/tenant/${TENANT.subdomain}/accounts/${account.id}/pages/discover`,
      async (route) => {
        await gates.get(account.id)!.promise;
        if (account.id === ACCOUNT_B) {
          return route.fulfill({
            status: 403,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Facebook account connection is not valid' }),
          });
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(discoverPayload(account.id, account.name, account.page)),
        });
      },
    );
  }
  return (accountId: string) => gates.get(accountId)!.release();
}

for (const viewport of [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844 },
]) {
  test.describe(`ADU Add Page discover progress — ${viewport.name} (${viewport.width}px)`, () => {
    test.beforeEach(async ({ page, context }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await context.addCookies([SESSION_COOKIE]);
      const state = createFixtureState();
      await installApiFixtures(page, state);
    });

    test('progress view replaces the list, counts settled (failed included), then step 2 opens', async ({ page }) => {
      const release = await installDialogFixtures(page);
      await page.goto(`/tenant/${TENANT.subdomain}/auto-download-upload`);
      await page.getByRole('button', { name: 'Add Page' }).click();
      await expect(page.getByText('Step 1 of 4: Select Accounts')).toBeVisible();
      for (const account of ACCOUNTS) {
        await page.getByTestId(`adu-account-checkbox-${account.id}`).click();
      }
      await page.getByTestId('adu-accounts-next-btn').click();

      // The account list is replaced by the progress view; the
      // subtitle stays on step 1 and Next cannot be acted on.
      await expect(page.getByTestId('adu-discover-progress')).toBeVisible();
      await expect(page.getByText('Loading pages from 0 of 3 accounts…')).toBeVisible();
      await expect(
        page.getByText('Pages from every selected account are loaded together.'),
      ).toBeVisible();
      await expect(page.getByText('Step 1 of 4: Select Accounts')).toBeVisible();
      await expect(page.getByTestId('adu-accounts-list')).toHaveCount(0);
      await expect(page.getByTestId('adu-accounts-next-btn')).toBeDisabled();
      const bar = page.getByTestId('adu-discover-progress-bar');
      await expect(bar).toHaveAttribute('aria-valuenow', '0');
      await expect(bar).toHaveAttribute('aria-valuemax', '3');
      // No horizontal overflow at this width.
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);

      // One account settles ready: the count and bar move, step 2
      // has not opened on the partial list.
      release(ACCOUNT_A);
      await expect(page.getByText('Loading pages from 1 of 3 accounts…')).toBeVisible();
      await expect(bar).toHaveAttribute('aria-valuenow', '1');
      await expect(page.getByText('Step 2 of 4: Select Pages')).toHaveCount(0);

      // The failed account settles as an error and still counts.
      release(ACCOUNT_B);
      await expect(page.getByText('Loading pages from 2 of 3 accounts…')).toBeVisible();
      await expect(bar).toHaveAttribute('aria-valuenow', '2');

      // Last account settles: step 2 opens with the healthy
      // accounts' pages and the failed account's error + Retry.
      release(ACCOUNT_C);
      await expect(page.getByText('Step 2 of 4: Select Pages')).toBeVisible();
      await expect(page.getByTestId('adu-discover-progress')).toHaveCount(0);
      await expect(page.getByText('First Page', { exact: true })).toBeVisible();
      await expect(page.getByText('Third Page', { exact: true })).toBeVisible();
      await expect(page.getByTestId(`adu-discover-error-${ACCOUNT_B}`)).toBeVisible();
      await expect(page.getByTestId(`adu-discover-retry-${ACCOUNT_B}`)).toBeVisible();
    });

    test('one account selected still shows the progress view (0 of 1)', async ({ page }) => {
      const release = await installDialogFixtures(page);
      await page.goto(`/tenant/${TENANT.subdomain}/auto-download-upload`);
      await page.getByRole('button', { name: 'Add Page' }).click();
      await expect(page.getByText('Step 1 of 4: Select Accounts')).toBeVisible();
      await page.getByTestId(`adu-account-checkbox-${ACCOUNT_A}`).click();
      await page.getByTestId('adu-accounts-next-btn').click();

      await expect(page.getByText('Loading pages from 0 of 1 accounts…')).toBeVisible();
      await expect(page.getByTestId('adu-accounts-list')).toHaveCount(0);
      await expect(page.getByTestId('adu-accounts-next-btn')).toBeDisabled();

      release(ACCOUNT_A);
      await expect(page.getByText('Step 2 of 4: Select Pages')).toBeVisible();
      await expect(page.getByText('First Page', { exact: true })).toBeVisible();
      await expect(page.getByTestId('adu-discover-progress')).toHaveCount(0);
    });
  });
}
