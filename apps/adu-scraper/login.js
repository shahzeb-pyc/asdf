// First-run manual login helper for the ADU scraper (spec 264).
//
// The scraper itself never logs in: Facebook discovery runs in the
// shared logged-in browser (its session lives in the persistent
// profile), and Instagram discovery runs in its own browser behind
// the residential proxy (its session lives in its own profile).
// Run once per profile, before the first scrape:
//
//   node login.js facebook   — opens facebook.com in the shared browser
//   node login.js instagram  — opens instagram.com in the Instagram browser
//
// Log in by hand in the window, then press Enter in this console.
// The session is saved in the profile and later runs reuse it.
// Nothing here enters credentials — the human types them.
//
// Usage on the PC package: double-click "Login to Facebook" /
// "Login to Instagram". Usage on the server: same commands, over the
// remote screen.
import puppeteer from 'puppeteer';
import { BROWSER_CONFIG, INSTAGRAM_PROXY } from './config.js';
import { buildInstagramLaunchOptions } from './instagram-browser.js';

const LOGIN_URLS = {
  facebook: 'https://www.facebook.com/',
  instagram: 'https://www.instagram.com/',
};

function printUsage() {
  console.log('Usage: node login.js <facebook|instagram>');
  console.log('  facebook  — log in to Facebook in the shared browser profile');
  console.log('  instagram — log in to Instagram in the dedicated Instagram browser (via the residential proxy)');
}

function waitForEnter(prompt) {
  return import('readline').then(({ createInterface }) => {
    const readline = createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((resolve) => {
      readline.question(prompt, () => {
        readline.close();
        resolve();
      });
    });
  });
}

async function loginFacebook() {
  console.log('🌏 Opening Facebook in the shared browser...');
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
    launchOptions.executablePath = BROWSER_CONFIG.EXECUTABLE_PATH;
  }
  if (BROWSER_CONFIG.PROFILE_DIRECTORY) {
    launchOptions.args.push(`--profile-directory=${BROWSER_CONFIG.PROFILE_DIRECTORY}`);
  }
  const browser = await puppeteer.launch(launchOptions);
  const page = await browser.newPage();
  await page.goto(LOGIN_URLS.facebook, { waitUntil: 'networkidle2' });
  console.log('👉 Log in to Facebook in the browser window, then press Enter here.');
  await waitForEnter('Press Enter AFTER you have logged in to Facebook... ');
  await browser.close();
  console.log('✅ Facebook login step done — the session is saved in the profile.');
}

async function loginInstagram() {
  // Same fail-loud rule as the scraper: a bad proxy pool means no
  // Instagram browser at all, never a direct run.
  if (!INSTAGRAM_PROXY.ok) {
    console.error(`❌ Instagram proxy pool unusable: ${INSTAGRAM_PROXY.reason} — cannot open the Instagram login browser.`);
    process.exit(1);
  }
  const proxy = INSTAGRAM_PROXY.proxy;
  console.log(`🌏 Opening Instagram in its own browser via residential proxy ${proxy.host}...`);
  const browser = await puppeteer.launch(buildInstagramLaunchOptions({
    userDataDir: BROWSER_CONFIG.IG_USER_DATA_DIR,
    proxy,
    executablePath: BROWSER_CONFIG.EXECUTABLE_PATH,
  }));
  const page = await browser.newPage();
  // Proxy auth for this page only — the credentials are never logged.
  await page.authenticate({ username: proxy.username, password: proxy.password });
  await page.goto(LOGIN_URLS.instagram, { waitUntil: 'networkidle2' });
  console.log('👉 Log in to Instagram in the browser window, then press Enter here.');
  await waitForEnter('Press Enter AFTER you have logged in to Instagram... ');
  await browser.close();
  console.log('✅ Instagram login step done — the session is saved in the profile.');
}

async function main() {
  const platform = String(process.argv[2] || '').trim().toLowerCase();
  if (platform === 'facebook') {
    await loginFacebook();
    return;
  }
  if (platform === 'instagram') {
    await loginInstagram();
    return;
  }
  printUsage();
  process.exit(1);
}

main().catch((error) => {
  console.error('❌ Login step failed:', error);
  process.exit(1);
});
