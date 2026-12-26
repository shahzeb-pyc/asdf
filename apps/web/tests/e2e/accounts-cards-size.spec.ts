/**
 * Facebook Accounts cards, Pages style (spec 300): the card header
 * changes (56px avatar, title-scale name, "Connected {date}" line),
 * the "pages linked" affordance is gone, and the divider + footer row
 * (health mark left, actions right) follows the content directly —
 * no minimum height, no pinned footer, no empty middle.
 *
 * Hermetic, per the spec 137-A3 pattern: the shared fixture boundary
 * serves the layout, and the accounts list route serves the fixture
 * accounts each test installs. No live network, no real backend. The
 * production build itself (routing, middleware session verification,
 * tenant layout, components) runs for real.
 *
 * The claims are measured, not asserted from markup: every connected
 * card's document-relative bounding box and the grid's computed
 * column count are recorded at a desktop width (1280, 3 columns)
 * and a phone width (390, 1 column). The three identical-structure
 * cards must share one box height; the avatar must measure 56px;
 * the name must render at the text-lg size; and no "pages linked"
 * text or affordance may appear anywhere on the page.
 *
 * The expired card is checked in its own test with only that account
 * loaded: it is taller by design (alert strip + two footer buttons),
 * and the grid stretches its row-mates to its height, so mixing it
 * into the equal-height comparison measures the grid, not the card.
 */
import { test, expect, type Page } from '@playwright/test';

import {
  createFixtureState,
  installApiFixtures,
} from './fixtures/api';
import { SESSION_COOKIE, TENANT } from './fixtures/tenant';

const SUB = TENANT.subdomain;

function fixtureAccount(overrides: Record<string, unknown>) {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    fbAccountId: '100000000000099',
    displayName: 'E2E Connected Account',
    profilePictureUrl: null,
    accountLink: 'https://facebook.com/e2e.connected',
    status: 'active',
    tokenExpiresAt: new Date(Date.now() + 60 * 86400000).toISOString(),
    totalConnectedPagesCount: 3,
    totalConnectedPages: [
      { id: 'b1111111-1111-4111-8111-111111111111', pageName: 'Alpha Page', profilePictureUrl: null },
      { id: 'b2222222-2222-4222-8222-222222222222', pageName: 'Beta Page', profilePictureUrl: null },
      { id: 'b3333333-3333-4333-8333-333333333333', pageName: 'Gamma Page', profilePictureUrl: null },
    ],
    createdAt: '2026-11-25T00:00:00.000Z',
    updatedAt: '2026-11-25T00:00:00.000Z',
    ...overrides,
  };
}

// Three identical-structure connected accounts: same status, dates,
// and counts, so any box difference is the card layout itself.
const THREE_CONNECTED = [
  fixtureAccount({ id: 'a1111111-1111-4111-8111-111111111111', displayName: 'Alpha Account' }),
  fixtureAccount({ id: 'a2222222-2222-4222-8222-222222222222', displayName: 'Beta Account' }),
  fixtureAccount({ id: 'a3333333-3333-4333-8333-333333333333', displayName: 'Gamma Account' }),
];

// One expired account, for the alert strip + Reconnect state.
const EXPIRED_ACCOUNT = fixtureAccount({
  id: 'a4444444-4444-4444-8444-444444444444',
  displayName: 'Expired Account',
  status: 'expired',
  tokenExpiresAt: '2026-01-01T00:00:00.000Z',
  totalConnectedPagesCount: 1,
  totalConnectedPages: [{ id: 'b4444444-4444-4444-8444-444444444444', pageName: 'Old Page', profilePictureUrl: null }],
  createdAt: '2026-09-15T00:00:00.000Z',
});

const CONNECTED_IDS = [
  'a1111111-1111-4111-8111-111111111111',
  'a2222222-2222-4222-8222-222222222222',
  'a3333333-3333-4333-8333-333333333333',
];
const EXPIRED_ID = 'a4444444-4444-4444-8444-444444444444';

async function installAccountsFixtures(page: Page, accounts: Array<Record<string, unknown>>) {
  const state = createFixtureState({ accounts });
  await installApiFixtures(page, state);
}

for (const viewport of [
  { name: 'desktop', width: 1280, height: 900, columns: 3 },
  { name: 'phone', width: 390, height: 844, columns: 1 },
]) {
  test.describe(`Accounts cards, Pages style — ${viewport.name} (${viewport.width}px)`, () => {
    test.beforeEach(async ({ page, context }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await context.addCookies([SESSION_COOKIE]);
    });

    test('connected cards keep the grid, share one box size, and carry no pages-linked line', async ({
      page,
    }) => {
      await installAccountsFixtures(page, THREE_CONNECTED);
      await page.goto(`/tenant/${SUB}/accounts`);
      for (const id of CONNECTED_IDS) {
        await expect(page.getByTestId(`account-card-${id}`)).toBeVisible();
      }
      // Settle webfonts before measuring — a font swap mid-test
      // would move text by a fraction of a pixel.
      await page.evaluate(() => document.fonts.ready);

      const gridColumns = await page
        .getByTestId(`account-card-${CONNECTED_IDS[0]}`)
        .evaluate((el) =>
          getComputedStyle(el.parentElement!).gridTemplateColumns.split(' ').length
        );
      expect(gridColumns).toBe(viewport.columns);

      // Document-relative boxes (getBoundingClientRect + scroll
      // offset): the claim is about the document, not the viewport.
      const box = async (id: string) =>
        page.getByTestId(`account-card-${id}`).evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return { x: rect.x, y: rect.y + window.scrollY, width: rect.width, height: rect.height };
        });
      const boxes = {
        [CONNECTED_IDS[0]!]: await box(CONNECTED_IDS[0]!),
        [CONNECTED_IDS[1]!]: await box(CONNECTED_IDS[1]!),
        [CONNECTED_IDS[2]!]: await box(CONNECTED_IDS[2]!),
      };
      // Recorded for the before/after comparison against main.
      console.log(`accounts-cards ${viewport.name}: ${JSON.stringify(boxes)}`);
      // Same grid cell: identical widths and identical heights for
      // identical-structure cards. Both are compared within 1px:
      // getBoundingClientRect returns fractional values and the
      // layout rounds them per card, so two truly identical cards
      // can differ by ~0.02px — exact float equality is noise,
      // not a size difference. A real size change moves by a pixel
      // or more, which this still catches.
      for (const id of [CONNECTED_IDS[1]!, CONNECTED_IDS[2]!]) {
        expect(Math.abs(boxes[id]!.width - boxes[CONNECTED_IDS[0]!]!.width)).toBeLessThan(1);
        expect(Math.abs(boxes[id]!.height - boxes[CONNECTED_IDS[0]!]!.height)).toBeLessThan(1);
      }

      // The avatar is the 56px one with the title-scale name.
      const card1 = page.getByTestId(`account-card-${CONNECTED_IDS[0]}`);
      const avatar = card1.getByTestId('account-avatar-initials');
      const avatarBox = await avatar.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return { width: rect.width, height: rect.height };
      });
      expect(avatarBox.width).toBe(56);
      expect(avatarBox.height).toBe(56);
      const nameStyle = await card1
        .getByTestId('account-name')
        .evaluate((el) => {
          const style = getComputedStyle(el);
          return { fontSize: style.fontSize, fontWeight: style.fontWeight };
        });
      expect(nameStyle.fontSize).toBe('17.5px'); // text-lg token: 17.5px
      expect(nameStyle.fontWeight).toBe('700');

      // No "pages linked" anywhere on the page — not the count, not
      // the toggle, not the linked-pages list, not even the page names
      // the old expanded list used to render.
      const bodyText = await page.evaluate(() => document.body.innerText);
      expect(bodyText).not.toMatch(/pages? linked/i);
      expect(bodyText).not.toContain('Alpha Page');
      expect(bodyText).not.toContain('Beta Page');
      expect(bodyText).not.toContain('Gamma Page');
      await expect(page.getByTestId('account-pages-toggle')).toHaveCount(0);
      await expect(page.getByTestId('account-pages-count')).toHaveCount(0);
      await expect(page.getByTestId('account-linked-pages-list')).toHaveCount(0);

      // The footer carries the health mark and Disconnect on every
      // card, and no Reconnect button on a connected card.
      await expect(card1.getByTestId('account-health-label')).toHaveText(/Connected/);
      await expect(card1.getByTestId('account-disconnect-button')).toBeVisible();
      await expect(card1.getByTestId('account-reconnect-button')).toHaveCount(0);

      if (viewport.name === 'phone') {
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth
        );
        expect(overflow).toBe(0);
      }
    });

    test('expired card keeps the alert strip and Reconnect, with no pages-linked line', async ({
      page,
    }) => {
      await installAccountsFixtures(page, [EXPIRED_ACCOUNT]);
      await page.goto(`/tenant/${SUB}/accounts`);
      const expiredCard = page.getByTestId(`account-card-${EXPIRED_ID}`);
      await expect(expiredCard).toBeVisible();
      await page.evaluate(() => document.fonts.ready);

      await expect(expiredCard.getByTestId('account-expired-alert')).toBeVisible();
      await expect(expiredCard.getByTestId('account-health-label')).toHaveText(
        /Session expired/
      );
      await expect(expiredCard.getByTestId('account-reconnect-button')).toBeVisible();
      await expect(expiredCard.getByTestId('account-disconnect-button')).toBeVisible();

      const bodyText = await page.evaluate(() => document.body.innerText);
      expect(bodyText).not.toMatch(/pages? linked/i);
      expect(bodyText).not.toContain('Old Page');
      await expect(page.getByTestId('account-pages-toggle')).toHaveCount(0);
      await expect(page.getByTestId('account-pages-count')).toHaveCount(0);
      await expect(page.getByTestId('account-linked-pages-list')).toHaveCount(0);

      if (viewport.name === 'phone') {
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth
        );
        expect(overflow).toBe(0);
      }
    });
  });
}
