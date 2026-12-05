/**
 * Spec 282 — Facebook sub-leaf reorder, real-browser check.
 *
 * The Facebook group lists its seven sub-leaves in the owner order
 * (Analytics first), each leaf navigates to its current route on a
 * single click, the group is default-open, and the Instagram and
 * Threads groups are unchanged. Desktop + 390px touch widths.
 *
 * Sign-in + API traffic reuse the shell-navigation fixtures
 * (fixture session cookie, browser-boundary API fixtures).
 */

import { test, expect, type Locator, type Page } from '@playwright/test';
import { createFixtureState, installApiFixtures } from './fixtures/api';
import { mintSessionToken, SESSION_COOKIE, TENANT } from './fixtures/tenant';

const USER_SESSION_COOKIE = {
  ...SESSION_COOKIE,
  value: mintSessionToken('user', ['beta']),
};

const FACEBOOK_LEAVES = [
  'Analytics',
  'Accounts',
  'Publish Now',
  'In-App Schedule',
  'Auto Download/Upload',
  'Auto Repost',
  'Bulk Delete Posts',
] as const;

const FACEBOOK_ROUTES: Record<(typeof FACEBOOK_LEAVES)[number], string> = {
  Analytics: 'analytics',
  Accounts: 'accounts',
  'Publish Now': 'publish-now',
  'In-App Schedule': 'inapp-schedule',
  'Auto Download/Upload': 'auto-download-upload',
  'Auto Repost': 'tiktok-mirrors',
  'Bulk Delete Posts': 'bulk-delete-posts',
};

const FACEBOOK_TOOLTIP =
  'Facebook — Analytics, Accounts, Publish Now, In-App Schedule, Auto Download/Upload, Auto Repost & Bulk Delete Posts';

async function signInToTenantHome(page: Page): Promise<void> {
  await page.context().addCookies([USER_SESSION_COOKIE]);
  const state = createFixtureState();
  await installApiFixtures(page, state);
  await page.goto(`/tenant/${TENANT.subdomain}`);
  await expect(page.getByRole('heading', { name: /Welcome,/ })).toBeVisible();
}

/** The <li> holding one collapsible group, scoped by its parent button. */
function groupItem(page: Page, label: string): Locator {
  const button = page
    .locator('[data-slot="sidebar"]')
    .getByRole('button', { name: new RegExp(`^${label}`) });
  return button.locator('xpath=ancestor::li[1]');
}

async function groupLeafLabels(page: Page, label: string): Promise<string[]> {
  const links = groupItem(page, label).locator('a');
  return links.evaluateAll((elements) =>
    elements.map((el) => (el.textContent ?? '').trim())
  );
}

test.describe('Facebook sub-leaf order (spec 282)', () => {
  test('Facebook leaves read in the owner order, each navigates on one click', async ({
    page,
  }) => {
    await signInToTenantHome(page);

    // Group is default-open: the sub-leaves are visible on arrival.
    const facebook = groupItem(page, 'Facebook');
    await expect(
      facebook.getByRole('button', { name: /^Facebook/ })
    ).toHaveAttribute('aria-expanded', 'true');
    await expect(await groupLeafLabels(page, 'Facebook')).toEqual([
      ...FACEBOOK_LEAVES,
    ]);

    // Group tooltip lists the same order. Tooltips only render on
    // the collapsed icon rail (sidebar.tsx hides them otherwise),
    // so collapse first, hover, then expand again.
    const sidebarRoot = page.locator('[data-slot="sidebar"]');
    await page.getByRole('button', { name: 'Toggle Sidebar' }).first().click();
    await expect(sidebarRoot).toHaveAttribute('data-state', 'collapsed');
    await facebook.getByRole('button', { name: /^Facebook/ }).hover();
    await expect(page.getByText(FACEBOOK_TOOLTIP)).toBeVisible();
    await page.getByRole('button', { name: 'Toggle Sidebar' }).first().click();
    await expect(sidebarRoot).toHaveAttribute('data-state', 'expanded');

    // One click per leaf lands on its current route.
    for (const label of FACEBOOK_LEAVES) {
      await facebook.getByRole('link', { name: label }).click();
      await expect(page).toHaveURL(
        new RegExp(`/tenant/${TENANT.subdomain}/${FACEBOOK_ROUTES[label]}$`)
      );
      // The sidebar persists across the tenant pages, so the next
      // leaf is clickable from the page just landed on.
      await expect(await groupLeafLabels(page, 'Facebook')).toEqual([
        ...FACEBOOK_LEAVES,
      ]);
    }

    // Instagram and Threads groups are unchanged — expand each
    // (they are not default-open) and read its leaves.
    for (const [label, leaves] of [
      ['Instagram', ['Accounts', 'Publish Now']],
      ['Threads', ['Accounts']],
    ] as const) {
      await groupItem(page, label)
        .getByRole('button', { name: new RegExp(`^${label}`) })
        .click();
      await expect(await groupLeafLabels(page, label)).toEqual(leaves);
    }
  });
});

test.describe('Facebook sub-leaf order at phone width (spec 282)', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('drawer shows the Facebook leaves in the owner order and they tap through', async ({
    page,
  }) => {
    await signInToTenantHome(page);

    expect(
      await page.evaluate(() => document.documentElement.scrollWidth)
    ).toBeLessThanOrEqual(390);

    await page.getByRole('button', { name: 'Toggle Sidebar' }).first().tap();
    await expect(await groupLeafLabels(page, 'Facebook')).toEqual([
      ...FACEBOOK_LEAVES,
    ]);

    await groupItem(page, 'Facebook').getByRole('link', { name: 'Analytics' }).tap();
    await expect(page).toHaveURL(
      new RegExp(`/tenant/${TENANT.subdomain}/analytics$`)
    );
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth)
    ).toBeLessThanOrEqual(390);
  });
});
