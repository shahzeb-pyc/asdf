/**
 * Regression test (spec 277).
 *
 * The reported bug: "in Facebook In-App Schedule, the Add Page dialog,
 * the step where you select Facebook accounts, stretches across the
 * whole screen." The width was never the problem (the 540px lock works
 * — see the width assertions below); the height was: the account list
 * had no cap, so with many connected accounts the dialog grew to
 * max-h-dvh, the full viewport height. The fix caps the list at
 * max-h-85 with internal scroll, the same cap the pages step already
 * uses.
 *
 * Replaces the temporary spec 274 width probe
 * (pages-add-page-dialog-width-probe.spec.ts), which only measured
 * and asserted the modal exists. This spec asserts the fixed
 * behaviour: compact dialog, scrolling list, Cancel footer visible.
 *
 * Hermetic: same fixture pattern as
 * pages-add-page-discover-retry.spec.ts — the shared fixture boundary
 * serves the layout and the connected accounts; no live network.
 */

import { test, expect, type Page } from '@playwright/test';

import {
  CONNECTED_ACCOUNT,
  createFixtureState,
  installApiFixtures,
} from './fixtures/api';
import { SESSION_COOKIE, TENANT } from './fixtures/tenant';

const SUB = TENANT.subdomain;

// Twenty accounts — the reported screenshot showed 18+; enough rows
// that the uncapped list would have pushed the dialog to full height.
const MANY_ACCOUNTS = Array.from({ length: 20 }, (_, i) => ({
  ...CONNECTED_ACCOUNT,
  id: `33333333-3333-4333-8333-3333333333${String(i).padStart(2, '0')}`,
  fbAccountId: `100000000000${String(100 + i)}`,
  displayName: `E2E Connected Account ${i + 1}`,
}));

interface HeightResult {
  viewport: { width: number; height: number };
  modal: {
    found: boolean;
    width: number;
    height: number;
    top: number;
    bottom: number;
    className: string;
    computedMaxWidth: string;
  };
  accountList: {
    found: boolean;
    clientHeight: number;
    scrollHeight: number;
    rowCount: number;
  };
  cancel: { found: boolean; top: number; bottom: number };
  css: { maxW135Rule: string | null };
}

async function measure(page: Page): Promise<HeightResult> {
  return page.evaluate(() => {
    const out: HeightResult = {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      modal: {
        found: false,
        width: 0,
        height: 0,
        top: 0,
        bottom: 0,
        className: '',
        computedMaxWidth: '',
      },
      accountList: {
        found: false,
        clientHeight: 0,
        scrollHeight: 0,
        rowCount: 0,
      },
      cancel: { found: false, top: 0, bottom: 0 },
      css: { maxW135Rule: null },
    };

    const modal = document.querySelector(
      '[data-testid="add-page-modal"]',
    ) as HTMLElement | null;
    if (modal) {
      const rect = modal.getBoundingClientRect();
      const cs = getComputedStyle(modal);
      out.modal = {
        found: true,
        width: rect.width,
        height: rect.height,
        top: rect.top,
        bottom: rect.bottom,
        className: modal.getAttribute('class') ?? '',
        computedMaxWidth: cs.maxWidth,
      };
    }

    const list = document.querySelector(
      '[data-testid="select-account-list"]',
    ) as HTMLElement | null;
    if (list) {
      out.accountList = {
        found: true,
        clientHeight: list.clientHeight,
        scrollHeight: list.scrollHeight,
        rowCount: document.querySelectorAll(
          // Rows are buttons; the list container itself
          // (select-account-list) shares the prefix, so scope to buttons.
          'button[data-testid^="select-account-"]',
        ).length,
      };
    }

    const cancel = document.querySelector(
      '[data-testid="cancel-add-pages-btn"]',
    ) as HTMLElement | null;
    if (cancel) {
      const rect = cancel.getBoundingClientRect();
      out.cancel = { found: true, top: rect.top, bottom: rect.bottom };
    }

    for (const sheet of Array.from(document.styleSheets)) {
      let rules: CSSRuleList | null = null;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      const scan = (list: CSSRuleList) => {
        for (const rule of Array.from(list)) {
          if (rule.cssText.includes('max-w-135')) {
            out.css.maxW135Rule = rule.cssText;
          }
          if ('cssRules' in rule) scan((rule as CSSGroupingRule).cssRules);
        }
      };
      scan(rules);
    }
    return out;
  });
}

for (const viewport of [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844 },
]) {
  test.describe(`Add Page dialog height — ${viewport.name} (${viewport.width}px)`, () => {
    test.beforeEach(async ({ page, context }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await context.addCookies([SESSION_COOKIE]);
    });

    test('a long account list stays inside a compact dialog', async ({ page }) => {
      const state = createFixtureState({ accounts: MANY_ACCOUNTS });
      await installApiFixtures(page, state);

      await page.goto(`/tenant/${SUB}/inapp-schedule`);
      await page.getByTestId('header-add-page-btn').click();
      const modal = page.getByTestId('add-page-modal');
      await expect(modal).toBeVisible({ timeout: 15_000 });
      // The account step shows first — do NOT click an account.
      await expect(
        page.getByTestId(`select-account-${MANY_ACCOUNTS[0].id}`),
      ).toBeVisible({ timeout: 15_000 });

      const result = await measure(page);
      // eslint-disable-next-line no-console
      console.log(`HEIGHT ${viewport.name}: ${JSON.stringify(result, null, 2)}`);

      expect(result.modal.found).toBe(true);
      expect(result.accountList.found).toBe(true);
      // All 20 accounts are still rendered — reachable by scrolling,
      // not removed to fit.
      expect(result.accountList.rowCount).toBe(20);

      // Width lock unchanged (the 540px lock was never the bug).
      if (viewport.name === 'desktop') {
        expect(result.modal.width).toBeGreaterThanOrEqual(530);
        expect(result.modal.width).toBeLessThanOrEqual(550);
        expect(result.modal.computedMaxWidth).toBe('540px');
      } else {
        expect(result.modal.width).toBeGreaterThanOrEqual(350);
        expect(result.modal.width).toBeLessThanOrEqual(366);
      }
      expect(result.css.maxW135Rule).not.toBeNull();

      // Height: the dialog is a compact floating panel — overlay
      // visible above and below it, never full viewport height.
      expect(result.modal.top).toBeGreaterThanOrEqual(8);
      expect(result.modal.bottom).toBeLessThanOrEqual(
        result.viewport.height - 8,
      );
      expect(result.modal.height).toBeLessThanOrEqual(
        result.viewport.height - 32,
      );

      // The list scrolls internally instead of stretching the dialog.
      expect(result.accountList.scrollHeight).toBeGreaterThan(
        result.accountList.clientHeight + 10,
      );

      // The Cancel footer is visible without scrolling the page.
      expect(result.cancel.found).toBe(true);
      expect(result.cancel.top).toBeGreaterThanOrEqual(0);
      expect(result.cancel.bottom).toBeLessThanOrEqual(
        result.viewport.height,
      );
    });
  });
}
