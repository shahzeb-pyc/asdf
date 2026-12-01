/**
 * ADU reels scraper — ported from the old fbuploadpro service
 * (backend_v3/services/facebook/auto-download-upload/scraping/reels-scraper).
 *
 * Discovery is EXACTLY the old method, unchanged except for the table
 * names, which are the new app's ADU tables:
 * - old `pages` (one row per Facebook Page + source + schedule) is now
 *   `adu_configs` (linked to a unified `destinations` row);
 * - old `reels` (page_id, reel_id) is now `adu_reels`
 *   (config_id, source_reel_id).
 * Everything else — TikWM-first TikTok discovery (paid TikWM
 * /user/info resolves the camelCase secUid first, then one
 * `tiktokuser:` direct attempt; only when that whole paid path fails
 * do the plain profile-URL attempts run as backup, up to 5 attempts
 * with a 2s delay between them — each attempt draws a different
 * rotating proxy exit IP — see discovery/ytdlp.js and
 * discovery/tikwm.js; no Countik / secuid Worker anywhere in
 * discovery), TikTok `pending` jobs claimed by a parallel worker pool
 * (see tiktok-pool.js; the main loop's `pending` rotation excludes
 * tiktok while the pool runs, `browser_pending` keeps it), Puppeteer logged-in path for Instagram and TikTok
 * (YouTube discovery moved to the official Data API, spec 154 — no
 * browser, no login; Facebook discovery runs in the shared logged-in
 * Puppeteer browser, spec scraper-fb-loggedin-route — the session
 * lives in the persistent profile, the scraper never logs in;
 * Instagram discovery runs in its OWN headed Puppeteer browser
 * behind ONE residential proxy — the first entry of
 * INSTAGRAM_PROXIES — spec scraper-ig-residential-proxies, never the
 * shared browser, never direct, never the rotating proxy), the
 * pending -> processing ->
 * synced | error | browser_pending state machine, the 60s idle sleep,
 * the 500-job browser restart, the manual startup logins (Instagram
 * and TikTok only) — is the old code.
 *
 * This CANNOT run in Vercel or the Cloudflare Worker: it needs a
 * persistent host with yt-dlp on PATH and a logged-in Chromium
 * profile (see README.md). It talks to Supabase with the service
 * role key only.
 */
import puppeteer from 'puppeteer';
import { supabase } from './db.js';
import { loginToInstagram, scrapeInstagramProfile } from './scrapers/instagram.js';
import { loginToTikTok, scrapeTikTokProfile } from './scrapers/tiktok.js';
import { scrapeFacebookProfile } from './scrapers/facebook.js';
import { BROWSER_CONFIG, INSTAGRAM_PROXY, LOGIN_CONFIG, SCRAPER_CONFIG, SCRAPER_PLATFORMS } from './config.js';
import { supportsYtdlpDiscovery } from './discovery/profile-urls.js';
import { discoverReelIdsWithYtdlp } from './discovery/ytdlp.js';
import { discoverYoutubeShorts, quotaParkRetryAt, requeueDueQuotaParkedConfigs } from './discovery/youtube-api.js';
import { logTikwmPrimaryStatus } from './discovery/tikwm.js';
import { createTikTokPool } from './tiktok-pool.js';
import { PLATFORM_ORDER, PENDING_PLATFORM_ORDER, filterPlatformOrder } from './claim-rotation.js';
import { InstagramBrowserManager, buildInstagramLaunchOptions, redactInstagramProxyCredentials, runInstagramJobWithRetries } from './instagram-browser.js';
import { acquireWorkerTab, releaseWorkerTab } from './browser-tabs.js';
import { markSyncStatus, upsertReelsAndMarkSynced } from './jobs.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Graceful shutdown (Sonar S2189): the daemon loop used to be
// `while (true)` with no exit condition. It now runs until a SIGTERM
// or SIGINT asks it to stop (PM2 sends SIGINT on restart), and the
// 60s idle wait is interruptible in 1s steps so shutdown is prompt
// instead of waiting out a full minute. jobsProcessed is still reset
// in launchOrRestartBrowser on a session restart, as before.
let shutdownRequested = false;
process.once('SIGTERM', () => {
  console.log('🛑 SIGTERM received, shutting down after the current job...');
  shutdownRequested = true;
});
process.once('SIGINT', () => {
  console.log('🛑 SIGINT received, shutting down after the current job...');
  shutdownRequested = true;
});
async function interruptibleSleep(ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (shutdownRequested) return;
    await sleep(Math.min(1000, deadline - Date.now()));
  }
}

function cleanSourceUsername(sourcePlatform, sourceUsername) {
  if (!sourceUsername) return '';
  
  let cleaned = sourceUsername.trim();
  
  // Handle leading @ if it exists (e.g. @https://... or @username)
  if (cleaned.startsWith('@')) {
    cleaned = cleaned.substring(1).trim();
  }
  
  // Clean internal whitespaces if it's not a URL
  const isUrl = cleaned.includes('http') || cleaned.includes('.');
  if (!isUrl) {
    cleaned = cleaned.replace(/\s/g, '');
  }

  try {
    // If it looks like a URL or has domain components, try to parse it
    if (isUrl) {
      const urlString = cleaned.startsWith('http') ? cleaned : 'https://' + cleaned;
      const url = new URL(urlString);
      
      if (sourcePlatform === 'facebook') {
        if (url.searchParams.has('id')) {
          return url.searchParams.get('id') || '';
        }
        let pathParts = url.pathname.split('/').filter(Boolean);
        if (pathParts.length > 1 && ['people', 'pages', 'groups', 'profile'].includes(pathParts[0].toLowerCase())) {
          pathParts.shift();
        }
        if (pathParts[0]) {
          return pathParts[0];
        }
      } else if (sourcePlatform === 'instagram') {
        let pathParts = url.pathname.split('/').filter(Boolean);
        if (pathParts[0]) {
          return pathParts[0];
        }
      } else if (sourcePlatform === 'tiktok') {
        let pathParts = url.pathname.split('/').filter(Boolean);
        if (pathParts[0]) {
          return pathParts[0].replace(/^@+/, '');
        }
      } else if (sourcePlatform === 'youtube') {
        let pathParts = url.pathname.split('/').filter(Boolean);
        if (pathParts.length > 1 && ['c', 'channel', 'user'].includes(pathParts[0].toLowerCase())) {
          pathParts.shift();
        }
        if (pathParts[0]) {
          return pathParts[0].replace(/^@+/, '');
        }
      }
    }
  } catch (e) {
    // Fall back to text parsing if URL parsing fails
  }

  // Text-based fallback (e.g. "username/shorts" or "@username")
  const slashParts = cleaned.split('/');
  const firstSegment = slashParts[0] || cleaned;
  
  return firstSegment.replace(/\s/g, '').replace(/^@+/, '');
}


// Browser platforms only. YouTube discovery runs through the official
// Data API (spec 154) and never touches the browser, so it has no login
// or scrape handler here — but it stays in the claim rotation below.
const PLATFORM_HANDLERS = {
  instagram: {
    login: loginToInstagram,
    scrape: scrapeInstagramProfile,
  },
  tiktok: {
    login: loginToTikTok,
    scrape: scrapeTikTokProfile,
  },
  facebook: {
    // No login handler: Facebook discovery runs in the shared
    // logged-in browser (spec scraper-fb-loggedin-route) — the
    // session lives in the persistent profile, so there is no
    // startup login prompt for Facebook.
    scrape: scrapeFacebookProfile,
  },
};

const CLAIM_RPC = {
  pending: 'get_next_pending_adu_config',
  browser_pending: 'get_next_browser_pending_adu_config',
};

async function applyDetectionHardening(page) {
  await page.setUserAgent(BROWSER_CONFIG.USER_AGENT);
  await page.setExtraHTTPHeaders({
    'Accept-Language': 'en-US,en;q=0.9',
  });

  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => false });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
    Object.defineProperty(navigator, 'platform', { get: () => 'Linux x86_64' });
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });
    Object.defineProperty(navigator, 'deviceMemory', { get: () => 8 });
  });
}

// Park a YouTube source after a quota error (spec 156): it retries
// automatically after the next midnight Pacific reset, instead of
// sitting in 'error' until someone re-enables it.
async function markQuotaParked(configId, retryAtIso) {
  const { error } = await supabase
    .from('adu_configs')
    .update({ sync_status: 'quota_parked', quota_retry_at: retryAtIso })
    .eq('id', configId);
  if (error) {
    throw error;
  }
}

async function claimNextJob(claimSource, platformRotationStart, platformOrder = PLATFORM_ORDER) {
  const orderedPlatforms = platformOrder.map((_, idx) => (
    platformOrder[(platformRotationStart + idx) % platformOrder.length]
  ));

  const rpcName = CLAIM_RPC[claimSource];

  for (const platform of orderedPlatforms) {
    const { data: pages, error } = await supabase.rpc(rpcName, { p_platform: platform });

    if (error) {
      console.error(`❌ RPC Error [${claimSource}/${platform}]:`, error);
      continue;
    }

    if (pages && pages.length > 0) {
      return { job: pages[0], platform, claimSource };
    }
  }

  return null;
}

async function scrapeWithBrowser(page, platform, sourceUsername) {
  // Every platform EXCEPT Instagram runs in the shared headed
  // Puppeteer page, Facebook included since spec
  // scraper-fb-loggedin-route: its session lives in the persistent
  // profile, and the route fails loudly when the session is dead
  // instead of discovering logged-out. Instagram has its own
  // browser (processInstagramJob below) and never reaches this
  // function.
  const handlers = PLATFORM_HANDLERS[platform];
  if (!handlers) {
    throw new Error(`Unsupported platform: ${platform}`);
  }

  const scrapedData = await handlers.scrape(page, sourceUsername);
  if (!scrapedData?.uniqueLinks?.length) {
    return null;
  }

  return scrapedData.uniqueLinks;
}

// Instagram discovery (spec scraper-ig-residential-proxies): runs in
// the dedicated Instagram browser behind the single residential
// proxy — never the shared browser, never direct, never the rotating
// proxy. A proxy failure retries on the SAME proxy (up to 3 attempts
// with a short backoff); any other failure throws at once. Throws on
// failure — it never marks status itself; the main loop's catch marks
// the config error, exactly like the shared-browser path.
async function processInstagramJob(job, instagramBrowserManager, instagramProxy) {
  if (!instagramProxy.ok) {
    throw new Error(`Instagram proxy pool unusable: ${instagramProxy.reason} — refusing to run Instagram direct or on the rotating proxy.`);
  }
  const proxy = instagramProxy.proxy;
  const safeUser = String(job.source_username || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 128);

  const ids = await runInstagramJobWithRetries(async () => {
    const igBrowser = await instagramBrowserManager.getBrowser();
    const page = await acquireWorkerTab(igBrowser);
    if (!page) {
      throw new Error(`could not acquire a worker tab for ${job.source_username}: Instagram browser unreachable`);
    }
    try {
      await applyDetectionHardening(page);
      // Proxy auth for this page only — the credentials are never
      // logged anywhere on this path.
      await page.authenticate({ username: proxy.username, password: proxy.password });
      const scrapedData = await scrapeInstagramProfile(page, job.source_username, { proxy });
      return scrapedData?.uniqueLinks?.length ? scrapedData.uniqueLinks : null;
    } finally {
      await releaseWorkerTab(page);
    }
  });

  // A completed attempt counts toward the IG browser's 500-job
  // session limit (same discipline as the shared browser).
  instagramBrowserManager.noteJobCompleted();

  if (ids?.length) {
    console.log(`✅ Instagram browser scraped ${ids.length} item(s).`);
    await upsertReelsAndMarkSynced(job, 'instagram', ids);
    console.log(`💾 Synced ${job.source_username} (Instagram browser).`);
    return;
  }

  console.warn(`⚠️ No items found for ${job.source_username} (Instagram browser).`);
  throw new Error(`Instagram discovery found no reels for ${safeUser}`);
}

async function runYtdlpDiscovery(platform, sourceUsername) {
  return discoverReelIdsWithYtdlp(
    platform,
    sourceUsername,
    SCRAPER_CONFIG.MAX_REELS_PER_PLATFORM,
  );
}

// YouTube discovery through the official Data API (spec 154): no
// browser, no login. The claim RPC returns only id/source_username/
// source_platform, so the cached channel ID is read here (one row by
// id). Any failure marks the config 'error' — YouTube never queues a
// browser fallback, for any failure.
async function processYoutubeJob(job) {
  const safeUser = String(job.source_username || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 128);
  const { data: configRow, error: configError } = await supabase
    .from('adu_configs')
    .select('youtube_channel_id')
    .eq('id', job.id)
    .single();
  if (configError) {
    throw new Error(`Failed to read cached YouTube channel for ${safeUser}: ${configError.message}`);
  }
  const cachedChannelId = configRow?.youtube_channel_id || null;
  const result = await discoverYoutubeShorts({
    sourceUsername: job.source_username,
    cachedChannelId,
    maxCount: SCRAPER_CONFIG.MAX_REELS_PER_PLATFORM,
    onChannelResolved: async (channelId) => {
      const { error: cacheError } = await supabase
        .from('adu_configs')
        .update({ youtube_channel_id: channelId })
        .eq('id', job.id);
      if (cacheError) {
        throw new Error(`Failed to cache YouTube channel for ${safeUser}: ${cacheError.message}`);
      }
    },
  });
  if (!result.ok) {
    if (result.quotaExceeded) {
      const retryAt = quotaParkRetryAt(true);
      console.error(
        `⏸️ YouTube Data API quota exhausted for ${safeUser} — parking until ${retryAt}, no browser fallback`,
      );
      await markQuotaParked(job.id, retryAt);
      return;
    }
    console.error(
      `❌ YouTube Data API discovery failed for ${safeUser} (${result.reason})`,
    );
    await markSyncStatus(job.id, 'error');
    return;
  }
  console.log(
    `✅ YouTube Data API discovered ${result.ids.length} Short(s) for ${safeUser} (${result.quotaUnits} quota units${result.resolvedFromCache ? ', cached channel' : ''}).`,
  );
  await upsertReelsAndMarkSynced(job, 'youtube', result.ids);
  console.log(`💾 Synced ${safeUser} (YouTube Data API).`);
}

async function processJob(page, job, platform, claimSource) {
  const cleanUsername = cleanSourceUsername(platform, job.source_username);
  if (cleanUsername !== job.source_username) {
    console.log(`🧹 Normalizing legacy source_username in database: "${job.source_username}" -> "${cleanUsername}"`);
    const { error: updateError } = await supabase
      .from('adu_configs')
      .update({ source_username: cleanUsername })
      .eq('id', job.id);
    if (updateError) {
      console.error(`❌ Failed to update normalized source_username:`, updateError);
    }
    job.source_username = cleanUsername;
  }

  const label = `[${claimSource} → ${platform}] ${job.source_username}`;
  console.log(`🎬 Processing ${label}`);

  // YouTube discovery runs through the official Data API (spec 154),
  // for pending and browser_pending claims alike.
  if (platform === 'youtube') {
    await processYoutubeJob(job);
    return;
  }

  if (claimSource === 'browser_pending') {
    const browserIds = await scrapeWithBrowser(page, platform, job.source_username);
    if (browserIds?.length) {
      console.log(`✅ Browser scraped ${browserIds.length} item(s).`);
      await upsertReelsAndMarkSynced(job, platform, browserIds);
      console.log(`💾 Synced ${job.source_username} (browser fallback).`);
      return;
    }

    console.warn(`⚠️ Browser fallback found no items for ${job.source_username}.`);
    await markSyncStatus(job.id, 'error');
    return;
  }

  // claimSource === 'pending'
  if (supportsYtdlpDiscovery(platform)) {
    const ytdlpResult = await runYtdlpDiscovery(platform, job.source_username);

    if (ytdlpResult.ok) {
      await upsertReelsAndMarkSynced(job, platform, ytdlpResult.ids);
      console.log(`💾 Synced ${job.source_username} (yt-dlp).`);
      return;
    }

    if (platform === 'tiktok') {
      console.warn(
        `⚠️ TikTok discovery failed for ${job.source_username} (${ytdlpResult.reason}); marking as error.`,
      );
      await markSyncStatus(job.id, 'error');
    } else {
      console.warn(
        `⚠️ yt-dlp discovery failed for ${job.source_username} (${ytdlpResult.reason}); queueing browser fallback.`,
      );
      await markSyncStatus(job.id, 'browser_pending');
    }
    return;
  }

  const browserIds = await scrapeWithBrowser(page, platform, job.source_username);
  if (browserIds?.length) {
    console.log(`✅ Browser scraped ${browserIds.length} item(s).`);
    await upsertReelsAndMarkSynced(job, platform, browserIds);
    console.log(`💾 Synced ${job.source_username} (browser).`);
    return;
  }

  console.warn(`⚠️ No items found for ${job.source_username}.`);
  await markSyncStatus(job.id, 'error');
}

// TikTok pool claim (spec scraper-tikwm-first-concurrency §3): the
// SAME RPC as the main loop, scoped to p_platform='tiktok'
// (FOR UPDATE SKIP LOCKED) — no RPC change, no migration.
async function claimTikTokPendingJob() {
  const { data: pages, error } = await supabase.rpc('get_next_pending_adu_config', { p_platform: 'tiktok' });

  if (error) {
    console.error('❌ RPC Error [pending/tiktok] (pool):', error);
    throw error;
  }

  if (pages && pages.length > 0) {
    return { job: pages[0], platform: 'tiktok' };
  }

  return null;
}

// TikTok pool processor: the TikTok `pending` branch of processJob.
// page is null — that branch never uses the browser (TikWM-first
// discovery → upsert + synced, or mark error). A throw (a DB failure
// inside the upsert/mark step) marks the config error, mirroring the
// main loop's catch for a TikTok pending job. The pool never
// increments jobsProcessed (the 500-job browser restart counter).
async function processTikTokPendingJob(job) {
  try {
    await processJob(null, job, 'tiktok', 'pending');
  } catch (err) {
    console.error(`❌ Error processing TikTok pool job ${job.source_username}:`, err);
    try {
      await markSyncStatus(job.id, 'error');
    } catch (markErr) {
      console.error('❌ Failed to mark error after pool failure:', markErr);
    }
  }
}

async function main() {
  console.log('🚀 Starting Multi-Platform Scraper Orchestrator (yt-dlp + browser)...');

  // Platform filter (spec 264): this process claims only the enabled
  // platforms. An all-unknown SCRAPER_PLATFORMS value exits 1 here,
  // before any browser launch or claim — never silently idle.
  if (SCRAPER_PLATFORMS.length === 0) {
    console.error('❌ SCRAPER_PLATFORMS parsed to zero known platforms — refusing to start. Check the value (instagram, tiktok, youtube, facebook).');
    process.exit(1);
  }
  const platformOrder = filterPlatformOrder(PLATFORM_ORDER, SCRAPER_PLATFORMS);
  const pendingPlatformOrder = filterPlatformOrder(PENDING_PLATFORM_ORDER, SCRAPER_PLATFORMS);
  console.log(`🎯 Platforms enabled: ${SCRAPER_PLATFORMS.join(', ')}`);

  // Instagram discovery runs in its own headed Puppeteer browser
  // behind ONE residential proxy — the first entry of
  // INSTAGRAM_PROXIES (spec scraper-ig-residential-proxies). A bad
  // pool is logged loudly here but NEVER takes down the scraper:
  // other platforms keep running, and an Instagram job attempted
  // with a bad pool fails loud with a clear reason instead of
  // falling back to direct or to the rotating proxy. Only the proxy
  // host is named — never credentials.
  if (INSTAGRAM_PROXY.ok) {
    console.log(`🌐 Instagram discovery via residential proxy ${INSTAGRAM_PROXY.proxy.host} (first pool entry only — no rotation, no fallback).`);
  } else {
    console.error(`❌ Instagram proxy pool unusable: ${INSTAGRAM_PROXY.reason} — Instagram jobs will fail; other platforms are unaffected.`);
  }

  // ONE loud ERROR when TIKWMAPI_KEYS_SCRAPER is unset (TikWM
  // PRIMARY disabled, backup-only TikTok discovery); the scraper
  // keeps running either way. Only when TikTok is enabled (spec 264).
  if (SCRAPER_PLATFORMS.includes('tiktok')) {
    logTikwmPrimaryStatus();
  }

  let browser = null;
  let jobsProcessed = 0;
  const maxJobsPerSession = 500;
  let nextPlatformIndex = 0;

  // Dedicated Instagram browser (spec scraper-ig-residential-proxies):
  // launched lazily on the first Instagram job and kept alive across
  // jobs — never relaunched per job, restarted on death / after 500
  // jobs, same discipline as the shared browser. Its session lives in
  // its own profile dir, so it survives restarts. The launch throws
  // loud when the proxy pool is bad — an Instagram job then fails
  // loud instead of running direct or on the rotating proxy.
  const instagramBrowserManager = new InstagramBrowserManager({
    launch: async () => {
      if (!INSTAGRAM_PROXY.ok) {
        throw new Error(`Instagram proxy pool unusable: ${INSTAGRAM_PROXY.reason} — refusing to run Instagram direct or on the rotating proxy.`);
      }
      console.log(`🌏 Launching Instagram browser via residential proxy ${INSTAGRAM_PROXY.proxy.host}...`);
      return puppeteer.launch(buildInstagramLaunchOptions({
        userDataDir: BROWSER_CONFIG.IG_USER_DATA_DIR,
        proxy: INSTAGRAM_PROXY.proxy,
        executablePath: BROWSER_CONFIG.EXECUTABLE_PATH,
      }));
    },
  });

  async function verifyDatabaseConnection() {
    console.log('🩺 Checking database connection...');
    const { error } = await supabase.from('adu_configs').select('id').limit(1);
    if (error) {
      throw new Error(`Database connection check failed: ${error.message}`);
    }
    console.log('✅ Database connection is healthy.');
  }

  async function launchOrRestartBrowser() {
    if (browser) {
      console.log('♻️  Closing old browser instance...');
      await browser.close();
    }
    console.log('🌏 Launching new browser instance...');
    const launchOptions = {
      headless: false,
      defaultViewport: null,
      userDataDir: BROWSER_CONFIG.USER_DATA_DIR,
      ignoreDefaultArgs: ['--enable-automation'],
      args: [
        '--start-maximized',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-blink-features=AutomationControlled',
        '--disable-features=IsolateOrigins,site-per-process',
        '--lang=en-US,en',
      ],
    };

    if (BROWSER_CONFIG.EXECUTABLE_PATH) {
      console.log(`🧭 Using custom browser binary: ${BROWSER_CONFIG.EXECUTABLE_PATH}`);
      launchOptions.executablePath = BROWSER_CONFIG.EXECUTABLE_PATH;
    }

    if (BROWSER_CONFIG.PROFILE_DIRECTORY) {
      console.log(`👤 Using browser profile directory: ${BROWSER_CONFIG.PROFILE_DIRECTORY}`);
      launchOptions.args.push(`--profile-directory=${BROWSER_CONFIG.PROFILE_DIRECTORY}`);
    }

    browser = await puppeteer.launch(launchOptions);

    // No persistent page is kept: every browser job — including a
    // startup login prompt — opens a fresh worker tab through
    // acquireWorkerTab, which keeps the blank anchor tab and closes
    // strays (see browser-tabs.js).
    try {
      if (LOGIN_CONFIG.SKIP_STARTUP_LOGINS) {
        console.log('⏭️  SKIP_STARTUP_LOGINS=true, skipping manual login prompts for all platforms.');
      } else {
        // Spec 264: only prompt a login for a platform this process
        // actually scrapes — a facebook/instagram run never asks
        // anyone to log in to TikTok.
        for (const [platform, handlers] of Object.entries(PLATFORM_HANDLERS).filter(([p]) => SCRAPER_PLATFORMS.includes(p))) {
          // Instagram has its own browser (spec
          // scraper-ig-residential-proxies): its login happens there,
          // not in the shared browser — the owner logs in again
          // himself after deploy. Never open the Instagram login in
          // the shared profile.
          if (platform === 'instagram') {
            console.log('⏭️ Skipping Instagram startup login — it uses the dedicated Instagram browser (owner logs in after deploy).');
            continue;
          }
          // Platforms with no login handler (Facebook: its session
          // lives in the persistent profile; YouTube: Data API) are
          // skipped — no prompt, no page.
          if (typeof handlers.login !== 'function') {
            console.log(`⏭️ Skipping manual login for ${platform} (no startup login).`);
            continue;
          }
          const loginPage = await acquireWorkerTab(browser);
          if (!loginPage) {
            console.error(`❌ Could not open a tab for the ${platform} login step — skipping it; the session must already be in the profile.`);
            continue;
          }
          try {
            await applyDetectionHardening(loginPage);
            await handlers.login(loginPage);

            const readline = (await import('readline')).createInterface({
              input: process.stdin,
              output: process.stdout,
            });

            await new Promise((resolve) => {
              readline.question(`👉 Press Enter AFTER you have successfully logged in to ${platform}...`, () => {
                readline.close();
                resolve();
              });
            });

            console.log(`✅ ${platform} login step completed.`);
          } finally {
            await releaseWorkerTab(loginPage);
          }
        }
      }

      console.log(`🗂️ Session profile path: ${BROWSER_CONFIG.USER_DATA_DIR}`);
      console.log('✅ Proceeding after manual login checks for all platforms.');
    } catch (e) {
      console.error('❌ Initial platform login setup failed:', e);
    }

    jobsProcessed = 0;
  }

  try {
    await verifyDatabaseConnection();
  } catch (error) {
    console.error('❌ Startup aborted:', error);
    process.exit(1);
  }

  await launchOrRestartBrowser();

  // TikTok worker pool (spec scraper-tikwm-first-concurrency §3):
  // N parallel workers own TikTok `pending` claims. Pool jobs never
  // touch the browser page or the 500-job restart counter.
  // Spec 264: the pool never starts when tiktok is excluded — it
  // owns TikTok `pending` claims, so starting it would claim jobs
  // this process must not touch.
  const tikTokEnabled = SCRAPER_PLATFORMS.includes('tiktok');
  let tikTokPool = null;
  let tikTokPoolDone = Promise.resolve();
  if (tikTokEnabled) {
    const tikTokConcurrency = SCRAPER_CONFIG.TIKTOK_CONCURRENCY;
    console.log(
      `🎵 TikTok pool: ${tikTokConcurrency} parallel worker(s) for TikTok pending jobs (main loop pending rotation excludes tiktok).`,
    );
    tikTokPool = createTikTokPool({
      concurrency: tikTokConcurrency,
      claimTikTokJob: claimTikTokPendingJob,
      processTikTokJob: processTikTokPendingJob,
      sleep: interruptibleSleep,
      isShutdown: () => shutdownRequested,
    });
    tikTokPoolDone = tikTokPool.start();
  } else {
    console.log('⏭️ TikTok excluded by SCRAPER_PLATFORMS — TikTok pool not started.');
  }

  while (!shutdownRequested) {
    if (jobsProcessed >= maxJobsPerSession) {
      console.log('🚀 Reached session limit. Restarting browser...');
      await launchOrRestartBrowser();
    }

    // Quota-parked YouTube sources (spec 156): re-queue the ones whose
    // retry time passed. A failure here is logged loudly and retried
    // next iteration — it must not kill the daemon and strand every
    // other platform's work. Only when YouTube is enabled (spec 264):
    // re-queuing YouTube sources a process will never claim would
    // just move them out of quota_parked for no one.
    if (SCRAPER_PLATFORMS.includes('youtube')) {
      try {
        const requeued = await requeueDueQuotaParkedConfigs(supabase);
        if (requeued > 0) {
          console.log(`🔄 Re-queued ${requeued} YouTube source(s) after the daily limit reset.`);
        }
      } catch (requeueError) {
        console.error('❌ Failed to re-queue parked YouTube sources:', requeueError);
      }
    }

    console.log('\n--------------------------------------------------');
    console.log('🔄 Checking for next scrape job (pending, then browser_pending)...');

    const rotationStart = nextPlatformIndex;
    nextPlatformIndex = (nextPlatformIndex + 1) % platformOrder.length;

    let selection =
      (await claimNextJob('pending', rotationStart, pendingPlatformOrder)) ||
      (await claimNextJob('browser_pending', rotationStart, platformOrder));

    if (!selection) {
      console.log('✅ No pending or browser_pending pages. Waiting 60s...');
      await interruptibleSleep(60000);
      continue;
    }

    const { job, platform, claimSource } = selection;

    // Instagram jobs run in the dedicated Instagram browser
    // (processInstagramJob), never in the shared browser — the
    // shared browser never sees an Instagram job. Browser jobs run
    // in a worker tab, closed when the job ends (or blanked for
    // reuse if the close fails — browser-tabs.js: blank anchor +
    // one worker tab, at most; extra tabs are reclaimed, jobs are
    // never skipped because of tabs).
    // YouTube (Data API) and TikTok pending jobs (yt-dlp, on the pool)
    // never touch the browser, so they get no tab at all.
    const needsBrowser =
      platform !== 'youtube' && !(claimSource === 'pending' && supportsYtdlpDiscovery(platform));
    let workerPage = null;
    try {
      if (platform === 'instagram') {
        await processInstagramJob(job, instagramBrowserManager, INSTAGRAM_PROXY);
      } else {
        if (needsBrowser) {
          // acquireWorkerTab returns null only when the browser itself
          // is unreachable — never because of tab count. Failing loud
          // here lets the catch below mark the config error, exactly
          // like any other job failure.
          workerPage = await acquireWorkerTab(browser);
          if (!workerPage) {
            throw new Error(`could not acquire a worker tab for ${job.source_username}: browser unreachable`);
          }
          await applyDetectionHardening(workerPage);
        }
        await processJob(workerPage, job, platform, claimSource);
        jobsProcessed += 1;
      }
    } catch (err) {
      // Instagram errors are logged redacted: the error can carry
      // proxy text, and proxy credentials must never reach a log line.
      const detail = platform === 'instagram'
        ? redactInstagramProxyCredentials(err?.stack || err, INSTAGRAM_PROXY.ok ? INSTAGRAM_PROXY.proxy : null)
        : err;
      console.error(`❌ Error processing ${job.source_username}:`, detail);

      if (claimSource === 'pending' && supportsYtdlpDiscovery(platform) && platform !== 'tiktok') {
        try {
          await markSyncStatus(job.id, 'browser_pending');
        } catch (markErr) {
          console.error('❌ Failed to mark browser_pending after error:', markErr);
        }
      } else {
        try {
          await markSyncStatus(job.id, 'error');
        } catch (markErr) {
          console.error('❌ Failed to mark error after failure:', markErr);
        }
      }

      await sleep(5000);
    } finally {
      // The worker tab is closed when the job ends, success or
      // failure — the next job gets a fresh one.
      if (workerPage) {
        await releaseWorkerTab(workerPage);
      }
    }
  }

  // Shutdown: stop the pool claiming and let in-flight jobs finish
  // their upsert/mark step before the process exits, so no claimed
  // config is stranded in `processing` on a fast shutdown.
  // Spec 264: no pool exists when tiktok is excluded.
  if (tikTokPool) {
    tikTokPool.stop();
  }
  await tikTokPoolDone;
}

// Awaited with a rejection handler (Sonar S9383): an unhandled
// rejection here used to be silently dropped by the runtime.
main().catch((error) => {
  console.error('❌ Scraper daemon failed:', error);
  process.exit(1);
});
