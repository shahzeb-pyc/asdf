/**
 * Publish Now count honesty + batched publish (spec 346): 80
 * accounts (78 connected) load past the first 50, Select All
 * covers every selectable account, an incomplete discovery says
 * so under the pages-found count, and 120 selected pages publish
 * as 3 sequential batches (50/50/20) with progress shown and
 * results aggregated — at desktop and phone widths, with no
 * horizontal overflow and no page-cap messaging.
 *
 * Hermetic, per the spec 137-A3 pattern: shared fixtures serve
 * the layout and the paged accounts list; routes below serve
 * discover and the publish call. No live network, no real
 * backend.
 */
import { test, expect } from '@playwright/test';
import { createFixtureState, installApiFixtures } from './fixtures/api';
import { SESSION_COOKIE, TENANT } from './fixtures/tenant';

const accountId = (index: number) =>
  `11111111-1111-4111-8111-${String(index + 1).padStart(12, '0')}`;

const ACCOUNTS = Array.from({ length: 80 }, (_, index) => ({
  id: accountId(index),
  fbAccountId: `fb-acc-${index + 1}`,
  displayName: `Account ${String(index + 1).padStart(3, '0')}`,
  profilePictureUrl: null,
  // Last two are expired: shown, never selectable.
  status: index >= 78 ? 'expired' : 'active',
  tokenExpiresAt: null,
  totalConnectedPagesCount: 0,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
}));

const PAGES = Array.from({ length: 120 }, (_, index) => ({
  fbPageId: `fb-page-${index + 1}`,
  pageName: `Page ${String(index + 1).padStart(3, '0')}`,
  profilePictureUrl: null,
  category: 'Creator',
  // First page: followers unknown (null) — no followers segment.
  // Second page: a real 0 — shown as "0 followers".
  currentFollowers: index === 0 ? null : index === 1 ? 0 : 100 + index,
  followersCount: index === 0 ? null : index === 1 ? 0 : 100 + index,
  tasks: [],
  isImported: false,
}));

for (const viewport of [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844 },
]) {
  test.describe(`Publish Now count honesty — ${viewport.name} (${viewport.width}px)`, () => {
    test('80 accounts, incomplete note, 120 pages in 3 batches', async ({
      page,
      context,
    }) => {
      await page.setViewportSize({
        width: viewport.width,
        height: viewport.height,
      });
      await context.addCookies([SESSION_COOKIE]);
      const state = createFixtureState({ accounts: ACCOUNTS });
      await installApiFixtures(page, state);

      await page.route(
        (url) =>
          url.pathname.startsWith(
            `/api/tenant/${TENANT.subdomain}/accounts/`
          ) && url.pathname.endsWith('/pages/discover'),
        (route) => {
          const id =
            route
              .request()
              .url()
              .split('/accounts/')[1]
              ?.split('/')[0] ?? '';
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              accountId: id,
              accountDisplayName: 'Account 001',
              pages: PAGES,
              total: PAGES.length,
              // The list may be missing pages — the note must show.
              truncated: true,
              partial: false,
              droppedCount: 0,
            }),
          });
        }
      );

      const publishBodies: Array<{
        targets: Array<{ accountId: string; fbPageId: string; pageName: string }>;
      }> = [];
      const idempotencyKeys: Array<string | undefined> = [];
      let releaseSecondBatch: () => void = () => {};
      const secondBatchGate = new Promise<void>((resolve) => {
        releaseSecondBatch = resolve;
      });
      await page.route(
        (url) =>
          url.pathname ===
          `/api/tenant/${TENANT.subdomain}/publishing/publish-now`,
        async (route) => {
          const body = route.request().postDataJSON() as {
            targets: Array<{
              accountId: string;
              fbPageId: string;
              pageName: string;
            }>;
          };
          publishBodies.push(body);
          idempotencyKeys.push(
            route.request().headers()['idempotency-key']
          );
          // Hold batch 2 so the progress line can be read.
          if (publishBodies.length === 2) await secondBatchGate;
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              results: body.targets.map((target) => ({
                accountId: target.accountId,
                fbPageId: target.fbPageId,
                pageName: target.pageName,
                status: 'published',
                postId: `post-${target.fbPageId}`,
                reason: null,
                graphCode: null,
                graphSubcode: null,
                step: null,
                httpStatus: null,
                fbtraceId: null,
                firstCommentFailed: null,
                firstCommentReason: null,
                publishedPhotoCount: null,
                requestedPhotoCount: null,
                aiLabelFailed: null,
                aiLabelReason: null,
              })),
            }),
          });
        }
      );

      await page.goto(`/tenant/${TENANT.subdomain}/publish-now`);

      // Every account loaded, not just the first 50.
      await expect(page.getByText(/80 accounts/)).toBeVisible();
      await expect(page.getByText(/0 of 78 accounts selected/)).toBeVisible();
      await page.getByRole('button', { name: 'Select All' }).click();
      await expect(page.getByText(/78 of 78 accounts selected/)).toBeVisible();
      await page.getByRole('button', { name: 'Deselect All' }).click();
      await expect(page.getByText(/0 of 78 accounts selected/)).toBeVisible();

      await page.getByText('Account 001', { exact: true }).click();
      await page
        .getByRole('button', { name: 'Continue (1 account)' })
        .click();
      await expect(
        page.getByRole('heading', { name: 'Select pages' })
      ).toBeVisible();
      await expect(page.getByText(/120 pages found/)).toBeVisible();
      await expect(
        page.getByText(
          "Some pages couldn't be loaded from Facebook — the list may be incomplete."
        )
      ).toBeVisible();
      // Unknown followers omitted; a real 0 shown.
      await expect(page.getByText(/• 0 followers/)).toBeVisible();

      await page.getByRole('button', { name: 'Select All' }).click();
      await expect(page.getByText(/120 of 120 pages selected/)).toBeVisible();
      await expect(page.getByText(/at most 50/)).toHaveCount(0);
      await page.getByRole('button', { name: 'Continue (120 pages)' }).click();
      await expect(
        page.getByRole('heading', { name: 'Composer' })
      ).toBeVisible();

      await page
        .getByPlaceholder("What's on your mind?")
        .fill('Hello from Publish Now');
      await page.getByRole('button', { name: 'Publish Now' }).click();

      // Batch 1 landed, batch 2 in flight: progress is honest.
      await expect(
        page.getByText(/Publishing to 120 pages — batch 2 of 3/)
      ).toBeVisible();
      await expect(page.getByText(/50 of 50 pages published/)).toBeVisible();
      releaseSecondBatch();

      await expect(page.getByText(/120 of 120 pages published/)).toBeVisible();
      expect(publishBodies.map((body) => body.targets.length)).toEqual([
        50, 50, 20,
      ]);
      expect(new Set(idempotencyKeys).size).toBe(3);
      expect(idempotencyKeys.every((key) => Boolean(key))).toBe(true);

      // No horizontal overflow at this width.
      const overflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth
      );
      expect(overflow).toBeLessThanOrEqual(1);
    });
  });
}
