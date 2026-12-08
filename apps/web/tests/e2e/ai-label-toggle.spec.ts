/**
 * AI content label toggle (spec 293) — real-browser check.
 *
 * Drives the In-App Schedule Create Posts dialogue in the
 * fixture-served production build: a text-only block shows no
 * toggle; attaching an image reveals the toggle (off by default);
 * switching it on sends `platformOptions: { isAiGenerated: true }`
 * with the enqueue. The mobile test repeats the attach + toggle at
 * 390px with the document-overflow gate. No production data, no
 * real third-party traffic — every API call is fixture-served.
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

async function attachFixtureImage(page: Page) {
  await page.getByTestId('create-posts-block-attach-btn').first().click();
  await expect(page.getByTestId('media-library-picker')).toBeVisible({
    timeout: 15_000,
  });
  // The tile's hover overlay covers the tile's centre, so a plain
  // click on the tile never clears Playwright's hit-target check on
  // narrow screens — and hovering the tile fails the same check for
  // the same reason. The overlay is always visible below the lg
  // breakpoint (`max-lg:opacity-100`), so there its Preview button
  // is the control a user actually taps; on desktop the overlay only
  // appears on hover and the tile click is the working path.
  const tile = page.getByRole('button', { name: 'Preview e2e-sunset.png' });
  const overlay = page.getByRole('button', { name: 'Preview asset' });
  if (await overlay.isVisible()) {
    await overlay.click();
  } else {
    await tile.click();
  }
  await page.getByRole('button', { name: 'Attach this file' }).click();
  await expect(page.getByTestId('media-library-picker')).toBeHidden({
    timeout: 15_000,
  });
}

function aiLabelSwitch(page: Page) {
  return page.getByTestId('create-posts-block-ai-label-switch');
}

test.describe('AI content label toggle (spec 293)', () => {
  test('desktop: toggle appears on an image post and its flag reaches the enqueue', async ({
    page,
    context,
  }) => {
    await context.addCookies([SESSION_COOKIE]);
    const state = createFixtureState({
      accounts: [CONNECTED_ACCOUNT],
      media: [mediaItemFixture()],
    });
    await installApiFixtures(page, state);
    await page.setViewportSize({ width: 1280, height: 900 });

    await openComposer(page);
    await page.getByTestId('create-posts-block-text').first().fill('hello');

    // Text-only: no toggle anywhere.
    await expect(aiLabelSwitch(page)).toHaveCount(0);

    await attachFixtureImage(page);

    // Toggle appears, off by default, with its label and helper text.
    await expect(aiLabelSwitch(page)).toBeVisible();
    await expect(aiLabelSwitch(page)).toHaveAttribute('aria-checked', 'false');
    await expect(
      page.getByText('Label as AI-generated content')
    ).toBeVisible();

    await aiLabelSwitch(page).click();
    await expect(aiLabelSwitch(page)).toHaveAttribute('aria-checked', 'true');

    const enqueueRequest = page.waitForRequest(
      '**/publishing/destination-queue'
    );
    await page.getByTestId('create-posts-queue-btn').click();
    const request = await enqueueRequest;
    const body = (request.postDataJSON() ?? {}) as Record<string, unknown>;
    expect(body.kind).toBe('image');
    expect(body.platformOptions).toEqual({ isAiGenerated: true });
  });

  test('mobile 390px: toggle is reachable and the dialogue does not overflow', async ({
    page,
    context,
  }) => {
    await context.addCookies([SESSION_COOKIE]);
    const state = createFixtureState({
      accounts: [CONNECTED_ACCOUNT],
      media: [mediaItemFixture()],
    });
    await installApiFixtures(page, state);
    await page.setViewportSize({ width: 390, height: 844 });

    await openComposer(page);
    await page.getByTestId('create-posts-block-text').first().fill('hello');
    await expect(aiLabelSwitch(page)).toHaveCount(0);

    await attachFixtureImage(page);

    await expect(aiLabelSwitch(page)).toBeVisible();
    const box = await aiLabelSwitch(page).boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(24);
    await aiLabelSwitch(page).click();
    await expect(aiLabelSwitch(page)).toHaveAttribute('aria-checked', 'true');

    await expectNoDocumentOverflow(page);
  });
});
