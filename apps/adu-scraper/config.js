import dotenv from 'dotenv';
import { INSTAGRAM_DEFAULT_USER_DATA_DIR, parseInstagramProxyPool } from './instagram-browser.js';
import { parseScraperPlatforms } from './claim-rotation.js';

dotenv.config();

const toBoolean = (value) => ['1', 'true', 'yes', 'on'].includes(String(value || '').toLowerCase());

const boundedInt = (value, fallback, { min = 0, max = null } = {}) => {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  if (parsed < min) {
    return min;
  }
  if (max !== null && parsed > max) {
    return max;
  }
  return parsed;
};

export const INSTAGRAM_CONFIG = {
  USERNAME: process.env.INSTAGRAM_USERNAME,
  PASSWORD: process.env.INSTAGRAM_PASSWORD,
};

export const SUPABASE_CONFIG = {
  URL: process.env.SUPABASE_URL,
  SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
};

export const FACEBOOK_CONFIG = {
    // Stall limit from the logged-in sweep (spec scraper-fb-loggedin-route):
    // stop scrolling after this many consecutive scrolls with no new reels.
    STALL_LIMIT: 5,
};

export const SCRAPER_CONFIG = {
  SCROLL_PAUSE: 2000,
  MAX_SAME_HEIGHT: 44,
  MAX_REELS_PER_PLATFORM: boundedInt(process.env.MAX_REELS_PER_PLATFORM, 1000, { min: 1, max: 10000 }),
  // TikTok worker pool size (spec scraper-tikwm-first-concurrency §3):
  // measured N = 2 on the old VPS (nproc 2, 1034 MB free 2026-11-12 —
  // the N = 3 rule needs nproc >= 4 AND >= 2 GB free). Clamped 1–4;
  // a non-numeric value logs a loud warning and falls back to 2.
  TIKTOK_CONCURRENCY: tikTokConcurrency(),
};

function tikTokConcurrency() {
  const raw = process.env.TIKTOK_CONCURRENCY;
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      console.warn(
        `⚠️ TIKTOK_CONCURRENCY=${JSON.stringify(String(raw).slice(0, 32))} is not a number — defaulting to 2 TikTok pool workers.`,
      );
      return 2;
    }
  }
  return Math.floor(boundedInt(raw, 2, { min: 1, max: 4 }));
}

let userDataDir = process.env.BROWSER_USER_DATA_DIR || '.browser-profile';
let profileDirectory = process.env.BROWSER_PROFILE_DIRECTORY || null;

// Normalize if user points directly to "User Data\Default" subfolder
if (userDataDir.match(/[/\\]Default$/i)) {
  userDataDir = userDataDir.replace(/[/\\]Default$/i, '');
  if (!profileDirectory) {
    profileDirectory = 'Default';
  }
}

export const BROWSER_CONFIG = {
  EXECUTABLE_PATH: process.env.BROWSER_EXECUTABLE_PATH || null,
  USER_DATA_DIR: userDataDir,
  PROFILE_DIRECTORY: profileDirectory,
  USER_AGENT: process.env.BROWSER_USER_AGENT || 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36',
  // Dedicated Instagram browser profile (spec
  // scraper-ig-residential-proxies): its own userDataDir — it cannot
  // share the shared browser's profile dir (Chrome locks it).
  IG_USER_DATA_DIR: process.env.BROWSER_IG_USER_DATA_DIR || INSTAGRAM_DEFAULT_USER_DATA_DIR,
};

// Instagram proxy pool (spec scraper-ig-residential-proxies): parsed
// once at startup. Only the FIRST entry of INSTAGRAM_PROXIES is ever
// used — no rotation, no fallback. A bad pool ({ ok: false }) is
// logged loudly at startup in index.js and makes Instagram jobs fail
// loud; it NEVER takes down the whole scraper and NEVER falls back
// to direct or to the rotating proxy. The parsed proxy object holds
// credentials — it must never be logged.
export const INSTAGRAM_PROXY = parseInstagramProxyPool(process.env.INSTAGRAM_PROXIES);

export const LOGIN_CONFIG = {
  SKIP_STARTUP_LOGINS: toBoolean(process.env.SKIP_STARTUP_LOGINS),
};

// Platform filter (spec 264): which platforms this process claims.
// Unset/empty = all platforms (today's behaviour). An all-unknown
// value parses to [] and index.js refuses to start.
export const SCRAPER_PLATFORMS = parseScraperPlatforms(process.env.SCRAPER_PLATFORMS);
