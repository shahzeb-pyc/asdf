/**
 * Carousel posts (spec 323) — real-browser check.
 *
 * Drives the In-App Schedule composer in the fixture-served
 * production build: attaching 3 photos to one post makes a
 * carousel (strip, order numbers, reorder), queueing sends the
 * ordered carouselMedia list, and the Queue tab shows the
 * Carousel tag with a ×3 badge. The bulk test groups selected
 * photos into one carousel block from Bulk Post. No production
 * data, no real third-party traffic — every API call is
 * fixture-served.
 */

import { test, expect, type Page } from '@playwright/test';

import { createFixtureState, installApiFixtures } from './fixtures/api';
import { expectNoDocumentOverflow } from './fixtures/mobile';
import {
  CONNECTED_ACCOUNT,
  FACEBOOK_PAGE,
  mediaItemFixture,
  SESSION_COOKIE,
  TENANT,
} from './fixtures/tenant';

const SUB = TENANT.subdomain;

const PHOTOS = [1, 2, 3].map((n) =>
  mediaItemFixture({
    id: `55555555-5555-4555-8555-55555555555${n}`,
    name: `kitchen-${n}.jpg`,
    storageKey: `e2e/kitchen-${n}.jpg`,
    url: `https://storage.e2e.invalid/e2e/kitchen-${n}.jpg`,
    captionText: `Kitchen photo ${n}`,
  })
);

async function openComposer(page: Page) {
  await page.goto(`/tenant/${SUB}/inapp-schedule/${FACEBOOK_PAGE.id}`);
  await expect(page.getByTestId('dedicated-page-workspace')).toBeVisible({
    timeout: 15_000,
  });
  await page.getByTestId('header-create-posts-btn').click();
  await expect(page.getByTestId('create-posts-block-text').first()).toBeVisible({
    timeout: 15_000,
  });
}

async function tickPhoto(page: Page, name: string) {
  await page.getByRole('button', { name: `Preview ${name}` }).click();
}

test.describe('carousel posts (spec 323)', () => {
  test('composer: attach 3 photos, reorder, queue, queue tab shows ×3 badge', async ({
    page,
    context,
  }) => {
    await context.addCookies([SESSION_COOKIE]);
    const state = createFixtureState({
      accounts: [CONNECTED_ACCOUNT],
      media: PHOTOS,
    });
    await installApiFixtures(page, state);
    await page.setViewportSize({ width: 1280, height: 900 });

    await openComposer(page);
    await page
      .getByTestId('create-posts-block-text')
      .first()
      .fill('Five simple ways to make a small kitchen feel bigger');
    await page.getByTestId('create-posts-block-attach-btn').first().click();
    await expect(page.getByTestId('media-library-picker')).toBeVisible({
      timeout: 15_000,
    });

    // Tick out of library order: pick order is publish order.
    await tickPhoto(page, 'kitchen-2.jpg');
    await tickPhoto(page, 'kitchen-1.jpg');
    await tickPhoto(page, 'kitchen-3.jpg');
    await expect(page.getByTestId('media-picker-selection-count')).toHaveText(
      '3 photos selected'
    );
    await page.getByTestId('media-library-picker-attach-btn').click();
    await expect(page.getByTestId('media-library-picker')).toBeHidden({
      timeout: 15_000,
    });

    // The block is a carousel with the strip in picked order.
    await expect(
      page.getByTestId('create-posts-block-type').first()
    ).toHaveText('Carousel post');
    await expect(
      page.getByTestId('create-posts-block-photo-count')
    ).toContainText('3 / 10');
    await expect(
      page.getByTestId('create-posts-block-photo-order')
    ).toHaveText(['1', '2', '3']);

    // Keyboard-accessible reorder: first photo moves later.
    await page.getByLabel('Move photo 1 later').click();

    const enqueueRequest = page.waitForRequest(
      '**/publishing/destination-queue'
    );
    await page.getByTestId('create-posts-queue-btn').click();
    const request = await enqueueRequest;
    const body = (request.postDataJSON() ?? {}) as Record<string, unknown>;
    expect(body.kind).toBe('carousel');
    expect(body).not.toHaveProperty('mediaItemIds');
    expect(body).not.toHaveProperty('stagedMedia');
    // Picked 2,1,3 then moved first later → 1,2,3.
    expect(body.carouselMedia).toEqual([
      { source: 'library', mediaItemId: PHOTOS[0].id },
      { source: 'library', mediaItemId: PHOTOS[1].id },
      { source: 'library', mediaItemId: PHOTOS[2].id },
    ]);

    // Queue tab: Carousel tag + ×3 badge on the first photo.
    await page.getByTestId('tab-queue-btn').click();
    await expect(page.getByTestId('queue-panel')).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      page.getByTestId('queue-row-media-count-badge')
    ).toHaveText('×3');
    await expect(page.getByText('Carousel', { exact: true })).toBeVisible();
  });

  test('bulk: selected photos become one carousel post', async ({
    page,
    context,
  }) => {
    await context.addCookies([SESSION_COOKIE]);
    const state = createFixtureState({
      accounts: [CONNECTED_ACCOUNT],
      media: PHOTOS,
    });
    await installApiFixtures(page, state);
    await page.setViewportSize({ width: 1280, height: 900 });

    await openComposer(page);
    await page.getByTestId('create-posts-bulk-post-btn').click();
    await expect(page.getByTestId('media-library-picker')).toBeVisible({
      timeout: 15_000,
    });

    await page
      .getByLabel(/Selected photos become one carousel post/)
      .click();
    const addCarousel = page.getByTestId(
      'media-library-picker-add-carousel-btn'
    );
    await expect(addCarousel).toBeDisabled();

    await tickPhoto(page, 'kitchen-3.jpg');
    await expect(addCarousel).toBeDisabled();
    await tickPhoto(page, 'kitchen-1.jpg');
    await expect(page.getByTestId('media-picker-selection-count')).toHaveText(
      '2 photos selected for one carousel'
    );
    await expect(addCarousel).toBeEnabled();
    await addCarousel.click();
    await expect(page.getByTestId('media-library-picker')).toBeHidden({
      timeout: 15_000,
    });

    // ONE carousel block, caption from the first picked photo.
    await expect(
      page.getByTestId('create-posts-block-type').first()
    ).toHaveText('Carousel post');
    await expect(page.getByTestId('create-posts-block-text').first()).toHaveValue(
      'Kitchen photo 3'
    );
    await expect(page.getByTestId('create-posts-queue-btn')).toHaveText(
      'Add all to Queue (1 post)'
    );

    const enqueueRequest = page.waitForRequest(
      '**/publishing/destination-queue'
    );
    await page.getByTestId('create-posts-queue-btn').click();
    const request = await enqueueRequest;
    const body = (request.postDataJSON() ?? {}) as Record<string, unknown>;
    expect(body.kind).toBe('carousel');
    expect(body.carouselMedia).toEqual([
      { source: 'library', mediaItemId: PHOTOS[2].id },
      { source: 'library', mediaItemId: PHOTOS[0].id },
    ]);
  });

  test('mobile 390px: carousel strip fits without document overflow', async ({
    page,
    context,
  }) => {
    await context.addCookies([SESSION_COOKIE]);
    const state = createFixtureState({
      accounts: [CONNECTED_ACCOUNT],
      media: PHOTOS,
    });
    await installApiFixtures(page, state);
    await page.setViewportSize({ width: 390, height: 844 });

    await openComposer(page);
    await page.getByTestId('create-posts-bulk-post-btn').click();
    await expect(page.getByTestId('media-library-picker')).toBeVisible({
      timeout: 15_000,
    });
    await page
      .getByLabel(/Selected photos become one carousel post/)
      .click();
    // On narrow screens the tile overlay is always visible; its
    // checkbox is the control a user taps to select.
    for (const photo of PHOTOS) {
      await page.getByLabel(`Select ${photo.name}`).click();
    }
    await page.getByTestId('media-library-picker-add-carousel-btn').click();
    await expect(
      page.getByTestId('create-posts-block-photo-strip')
    ).toBeVisible({ timeout: 15_000 });
    await expectNoDocumentOverflow(page);
  });
});
