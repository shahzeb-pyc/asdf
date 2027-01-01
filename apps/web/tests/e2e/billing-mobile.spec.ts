/**
 * Billing at phone widths (360–390px): no horizontal overflow, controls
 * inside the viewport, and the new billing work behaving on a real
 * phone-width page — pending banner with the builder hidden, reduced
 * platform list, inclusions, summary stacking, and admin approvals.
 *
 * The mobile-* Playwright projects only match mobile-layout.spec.ts,
 * so this spec runs on the desktop project with the viewport set
 * explicitly per test: CSS media queries respond to viewport size,
 * so the phone layout is genuinely exercised.
 *
 * Data comes from page.route fixtures registered AFTER
 * installApiFixtures (Playwright matches routes in reverse
 * registration order, so the billing fixtures win over the catch-all).
 * User views use a minted 'user' cookie — the default fixture cookie
 * is an admin cookie, which renders AdminApprovalsView instead.
 */

import { test, expect, type Page } from '@playwright/test';
import { createFixtureState, installApiFixtures } from './fixtures/api';
import {
  expectNoDocumentOverflow,
  expectWithinViewport,
} from './fixtures/mobile';
import { SESSION_COOKIE, TENANT, mintSessionToken } from './fixtures/tenant';

const ZERO_COUNTS = {
  facebook: 0,
  instagram: 0,
  threads: 0,
  x: 0,
  tiktok: 0,
  youtube: 0,
};

function freeEntitlement() {
  return {
    plan: 'free',
    active: false,
    counts: { ...ZERO_COUNTS },
    usage: { ...ZERO_COUNTS },
    periodEndsAt: null,
    periodStartsAt: null,
    canPost: false,
    readOnly: true,
    reason: 'Your plan is Free, which covers the Prompt Library only.',
    // Required by EntitlementResponseSchema since PR #75: never paid.
    hasPriorPeriod: false,
  };
}

function paidEntitlement() {
  return {
    plan: 'paid',
    active: true,
    counts: { facebook: 2, instagram: 1, threads: 1, x: 1, tiktok: 1, youtube: 1 },
    usage: { ...ZERO_COUNTS },
    periodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    periodStartsAt: '2026-10-31T00:00:00.000Z',
    canPost: true,
    readOnly: false,
    reason: null,
    // Required by EntitlementResponseSchema since PR #75: holds a period.
    hasPriorPeriod: true,
  };
}

function paymentItem(overrides: Record<string, unknown> = {}) {
  return {
    id: '11111111-1111-4111-a111-111111111111',
    method: 'bank',
    bankMethod: 'easypaisa',
    status: 'pending',
    counts: { ...ZERO_COUNTS, facebook: 1 },
    amountPkr: 70,
    isUpgrade: false,
    screenshotStorageKey: 'billing-screenshots/user-1/shot.png',
    createdAt: '2026-10-31T12:00:00.000Z',
    approvedAt: null,
    ...overrides,
  };
}

/** A period end N calendar days from today, for window tests. */
function endsIn(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString();
}

async function useUserSession(context: import('@playwright/test').BrowserContext) {
  const userCookie = { ...SESSION_COOKIE, value: mintSessionToken('user') };
  await context.addCookies([
    userCookie,
    { ...userCookie, domain: `${TENANT.subdomain}.localhost` },
  ]);
}

async function installBillingFixture(
  page: Page,
  status: { entitlement: unknown; payments: unknown[] }
) {
  await page.route(`**/api/tenant/${TENANT.subdomain}/billing`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(status) })
  );
  // Entitlement rebuild: the tenant layout's shared entitlement query
  // fetches /billing/entitlement separately from the /billing load,
  // so it needs its own fixture with the same entitlement — otherwise
  // it falls through to the real (keyless, in CI) server, returns
  // 503, and the view renders its unproven-plan error instead of the
  // fixture content.
  await page.route(`**/api/tenant/${TENANT.subdomain}/billing/entitlement`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(status.entitlement),
    })
  );
}

/**
 * Separate billing sections (2026-11-02): the old /billing?view=
 * route is deleted. Each section is its own route now.
 */
const SECTION_ROUTES: Record<string, string> = {
  'my-plan': 'my-plan',
  purchase: 'purchase',
  payments: 'payments',
};

async function gotoBilling(page: Page, view: string) {
  await page.goto(`/tenant/${TENANT.subdomain}/${SECTION_ROUTES[view] ?? view}`);
}

/** Paginated status fixture for views that fetch /billing?page=N. */
async function installBillingPageFixture(
  page: Page,
  status: { entitlement: unknown; payments: unknown[] }
) {
  await page.route(`**/api/tenant/${TENANT.subdomain}/billing?page=*`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(status) })
  );
}

/**
 * Screenshot upload fixtures (submit rewrite 2026-11-01): picking a
 * file mints a presigned URL, then PUTs the bytes straight to R2.
 * The mint returns a fake R2 URL the test can route; `delayMs`
 * holds the PUT open so the uploading state is observable.
 * Register AFTER the payments fixture: Playwright matches routes
 * in reverse registration order, and the payments pattern would
 * otherwise swallow the mint URL.
 */
async function installScreenshotUploadFixtures(page: Page, delayMs = 0): Promise<void> {
  await page.route(
    `**/api/tenant/${TENANT.subdomain}/billing/payments/screenshot-upload`,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          storageKey: 'billing-screenshots/user-1/shot.png',
          uploadUrl: 'https://r2.example.com/billing-screenshots/user-1/shot.png?sig=test',
          expiresInSeconds: 900,
        }),
      })
  );
  await page.route('**/r2.example.com/**', async (route) => {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    await route.fulfill({ status: 200, body: '' });
  });
}

test.describe('billing at phone widths', () => {
  for (const width of [360, 390]) {
    test(`Purchase fits ${width}px: pending banner only, builder hidden`, async ({
      page,
      context,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await useUserSession(context);
      const state = createFixtureState();
      await installApiFixtures(page, state);
      await installBillingFixture(page, {
        entitlement: freeEntitlement(),
        payments: [paymentItem()],
      });
      await gotoBilling(page, 'purchase');

      await expect(page.getByText('Payment in progress')).toBeVisible();
      // Exact match: the pending message itself contains the same
      // words as a substring ("payment waiting for approval").
      await expect(page.getByText('Waiting for approval', { exact: true })).toBeVisible();
      await expect(
        page.getByText(
          'You already have a payment waiting for approval. Wait for it to be decided before submitting another.'
        )
      ).toBeVisible();
      await expect(
        page.getByText('You can build a new plan once this payment is decided.')
      ).toBeVisible();
      await expect(page.getByRole('button', { name: 'Check again' })).toBeVisible();
      // The builder is hidden, not disabled: no inclusions, no
      // chooser inputs, no summary, no checkout button next to the
      // pending order.
      await expect(page.getByText('Included with your plan')).toHaveCount(0);
      await expect(page.getByText('Choose your pages and accounts')).toHaveCount(0);
      await expect(page.getByText('Order summary')).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: 'Continue to checkout' })
      ).toHaveCount(0);
      await expect(page.getByLabel('Facebook pages')).toHaveCount(0);
      await expect(page.getByLabel('Instagram accounts')).toHaveCount(0);
      await expect(page.getByLabel('Threads accounts')).toHaveCount(0);

      await expectNoDocumentOverflow(page);
    });
  }

  test('My Plan fits 360px: submitted-for-approval card under the Free card', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 360, height: 844 });
    await useUserSession(context);
    const state = createFixtureState();
    await installApiFixtures(page, state);
    await installBillingFixture(page, {
      entitlement: freeEntitlement(),
      payments: [paymentItem()],
    });
    await gotoBilling(page, 'my-plan');

    // The split My Plan keeps the Free card and adds a submitted
    // card below it (it no longer replaces the Free card).
    // Spec 260: the KPI band also names the plan 'Free', so the
    // bare text matches twice in the content area — target the
    // plan card's title instead.
    await expect(
      page.locator('#tenant-content [data-slot="card-title"]', { hasText: /^Free$/ })
    ).toBeVisible();
    await expect(page.getByText('Submitted for approval')).toBeVisible();
    await expect(
      page.getByText(
        'Your monthly plan starts when we approve your payment, not when you paid. If approval takes a few days, those days are not added to your plan.'
      )
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'View payments' })).toBeVisible();
    await expect(
      page.getByText('You can build a new plan once this payment is decided.')
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Buy or upgrade' })).toHaveCount(0);

    await expectNoDocumentOverflow(page);
  });

  test('Purchase chooser uses a typed input with steppers at 360px', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 360, height: 844 });
    await useUserSession(context);
    const state = createFixtureState();
    await installApiFixtures(page, state);
    await installBillingFixture(page, {
      entitlement: freeEntitlement(),
      payments: [],
    });
    await gotoBilling(page, 'purchase');

    const facebookPages = page.getByRole('textbox', { name: 'Facebook pages' });
    const increaseFacebook = page.getByRole('button', {
      name: 'Increase Facebook pages',
    });
    const decreaseFacebook = page.getByRole('button', {
      name: 'Decrease Facebook pages',
    });

    // The count stays a typed input: fill 100 and the total follows.
    await facebookPages.fill('100');
    await expect(page.getByText('7000 PKR').first()).toBeVisible();
    // The steppers step by 1 from the last valid count.
    await increaseFacebook.click();
    await expect(facebookPages).toHaveValue('101');
    await expect(page.getByText('7070 PKR').first()).toBeVisible();
    await decreaseFacebook.click();
    await expect(facebookPages).toHaveValue('100');
    // Minus steps down to 0 and is disabled there — it never goes below 0.
    await facebookPages.fill('1');
    await expect(decreaseFacebook).toBeEnabled();
    await decreaseFacebook.click();
    await expect(facebookPages).toHaveValue('0');
    await expect(decreaseFacebook).toBeDisabled();
    // No native number spinner (the inputs are text inputs).
    await expect(page.locator('input[type="number"]')).toHaveCount(0);

    await expectNoDocumentOverflow(page);
  });

  test('Purchase checkout reaches confirmation at 360px', async ({ page, context }) => {
    await page.setViewportSize({ width: 360, height: 844 });
    await useUserSession(context);
    const state = createFixtureState();
    await installApiFixtures(page, state);
    await installBillingFixture(page, {
      entitlement: freeEntitlement(),
      payments: [],
    });
    await page.route(`**/api/tenant/${TENANT.subdomain}/billing/payments`, (route) =>
      route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify(paymentItem()),
      })
    );
    // The confirmation sub-route fetches /billing?page=1 for the
    // just-created payment.
    await installBillingPageFixture(page, {
      entitlement: freeEntitlement(),
      payments: [paymentItem()],
    });
    await installScreenshotUploadFixtures(page);
    await gotoBilling(page, 'purchase');

    await page.getByRole('textbox', { name: 'Facebook pages' }).fill('1');
    await page.getByRole('button', { name: 'Continue to checkout' }).click();
    // Step 1 is the "Pay via" chooser: one radio row per method.
    await expect(page.getByRole('radio', { name: 'Binance' })).toBeVisible();
    await page.getByRole('radio', { name: 'Binance' }).click();
    // Step 2 shows the Binance ID with its copy button.
    await expect(page.getByText('983001576')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Copy Binance ID' })).toBeVisible();
    await page.setInputFiles('#billing-screenshot', {
      name: 'proof.png',
      mimeType: 'image/png',
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    // Submit unlocks only once the upload lands.
    await expect(page.getByText('Uploaded')).toBeVisible();
    await page.getByRole('button', { name: 'Submit payment for approval' }).click();
    // Submit pushes the server-backed confirmation sub-route.
    await expect(page.getByText('We have received your payment.')).toBeVisible();
    await expectNoDocumentOverflow(page);
  });

  test('Purchase checkout shows the upload state and blocks submit until it lands at 360px', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 360, height: 844 });
    await useUserSession(context);
    const state = createFixtureState();
    await installApiFixtures(page, state);
    await installBillingFixture(page, {
      entitlement: freeEntitlement(),
      payments: [],
    });
    await page.route(`**/api/tenant/${TENANT.subdomain}/billing/payments`, (route) =>
      route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify(paymentItem()),
      })
    );
    await installBillingPageFixture(page, {
      entitlement: freeEntitlement(),
      payments: [paymentItem()],
    });
    await installScreenshotUploadFixtures(page, 900);
    await gotoBilling(page, 'purchase');

    await page.getByRole('textbox', { name: 'Facebook pages' }).fill('1');
    await page.getByRole('button', { name: 'Continue to checkout' }).click();
    await page.setInputFiles('#billing-screenshot', {
      name: 'proof.png',
      mimeType: 'image/png',
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    // While the PUT is held open: the screenshot area shows its own
    // loading state, and submit is disabled — it cannot fire early.
    await expect(page.getByText('Uploading screenshot…')).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Submit payment for approval' })
    ).toBeDisabled();
    await expect(
      page.getByText('Uploading your screenshot — submit unlocks when it finishes.')
    ).toBeVisible();
    // Once the upload lands, submit unlocks and the flow completes.
    await expect(page.getByText('Uploaded')).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Submit payment for approval' })
    ).toBeEnabled();
    await page.getByRole('button', { name: 'Submit payment for approval' }).click();
    await expect(page.getByText('We have received your payment.')).toBeVisible();
    await expectNoDocumentOverflow(page);
  });

  test('My Plan and Payments history fit 360px', async ({ page, context }) => {
    await page.setViewportSize({ width: 360, height: 844 });
    await useUserSession(context);
    const state = createFixtureState();
    await installApiFixtures(page, state);
    await installBillingFixture(page, {
      entitlement: paidEntitlement(),
      payments: [
        paymentItem({ status: 'approved', approvedAt: '2026-10-31T13:00:00.000Z' }),
        paymentItem({
          id: '22222222-2222-4222-a222-222222222222',
          method: 'bank',
          bankMethod: 'nayapay',
          status: 'approved',
        }),
      ],
    });

    // The Payments view fetches the paginated status endpoint.
    await installBillingPageFixture(page, {
      entitlement: paidEntitlement(),
      payments: [
        paymentItem({ status: 'approved', approvedAt: '2026-10-31T13:00:00.000Z' }),
        paymentItem({
          id: '22222222-2222-4222-a222-222222222222',
          method: 'bank',
          bankMethod: 'nayapay',
          status: 'approved',
        }),
      ],
    });

    await gotoBilling(page, 'my-plan');
    await expect(page.getByText('Monthly plan', { exact: true })).toBeVisible();
    // Spec 260: the old single counts line ('7 included, 0 in use')
    // is gone — the plan card now renders one row per platform
    // (2 Facebook pages, 1 of each other account in this fixture).
    await expect(
      page.locator('#tenant-content').getByText('Facebook', { exact: true })
    ).toBeVisible();
    await expect(
      page.locator('#tenant-content').getByText('/ 2 pages in use', { exact: true })
    ).toBeVisible();
    await expectNoDocumentOverflow(page);

    await gotoBilling(page, 'payments');
    // Both fixture rows cost 70 PKR: assert each distinct row line.
    await expect(page.getByText('70 PKR · Easypaisa')).toBeVisible();
    await expect(page.getByText('70 PKR · Nayapay')).toBeVisible();
    await expectNoDocumentOverflow(page);
  });

  test('My Plan shows Renew early in the last 7 days at 360px', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 360, height: 844 });
    await useUserSession(context);
    const state = createFixtureState();
    await installApiFixtures(page, state);
    await installBillingFixture(page, {
      entitlement: { ...paidEntitlement(), periodEndsAt: endsIn(7) },
      payments: [],
    });
    await gotoBilling(page, 'my-plan');

    await expect(page.getByText('Monthly plan', { exact: true })).toBeVisible();
    const renew = page.getByRole('button', { name: 'Renew early' });
    await expect(renew).toBeVisible();
    await expectWithinViewport(renew, page);
    await expect(
      page.getByText(
        /Your plan ends in 7 days\. Renew now and the new 30-day plan starts when this one ends/
      )
    ).toBeVisible();
    await expectNoDocumentOverflow(page);
    // The button opens Purchase on the live plan.
    await renew.click();
    await expect(page.getByText('Choose your pages and accounts')).toBeVisible();
    await expect(page.getByText(/Your plan ends in 7 days/)).toBeVisible();
  });

  test('My Plan shows Renew early at desktop width, no overflow', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await useUserSession(context);
    const state = createFixtureState();
    await installApiFixtures(page, state);
    await installBillingFixture(page, {
      entitlement: { ...paidEntitlement(), periodEndsAt: endsIn(7) },
      payments: [],
    });
    await gotoBilling(page, 'my-plan');

    await expect(page.getByText('Monthly plan', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Renew early' })).toBeVisible();
    await expectNoDocumentOverflow(page);
  });

  test('Purchase prefills the live plan in the window at 360px', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 360, height: 844 });
    await useUserSession(context);
    const state = createFixtureState();
    await installApiFixtures(page, state);
    await installBillingFixture(page, {
      entitlement: { ...paidEntitlement(), periodEndsAt: endsIn(7) },
      payments: [
        paymentItem({
          status: 'approved',
          counts: { ...ZERO_COUNTS, facebook: 2 },
          amountPkr: 140,
          approvedAt: '2026-10-31T13:00:00.000Z',
        }),
      ],
    });
    await gotoBilling(page, 'purchase');

    await expect(page.getByText('Choose your pages and accounts')).toBeVisible();
    await expect(page.getByText(/Your plan ends in 7 days/)).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Facebook pages' })).toHaveValue('2');
    // The same counts are a renewal, not a no-op — Continue works.
    await expect(page.getByRole('button', { name: 'Continue to checkout' })).toBeEnabled();
    await expectNoDocumentOverflow(page);
  });

  test('Admin approvals fit 360px and Approve shows its notice', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 360, height: 844 });
    // Admin session, minted explicitly: the tenant layout redirects
    // admins to the admin section, which renders the approvals view
    // there.
    await context.addCookies([
      { ...SESSION_COOKIE, value: mintSessionToken('admin') },
      { ...SESSION_COOKIE, value: mintSessionToken('admin'), domain: `${TENANT.subdomain}.localhost` },
    ]);
    const state = createFixtureState();
    await installApiFixtures(page, state);
    await page.route(`**/api/admin/payments*`, (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            payments: [
              {
                ...paymentItem({ bankMethod: 'binance' }),
                userId: TENANT.userId,
                userEmail: TENANT.email,
              },
            ],
          }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({}),
      });
    });
    // Admins are redirected out of the tenant frame to the admin
    // section, which renders the approvals view there.
    await gotoBilling(page, 'my-plan');

    await expect(page.getByText('Subscriptions approval')).toBeVisible();
    await expect(page.getByText('Binance')).toBeVisible();
    const approveBtn = page.getByRole('button', { name: 'Approve payment' });
    await expect(approveBtn).toBeVisible();
    await expectWithinViewport(approveBtn, page);
    await approveBtn.click();
    // Decisions confirm through a dialog first; the dialog's
    // confirm shares the card button's label, so scope it to the
    // dialog. The notice then shows twice (top + card).
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: 'Approve payment' })
      .click();
    await expect(
      page.getByText('Approved. The plan starts now and runs for 30 days.').first()
    ).toBeVisible();
    await expectNoDocumentOverflow(page);
  });
});
