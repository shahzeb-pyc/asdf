// Claim rotation for the ADU scraper main loop (index.js).
//
// Instagram discovery is back in the rotation: it was code-blocked
// (owner order 2026-11-16, PR #270) until the session + proxy issue
// was resolved, and now runs through the dedicated Instagram browser
// behind the single residential proxy (spec
// scraper-ig-residential-proxies). The Instagram dispatch,
// platform-map entry, scrapers/instagram.js, and its imports all stay
// in place in index.js — the block is lifted by re-adding
// 'instagram' to BOTH arrays below.

// The `browser_pending` rotation: the full platform set.
export const PLATFORM_ORDER = ['instagram', 'tiktok', 'youtube', 'facebook'];

// The TikTok worker pool (tiktok-pool.js) owns TikTok `pending`
// claims, so the main loop's `pending` rotation EXCLUDES tiktok
// while the pool runs. `browser_pending` keeps the full rotation —
// the TikTok browser fallback still uses the shared Puppeteer page
// on the main loop.
export const PENDING_PLATFORM_ORDER = ['instagram', 'youtube', 'facebook'];

// Platform filter (spec 264): one scraper process can run a subset
// of platforms — e.g. SCRAPER_PLATFORMS=facebook,instagram on a PC
// while the server runs tiktok,youtube. Unset/empty = all platforms
// (today's behaviour). Parsing is case-insensitive, trims
// whitespace, dedupes; unknown names are dropped with a loud
// warning. An all-unknown value parses to [] and index.js refuses
// to start — it never silently idles.
export const ALL_PLATFORMS = ['instagram', 'tiktok', 'youtube', 'facebook'];

export function parseScraperPlatforms(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return [...ALL_PLATFORMS];
  }
  const wanted = String(raw)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const unknown = [...new Set(wanted.filter((p) => !ALL_PLATFORMS.includes(p)))];
  if (unknown.length > 0) {
    console.warn(`⚠️ SCRAPER_PLATFORMS: ignoring unknown platform(s): ${unknown.join(', ')}`);
  }
  return [...new Set(wanted.filter((p) => ALL_PLATFORMS.includes(p)))];
}

// Filter a canonical rotation to the enabled platforms, preserving
// canonical order (so the PC run claims instagram before facebook,
// exactly as the full rotation does).
export function filterPlatformOrder(order, enabled) {
  return order.filter((p) => enabled.includes(p));
}
