import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ALL_PLATFORMS,
  PENDING_PLATFORM_ORDER,
  PLATFORM_ORDER,
  filterPlatformOrder,
  parseScraperPlatforms,
} from './claim-rotation.js';

// Block lifted (spec scraper-ig-residential-proxies): Instagram
// discovery runs again, through the dedicated Instagram browser
// behind the single residential proxy. The claim loop in index.js
// only ever claims platforms in these two arrays, so Instagram
// being back in both is what re-enables it.
describe('claim rotation (Instagram back in the rotation)', () => {
  it('includes instagram in the browser_pending rotation', () => {
    assert.ok(PLATFORM_ORDER.includes('instagram'));
  });

  it('includes instagram in the pending rotation', () => {
    assert.ok(PENDING_PLATFORM_ORDER.includes('instagram'));
  });

  it('keeps the full browser_pending rotation for the other platforms', () => {
    assert.deepEqual(PLATFORM_ORDER, ['instagram', 'tiktok', 'youtube', 'facebook']);
  });

  it('keeps the pending rotation for the other platforms (TikTok stays with its pool)', () => {
    assert.deepEqual(PENDING_PLATFORM_ORDER, ['instagram', 'youtube', 'facebook']);
  });
});

// Platform filter (spec 264): SCRAPER_PLATFORMS limits which
// platforms one scraper process claims. The PC run is
// facebook,instagram; the server run is tiktok,youtube.
describe('platform filter (spec 264)', () => {
  it('defaults to all platforms when unset or empty', () => {
    assert.deepEqual(parseScraperPlatforms(undefined), [...ALL_PLATFORMS]);
    assert.deepEqual(parseScraperPlatforms(''), [...ALL_PLATFORMS]);
    assert.deepEqual(parseScraperPlatforms('   '), [...ALL_PLATFORMS]);
  });

  it('parses the PC value to facebook + instagram, canonical order preserved by the filter', () => {
    const enabled = parseScraperPlatforms('facebook,instagram');
    assert.deepEqual(enabled, ['facebook', 'instagram']);
    assert.deepEqual(filterPlatformOrder(PLATFORM_ORDER, enabled), ['instagram', 'facebook']);
    assert.deepEqual(filterPlatformOrder(PENDING_PLATFORM_ORDER, enabled), ['instagram', 'facebook']);
  });

  it('parses the server value to tiktok + youtube', () => {
    const enabled = parseScraperPlatforms('tiktok,youtube');
    assert.deepEqual(enabled, ['tiktok', 'youtube']);
    assert.deepEqual(filterPlatformOrder(PLATFORM_ORDER, enabled), ['tiktok', 'youtube']);
    assert.deepEqual(filterPlatformOrder(PENDING_PLATFORM_ORDER, enabled), ['youtube']);
  });

  it('is case-insensitive, trims whitespace, and dedupes', () => {
    assert.deepEqual(parseScraperPlatforms(' Facebook , INSTAGRAM,facebook '), ['facebook', 'instagram']);
  });

  it('drops unknown names with a warning and keeps the known ones', () => {
    assert.deepEqual(parseScraperPlatforms('facebok,instagram'), ['instagram']);
  });

  it('parses an all-unknown value to an empty list (index.js refuses to start)', () => {
    assert.deepEqual(parseScraperPlatforms('facebok,whatsapp'), []);
  });

  it('excludes tiktok from the pool guard on the PC value, includes it on the server value', () => {
    // index.js starts the TikTok pool only when the parsed list
    // includes 'tiktok' — this is the condition under test.
    assert.equal(parseScraperPlatforms('facebook,instagram').includes('tiktok'), false);
    assert.equal(parseScraperPlatforms('tiktok,youtube').includes('tiktok'), true);
  });

  it('never lets a filtered rotation claim an excluded platform', () => {
    const enabled = parseScraperPlatforms('facebook,instagram');
    for (const order of [PLATFORM_ORDER, PENDING_PLATFORM_ORDER]) {
      const filtered = filterPlatformOrder(order, enabled);
      assert.ok(!filtered.includes('tiktok'));
      assert.ok(!filtered.includes('youtube'));
    }
  });
});
