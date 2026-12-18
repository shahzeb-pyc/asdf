/**
 * Publish Now carousel (spec 328): pick Carousel, add device
 * photos, reorder, toggle the AI-generated label, publish, and
 * read the partial-publish result (thumbnail + surviving-count
 * badge + warning) — at desktop and phone widths, so the type
 * buttons and photo strip are proven usable on a phone, with no
 * horizontal overflow.
 *
 * Hermetic, per the spec 137-A3 pattern: shared fixtures serve the
 * layout/accounts; routes below serve discover, temp-media upload,
 * and the publish call. No live network, no real backend.
 */
import { test, expect } from '@playwright/test';
import { createFixtureState, installApiFixtures } from './fixtures/api';
import { SESSION_COOKIE, TENANT } from './fixtures/tenant';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
// 1x1 transparent PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64'
);

for (const viewport of [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844 },
]) {
  test.describe(`Publish Now carousel — ${viewport.name} (${viewport.width}px)`, () => {
    test('compose, reorder, label, publish, partial result', async ({
      page,
      context,
    }) => {
      await page.setViewportSize({
        width: viewport.width,
        height: viewport.height,
      });
      await context.addCookies([SESSION_COOKIE]);
      const state = createFixtureState({
        accounts: [
          {
            id: ACCOUNT,
            fbAccountId: 'fb-acc-1',
            displayName: 'Example Account',
            profilePictureUrl: null,
            status: 'active',
            tokenExpiresAt: null,
            totalConnectedPagesCount: 0,
            createdAt: '2026-10-01T00:00:00.000Z',
            updatedAt: '2026-10-01T00:00:00.000Z',
          },
        ],
      });
      await installApiFixtures(page, state);

      const publishBodies: Array<Record<string, unknown>> = [];
      await page.route(
        (url) =>
          url.pathname ===
          `/api/tenant/${TENANT.subdomain}/accounts/${ACCOUNT}/pages/discover`,
        (route) =>
          route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              accountId: ACCOUNT,
              accountDisplayName: 'Example Account',
              pages: [
                {
                  fbPageId: 'fb-page-101',
                  pageName: 'Example Page',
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
            }),
          })
      );
      await page.route(
        (url) =>
          url.pathname ===
          `/api/tenant/${TENANT.subdomain}/publishing/publish-now/temp-media`,
        (route) => {
          if (route.request().method() === 'DELETE') {
            return route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({ deleted: true }),
            });
          }
          const body = route.request().postDataJSON() as { fileName: string };
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              key: `users/user-1/publish-now-temp/abc/${body.fileName}`,
              uploadUrl: 'https://upload.example.com/put',
              publicUrl: `https://media.example.com/${body.fileName}`,
              expiresInSeconds: 3600,
            }),
          });
        }
      );
      await page.route('https://upload.example.com/put', (route) =>
        route.fulfill({ status: 200, body: '' })
      );
      await page.route('https://media.example.com/*.png', (route) =>
        route.fulfill({ status: 200, contentType: 'image/png', body: PNG })
      );
      await page.route(
        (url) =>
          url.pathname ===
          `/api/tenant/${TENANT.subdomain}/publishing/publish-now`,
        (route) => {
          publishBodies.push(
            route.request().postDataJSON() as Record<string, unknown>
          );
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              results: [
                {
                  accountId: ACCOUNT,
                  fbPageId: 'fb-page-101',
                  pageName: 'Example Page',
                  status: 'published',
                  postId: 'post-101',
                  reason: null,
                  graphCode: null,
                  graphSubcode: null,
                  step: null,
                  httpStatus: null,
                  fbtraceId: null,
                  firstCommentFailed: null,
                  firstCommentReason: null,
                  publishedPhotoCount: 2,
                  requestedPhotoCount: 3,
                  aiLabelFailed: null,
                  aiLabelReason: null,
                },
              ],
            }),
          });
        }
      );

      await page.goto(`/tenant/${TENANT.subdomain}/publish-now`);
      await expect(
        page.getByText('Example Account', { exact: true })
      ).toBeVisible();
      await page.getByText('Example Account', { exact: true }).click();
      await page
        .getByRole('button', { name: 'Continue (1 account)' })
        .click();
      await expect(
        page.getByRole('heading', { name: 'Select pages' })
      ).toBeVisible();
      await page.getByText('Example Page', { exact: true }).click();
      await page.getByRole('button', { name: 'Continue (1 page)' }).click();
      await expect(
        page.getByRole('heading', { name: 'Composer' })
      ).toBeVisible();

      await page.getByRole('button', { name: 'Carousel' }).click();
      await expect(page.getByText(/Add at least 2 photos/)).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Publish Now' })
      ).toBeDisabled();

      await page
        .getByLabel('Upload photos from device')
        .setInputFiles([
          { name: 'one.png', mimeType: 'image/png', buffer: PNG },
          { name: 'two.png', mimeType: 'image/png', buffer: PNG },
          { name: 'three.png', mimeType: 'image/png', buffer: PNG },
        ]);
      await expect(page.getByTestId('carousel-photo-strip')).toBeVisible();
      await expect(page.getByText('3 / 10')).toBeVisible();

      // Reorder: one.png moves later; publish order follows the strip.
      await page
        .getByRole('button', { name: 'Move one.png later' })
        .click();
      await page
        .getByRole('switch', { name: 'Label as AI-generated content' })
        .click();
      await page.getByRole('button', { name: 'Publish Now' }).click();

      await expect(page.getByText('Published with 2 of 3 photos')).toBeVisible();
      await expect(page.getByText('×2')).toBeVisible();
      expect(publishBodies).toHaveLength(1);
      const body = publishBodies[0] as {
        postType: string;
        aiGeneratedLabel?: boolean;
        mediaList: Array<{ name: string }>;
      };
      expect(body.postType).toBe('carousel');
      expect(body.aiGeneratedLabel).toBe(true);
      expect(body.mediaList.map((item) => item.name)).toEqual([
        'two.png',
        'one.png',
        'three.png',
      ]);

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
