/**
 * ADU detail page — top section redesign (spec 295).
 *
 * Hermetic, per the spec 137-A3 pattern: the shared fixture boundary
 * serves the layout, and the ADU detail routes registered below —
 * after the shared fixtures, so they take precedence — serve one
 * config view from mutable fixture state. No live network, no real
 * backend. The production build itself (routing, middleware session
 * verification, tenant layout, components) runs for real.
 *
 * Acceptance covered: the "Back" control at the top-left carrying the
 * hub query (page, search, sort, status; tab dropped) with no
 * breadcrumb line and no "Back to Hub" button; the Automation label
 * with the shared Switch and the state word beside it, toggling
 * through a real PATCH; the "Remove page" button and its corrected
 * dialog (Cancel closes, confirm DELETEs and returns to the hub);
 * the status pill next to the title; the account shown exactly once
 * as its own "Connected via" row; Facebook Page / Source as chips;
 * followers with the people icon and the gain tucked beside the
 * count (nothing when zero). Desktop 1280 and phone 390.
 */
import { test, expect } from '@playwright/test';
import { createFixtureState, installApiFixtures } from './fixtures/api';
import { SESSION_COOKIE, TENANT } from './fixtures/tenant';

const CONFIG_ID = 'cfg-1';

function configView(overrides: Record<string, unknown> = {}) {
  return {
    id: CONFIG_ID,
    destinationId: 'dest-1',
    destinationName: 'E2E Test Page',
    destinationExternalId: '100000000000001',
    destinationAvatarUrl: null,
    accountName: 'E2E Connected Account',
    accountAvatarUrl: null,
    sourcePlatform: 'tiktok',
    sourceUsername: 'creator_one',
    sourceLink: 'https://www.tiktok.com/@creator_one',
    sourceIdentity: '@creator_one',
    timezone: 'Asia/Karachi',
    postsPerDay: 2,
    scheduleType: 'dailyrandom',
    postingTimes: [],
    status: 'active',
    syncStatus: 'synced',
    displayStatus: 'Active posting',
    destinationStatus: 'active',
    destinationFbStatus: null,
    alert: null,
    followersCount: 120,
    followersGained: 132,
    createdAt: '2026-10-01T00:00:00.000Z',
    postedCount: 10,
    pendingCount: 3,
    failedCount: 1,
    postedToday: 2,
    pendingToday: 1,
    failedToday: 0,
    ...overrides,
  };
}

/** Serves the ADU detail endpoints for whatever state is current. */
async function installAduDetailFixtures(
  page: import('@playwright/test').Page,
  getState: () => Record<string, unknown>,
  setStatus: (status: string) => void,
  onDelete: () => void,
) {
  await page.route(
    `**/api/tenant/${TENANT.subdomain}/auto-download-upload/${CONFIG_ID}**`,
    (route) => {
      const url = new URL(route.request().url());
      const method = route.request().method();
      const json = (body: unknown, status = 200) =>
        route.fulfill({
          status,
          contentType: 'application/json',
          body: JSON.stringify(body),
        });
      if (method === 'DELETE') {
        onDelete();
        return json({ deleted: true });
      }
      if (method === 'PATCH') {
        const body = JSON.parse(route.request().postData() ?? '{}') as {
          status?: string;
        };
        if (body.status) setStatus(body.status);
        return json({ config: configView(getState()) });
      }
      if (url.pathname.endsWith('/reels')) return json({ reels: [] });
      if (url.pathname.endsWith('/failed')) return json({ jobs: [] });
      return json({ config: configView(getState()) });
    }
  );
}

for (const viewport of [
  { name: 'desktop', width: 1280, height: 720 },
  { name: 'phone', width: 390, height: 844 },
]) {
  test.describe(`ADU detail top section — ${viewport.name} (${viewport.width}px)`, () => {
    let state: Record<string, unknown>;
    let deleted = false;

    test.beforeEach(async ({ page, context }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await context.addCookies([SESSION_COOKIE]);
      const fixtureState = createFixtureState();
      await installApiFixtures(page, fixtureState);
      state = {};
      deleted = false;
      await installAduDetailFixtures(
        page,
        () => state,
        (status) => {
          state = {
            ...state,
            status,
            displayStatus: status === 'active' ? 'Active posting' : 'Paused',
          };
        },
        () => {
          deleted = true;
        }
      );
    });

    async function gotoDetail(page: import('@playwright/test').Page, query = '') {
      await page.goto(`/tenant/${TENANT.subdomain}/auto-download-upload/${CONFIG_ID}${query}`);
      // The title heading renders on every tab; 'Total Statistics'
      // only shows on the Overview tab (?tab=reels hides it).
      await expect(page.getByRole('heading', { name: 'E2E Test Page' })).toBeVisible();
    }

    async function assertNoOverflow(page: import('@playwright/test').Page) {
      if (viewport.name !== 'phone') return;
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth
      );
      expect(overflow).toBe(0);
    }

    test('Back sits top-left, carries the hub query, and replaces the breadcrumb and Back to Hub', async ({
      page,
    }) => {
      await gotoDetail(
        page,
        '?page=2&q=e2e&status=Active&sort=Most+Followers&tab=reels'
      );
      const back = page.getByTestId('adu-detail-back-link');
      await expect(back).toBeVisible();
      await expect(back).toHaveText('Back');
      const expected = `/tenant/${TENANT.subdomain}/auto-download-upload?q=e2e&status=Active&sort=Most+Followers&page=2`;
      await expect(back).toHaveAttribute('href', expected);
      // Above the title row: the Back control is the first thing in
      // the header, not beside the title.
      const backBox = await back.boundingBox();
      const titleBox = await page
        .getByRole('heading', { name: 'E2E Test Page' })
        .boundingBox();
      expect(backBox).not.toBeNull();
      expect(titleBox).not.toBeNull();
      expect(backBox!.y + backBox!.height).toBeLessThanOrEqual(titleBox!.y);
      // No breadcrumb line and no "Back to Hub" button anywhere in
      // the page content. The breadcrumb read "Auto Download/Upload
      // / <page name>" as one line — the sidebar keeps its own bare
      // "Auto Download/Upload" nav link, so match the full line.
      await expect(
        page.getByText('Auto Download/Upload / E2E Test Page', { exact: true })
      ).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: 'Back to Hub' })
      ).toHaveCount(0);
      await assertNoOverflow(page);
    });

    test('status is a pill next to the title; error status reads its marker label', async ({
      page,
    }) => {
      await gotoDetail(page);
      const row = page.getByTestId('adu-detail-title-row');
      const mark = page.getByTestId('adu-detail-status-mark');
      await expect(row).toContainText('E2E Test Page');
      await expect(mark).toContainText('Active posting');
      await expect(mark).toHaveAttribute('data-status', 'operational');
      await expect(mark).toHaveClass(/rounded-full/);
      await assertNoOverflow(page);
    });

    test('error status pill reads the marker label, not a bare Error', async ({
      page,
    }) => {
      state = {
        status: 'invalid_token',
        displayStatus: 'Invalid token',
        destinationStatus: 'error',
        destinationFbStatus: 'invalid_token',
      };
      await gotoDetail(page);
      const mark = page.getByTestId('adu-detail-status-mark');
      await expect(mark).toContainText('Invalid token');
      await expect(mark).toHaveAttribute('data-status', 'critical');
      await expect(mark).toHaveClass(/rounded-full/);
      await assertNoOverflow(page);
    });

    test('account appears exactly once, as its own Connected via row; no Owner text', async ({
      page,
    }) => {
      await gotoDetail(page);
      await expect(page.getByText('Connected via')).toHaveCount(1);
      await expect(page.getByText('Owner:')).toHaveCount(0);
      const row = page.getByTestId('adu-detail-account-row');
      await expect(row).toContainText('Connected via');
      await expect(row).toContainText('E2E Connected Account');
      await assertNoOverflow(page);
    });

    test('Facebook Page and Source render as chips', async ({ page }) => {
      await gotoDetail(page);
      await expect(page.getByRole('link', { name: 'Facebook Page' })).toHaveClass(
        /rounded-full/
      );
      await expect(
        page.getByRole('link', { name: 'Source: @creator_one' })
      ).toHaveClass(/rounded-full/);
      await assertNoOverflow(page);
    });

    test('followers carry the people icon and the gain tucks beside the count', async ({
      page,
    }) => {
      await gotoDetail(page);
      // Fixture: followersCount 120, followersGained 132 — current
      // 132, net gain +12.
      const followers = page.getByTestId('adu-detail-followers');
      await expect(followers).toContainText('132 followers');
      await expect(followers).toContainText('+12 gained');
      // People icon + up arrow.
      await expect(followers.locator('svg')).toHaveCount(2);
      // The gain itself reads green.
      await expect(
        followers.locator('span.text-signal-operational')
      ).toContainText('+12 gained');
      await assertNoOverflow(page);
    });

    test('no gained item when the page has not grown', async ({ page }) => {
      state = { followersCount: 120, followersGained: 120 };
      await gotoDetail(page);
      const followers = page.getByTestId('adu-detail-followers');
      await expect(followers).toContainText('120 followers');
      await expect(followers).not.toContainText('gained');
      await expect(followers.locator('svg')).toHaveCount(1);
      await assertNoOverflow(page);
    });

    test('Automation label, switch and state word; toggling flips the state', async ({
      page,
    }) => {
      await gotoDetail(page);
      const label = page.getByTestId('adu-automation-label');
      await expect(label).toContainText('Automation');
      const state = page.getByTestId('adu-automation-state');
      await expect(state).toHaveText('Active');
      const toggle = page.getByRole('switch');
      await expect(toggle).toBeChecked();
      await toggle.click();
      await expect(state).toHaveText('Paused');
      await expect(toggle).not.toBeChecked();
      await expect(page.getByText('Automation saved.')).toBeVisible();
      await assertNoOverflow(page);
    });

    test('Remove page opens the corrected dialog; Cancel closes it; confirm DELETEs and returns to the hub', async ({
      page,
    }) => {
      await gotoDetail(page);
      await expect(page.getByRole('button', { name: 'Delete' })).toHaveCount(0);
      const remove = page.getByRole('button', { name: 'Remove page' });
      await expect(remove).toBeVisible();
      await remove.click();
      await expect(
        page.getByRole('heading', { name: 'Remove page' })
      ).toBeVisible();
      await expect(
        page.getByText(
          'This page and its reels will be removed from FBUploadPro. This cannot be undone.'
        )
      ).toBeVisible();
      await page.getByRole('button', { name: 'Cancel' }).click();
      await expect(
        page.getByText(
          'This page and its reels will be removed from FBUploadPro. This cannot be undone.'
        )
      ).toHaveCount(0);
      // Confirm: the DELETE fires and the page returns to the hub.
      await remove.click();
      await page.getByRole('button', { name: 'Remove page', exact: true }).last().click();
      await page.waitForURL(/auto-download-upload$/);
      expect(deleted).toBe(true);
      await expect(page).toHaveURL(
        new RegExp(`/tenant/${TENANT.subdomain}/auto-download-upload$`)
      );
      await assertNoOverflow(page);
    });
  });
}
