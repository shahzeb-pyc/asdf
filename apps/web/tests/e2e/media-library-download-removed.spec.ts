/**
 * Flow — Media Library Download removed entirely (spec 314).
 *
 * The manual Download feature is gone: the old sidebar Downloader
 * page route was removed by spec 149, and this PR deletes the API
 * route /api/tenant/<subdomain>/downloader (submit + list, cancel,
 * retry). Both paths must 404 — the page route stays gone and the
 * API route is gone with it.
 *
 * Hermetic, per the spec 137-A3 pattern: the shared fixture boundary
 * serves the library; no downloader fixture is installed — the real
 * server answers 404 for routes that no longer exist. Shape follows
 * the deleted downloader.spec.ts test 'the old sidebar Downloader
 * entry and page are gone'.
 */

import { test, expect } from '@playwright/test';
import { createFixtureState, installApiFixtures } from './fixtures/api';
import { SESSION_COOKIE, TENANT } from './fixtures/tenant';

test.describe('media library download removed (spec 314)', () => {
  test('the deleted /downloader routes 404', async ({ page, context }) => {
    await context.addCookies([SESSION_COOKIE]);
    const state = createFixtureState();
    await installApiFixtures(page, state);

    // The old page route is still gone.
    const pageResponse = await page.goto(
      `/tenant/${TENANT.subdomain}/downloader`
    );
    expect(pageResponse?.status()).toBe(404);

    // The API route this PR deletes: GET (list) and POST (submit)
    // both 404 now that no route file exists.
    const getResponse = await page.request.get(
      `/api/tenant/${TENANT.subdomain}/downloader`
    );
    expect(getResponse.status()).toBe(404);

    const postResponse = await page.request.post(
      `/api/tenant/${TENANT.subdomain}/downloader`,
      { data: {} }
    );
    expect(postResponse.status()).toBe(404);
  });
});
