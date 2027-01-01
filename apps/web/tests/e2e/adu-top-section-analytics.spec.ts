/**
 * ADU hub top section remake, Analytics style (spec 283).
 *
 * The top of the hub — header, Overview hero, filters, status tabs,
 * pagination — is rebuilt on the Analytics idiom: big bold title with
 * no subtitle, a ring plan pill beside Add Page, an open
 * border-divided four-stat Overview row, pill filters with a grouped
 * status menu, status tabs sharing the filter row at its right end
 * (spec 292; previously their own row below the filters), and a
 * centered pagination row at the bottom.
 *
 * Hermetic, per the spec 137-A3 pattern: the shared fixture boundary
 * serves the layout, and the ADU hub list route registered below —
 * after the shared fixtures, so it takes precedence — serves three
 * configs plus the five-field stats. The entitlement route serves a
 * paid cap (2,932 / 5,000) so the ring pill renders. No live
 * network, no real backend. The production build itself (routing,
 * middleware session verification, tenant layout, components) runs
 * for real.
 *
 * Every claim is measured with computed layout, not asserted from
 * markup: font sizes against the tokens, the hero row's four cells
 * sharing one top at both viewports, control heights, the tabs
 * sharing the filter row at desktop (and wrapping below it on
 * phones) right-aligned, the pagination row's centre against the
 * viewport centre.
 */
import { test, expect } from '@playwright/test';
import { createFixtureState, installApiFixtures } from './fixtures/api';
import { SESSION_COOKIE, TENANT } from './fixtures/tenant';

const CONFIGS = [
  {
    id: 'cfg-1',
    destinationId: 'dest-1',
    destinationName: 'Ellie Blossom',
    destinationExternalId: '432724216597352',
    destinationAvatarUrl: null,
    sourcePlatform: 'tiktok',
    sourceUsername: 'sdf',
    sourceIdentity: '@sdf',
    sourceLink: 'https://www.tiktok.com/@sdf',
    destinationStatus: 'active',
    accountName: 'Shahzeb Malik',
    status: 'active',
    displayStatus: 'Active posting',
    timezone: 'Asia/Karachi',
    followersCount: 150,
    followersGained: 150,
    followersUpdatedAt: null,
    createdAt: '2026-11-02T10:00:00.000Z',
    postedCount: 12,
    pendingCount: 5,
    failedCount: 2,
    postedToday: 0,
    pendingToday: 1,
    failedToday: 0,
    postsPerDay: 1,
  },
  {
    id: 'cfg-2',
    destinationId: 'dest-2',
    destinationName: 'Basit khan',
    destinationExternalId: '100000000000002',
    destinationAvatarUrl: null,
    sourcePlatform: 'tiktok',
    sourceUsername: 'dreamingartsus',
    sourceIdentity: '@dreamingartsus.com',
    sourceLink: 'https://www.tiktok.com/@dreamingartsus',
    destinationStatus: 'active',
    accountName: 'Luna Olive',
    status: 'active',
    displayStatus: 'Active posting',
    timezone: 'Asia/Karachi',
    followersCount: 2,
    followersGained: 2,
    followersUpdatedAt: null,
    createdAt: '2026-11-08T10:00:00.000Z',
    postedCount: 1,
    pendingCount: 998,
    failedCount: 2,
    postedToday: 0,
    pendingToday: 4,
    failedToday: 0,
    postsPerDay: 1,
  },
  {
    id: 'cfg-3',
    destinationId: 'dest-3',
    destinationName: 'Amira Shah',
    destinationExternalId: '100000000000003',
    destinationAvatarUrl: null,
    sourcePlatform: 'tiktok',
    sourceUsername: 'amira',
    sourceIdentity: '@amira',
    sourceLink: 'https://www.tiktok.com/@amira',
    destinationStatus: 'paused',
    accountName: 'Shahzeb Malik',
    status: 'paused',
    displayStatus: 'Paused',
    timezone: 'Asia/Karachi',
    followersCount: 80,
    followersGained: 80,
    followersUpdatedAt: null,
    createdAt: '2026-11-05T10:00:00.000Z',
    postedCount: 128,
    pendingCount: 42,
    failedCount: 9,
    postedToday: 3,
    pendingToday: 0,
    failedToday: 1,
    postsPerDay: 1,
  },
  {
    // Spec 294: the error card — its destination is in error and its
    // displayStatus carries the specific reason, never bare "Error"
    // (the owner's screenshot: Fable Thrive showed bare "Error"
    // while its siblings showed "Invalid token").
    id: 'cfg-4',
    destinationId: 'dest-4',
    destinationName: 'Fable Thrive',
    destinationExternalId: '100000000000004',
    destinationAvatarUrl: null,
    sourcePlatform: 'tiktok',
    sourceUsername: 'fable',
    sourceIdentity: '@fable',
    sourceLink: 'https://www.tiktok.com/@fable',
    destinationStatus: 'error',
    accountName: 'Shahzeb Malik',
    status: 'invalid_token',
    displayStatus: 'Invalid token',
    timezone: 'Asia/Karachi',
    followersCount: 0,
    followersGained: 0,
    followersUpdatedAt: null,
    createdAt: '2026-11-09T10:00:00.000Z',
    postedCount: 3,
    pendingCount: 0,
    failedCount: 1,
    postedToday: 0,
    pendingToday: 0,
    failedToday: 0,
    postsPerDay: 1,
  },
];

const PAID_ENTITLEMENT = {
  plan: 'paid',
  active: true,
  counts: { facebook: 5000, instagram: 0, threads: 0, x: 0, tiktok: 0, youtube: 0 },
  usage: { facebook: 2932, instagram: 0, threads: 0, x: 0, tiktok: 0, youtube: 0 },
  periodEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
  periodStartsAt: '2026-12-01T00:00:00.000Z',
  canPost: true,
  readOnly: false,
  reason: null,
  hasPriorPeriod: true,
};

const ERROR_CONFIG_STATUSES = [
  'fb_verification_required',
  'fb_rate_limited',
  'page_not_accessible',
  'invalid_token',
  'invalid_username',
  'creator_suspended',
  '2fa_required_on_BM',
  'check_developer_app',
  'account_suspended',
  'missing_page_access',
  'missing_permission',
];

/** Fixture-side status filter, mirroring the server's reading of the filter labels. */
function statusMatches(configStatus: string, filter: string): boolean {
  if (filter === 'All Statuses') return true;
  if (filter === 'Error') return ERROR_CONFIG_STATUSES.includes(configStatus);
  const map: Record<string, string> = {
    Active: 'active',
    Paused: 'paused',
    Completed: 'completed',
    'Invalid Token': 'invalid_token',
  };
  return map[filter] === configStatus;
}

/** Serves the ADU hub list + stats endpoints and the paid entitlement for this spec. */
async function installAduHubFixtures(page: import('@playwright/test').Page) {
  await page.route(
    (url) => url.pathname === `/api/tenant/${TENANT.subdomain}/auto-download-upload`,
    (route) => {
      // Spec 296: the stub behaves like the real server — a filtered
      // call (search text or a non-default status) returns the
      // FILTERED numbers and the filtered list, not the workspace
      // numbers. The client must therefore ask for stats unfiltered
      // (empty search, 'All Statuses') for the Overview to stay
      // global; if it ever passes the live filters again, the
      // Overview numbers visibly change and the stable-numbers
      // assertions below fail.
      const params = new URL(route.request().url()).searchParams;
      const q = (params.get('q') ?? '').trim().toLowerCase();
      const status = params.get('status') ?? 'All Statuses';
      const filtered = q !== '' || status !== 'All Statuses';
      const configs = filtered
        ? CONFIGS.filter((c) => {
            const matchesQ =
              q === '' ||
              c.destinationName.toLowerCase().includes(q) ||
              c.sourceIdentity.toLowerCase().includes(q);
            return matchesQ && statusMatches(c.status, status);
          })
        : CONFIGS;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          configs,
          stats: filtered
            ? { totalPages: 1, activePages: 1, followersGained: 100, totalFollowers: 100, errorPages: 0 }
            : { totalPages: 4, activePages: 2, followersGained: 232, totalFollowers: 232, errorPages: 1 },
          totalPages: filtered ? 1 : 2,
          page: 1,
        }),
      });
    },
  );
  await page.route(
    (url) => url.pathname === `/api/tenant/${TENANT.subdomain}/billing/entitlement`,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(PAID_ENTITLEMENT),
      }),
  );
}

const within1px = (a: number, b: number) => Math.abs(a - b) < 1;

/** Spec 296: the four Overview numbers and the Needs Attention tab count read the workspace-global values. */
async function expectGlobalOverview(page: import('@playwright/test').Page) {
  await expect(page.getByTestId('adu-overview-stat-total-pages')).toContainText('4');
  await expect(page.getByTestId('adu-overview-stat-active-pages')).toContainText('2');
  await expect(page.getByTestId('adu-overview-stat-followers-gained')).toContainText('+232');
  await expect(page.getByTestId('adu-overview-stat-total-followers')).toContainText('232');
  await expect(page.getByTestId('adu-status-tab-error')).toContainText('(1)');
}

async function token(page: import('@playwright/test').Page, name: string) {
  return page.evaluate(
    (varName) =>
      getComputedStyle(document.documentElement).getPropertyValue(varName).trim(),
    name,
  );
}

/** Resolve a colour token to its computed rgb() value, via a probe
 *  element — the raw variable text may be hex while computed
 *  colours are always rgb(). */
async function resolvedColor(page: import('@playwright/test').Page, name: string) {
  return page.evaluate((varName) => {
    const probe = document.createElement('div');
    probe.style.color = `var(${varName})`;
    document.body.appendChild(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, name);
}

async function box(page: import('@playwright/test').Page, testId: string) {
  return page.getByTestId(testId).evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { x: rect.x, y: rect.y + window.scrollY, width: rect.width, height: rect.height };
  });
}

for (const viewport of [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844 },
]) {
  test.describe(`ADU top section Analytics — ${viewport.name} (${viewport.width}px)`, () => {
    test.beforeEach(async ({ page, context }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await context.addCookies([SESSION_COOKIE]);
      const state = createFixtureState();
      await installApiFixtures(page, state);
      await installAduHubFixtures(page);
    });

    test('header, hero, filters, tabs and centered pagination', async ({ page }) => {
      await page.goto(`/tenant/${TENANT.subdomain}/auto-download-upload`);
      await expect(page.getByTestId('adu-page-card-cfg-1')).toBeVisible();
      // Settle webfonts before measuring — a font swap mid-test
      // would move text by a fraction of a pixel.
      await page.evaluate(() => document.fonts.ready);

      // Header: big bold title at the xxxl token, no subtitle, and
      // the ring pill beside Add Page with the used/total text.
      const heading = page.getByRole('heading', { name: 'Auto Download/Upload' });
      await expect(heading).toBeVisible();
      const headingStyle = await heading.evaluate((el) => {
        const style = getComputedStyle(el);
        return { fontSize: style.fontSize, fontWeight: style.fontWeight };
      });
      expect(headingStyle.fontSize).toBe(await token(page, '--font-size-xxxl'));
      expect(headingStyle.fontWeight).toBe('700');
      await expect(
        page.getByText('Connected Facebook pages for automated reel download and posting.'),
      ).toHaveCount(0);
      const pill = page.getByTestId('feature-cap-pill');
      await expect(pill).toBeVisible();
      await expect(pill).toContainText('2,932 / 5,000 pages');
      expect(
        await page
          .getByTestId('feature-cap-pill-ring-arc')
          .evaluate((el) => el.getAttribute('stroke-dasharray')),
      ).toBe('25.8 44');
      // The pill sits in the same actions row as Add Page: its
      // vertical centre falls inside the button's span.
      const addPageBox = await page
        .getByRole('button', { name: 'Add Page' })
        .evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
        });
      const pillCenterY = await pill.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return rect.top + rect.height / 2;
      });
      expect(pillCenterY).toBeGreaterThanOrEqual(addPageBox.top);
      expect(pillCenterY).toBeLessThanOrEqual(addPageBox.bottom);

      // Spec 298: the header row spans the full content-area width —
      // the title in the far-left corner, the plan pill + Add Page in
      // the far-right corner — while everything below stays in the
      // centered max-w-300 column. The header wrap is a direct child
      // of the sidebar inset (the shell adds no wrapper or padding),
      // so its box equals the inset's box. The title sits at the
      // wrap's left padding and, at desktop widths, Add Page ends at
      // its right padding (16px phone, 24px desktop). On phones the
      // header stacks, so only the title's left edge is asserted
      // there — the button follows the pill in the stacked actions
      // row. The wide-viewport test below proves the wrap escapes
      // the centered column; the negative control is the wrap
      // sitting inside the container (widths equal, not wider).
      const wrapBox = await box(page, 'adu-hub-header-wrap');
      const insetBox = await page.evaluate(() => {
        const el = document.querySelector('[data-slot="sidebar-inset"]')!;
        const rect = el.getBoundingClientRect();
        return { left: rect.left, right: rect.right, width: rect.width };
      });
      expect(within1px(wrapBox.x, insetBox.left)).toBe(true);
      expect(within1px(wrapBox.x + wrapBox.width, insetBox.right)).toBe(true);
      const sidePadding = viewport.name === 'phone' ? 16 : 24;
      const titleBox = await heading.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return { left: rect.left, right: rect.right };
      });
      expect(within1px(titleBox.left, wrapBox.x + sidePadding)).toBe(true);
      if (viewport.name !== 'phone') {
        expect(within1px(addPageBox.right, wrapBox.x + wrapBox.width - sidePadding)).toBe(true);
      }

      // Spec 297: the OVERVIEW label is gone — no "Overview" text
      // anywhere on the hub page, while the title and the four stats
      // are still there. This count is the negative control: restoring
      // the h2 fails it.
      await expect(page.getByText('Overview', { exact: true })).toHaveCount(0);
      // The stats follow the title directly with a deliberate gap —
      // no collapsed seam and no leftover hole where the label was.
      // Desktop: header pb-8 + container gap-6 ≈ 56px. Phone: the
      // header stacks (actions row below the title), so the gap is
      // larger but still bounded.
      const titleToStatsGap = await page.evaluate(() => {
        const title = document.querySelector('h1')!.getBoundingClientRect();
        const grid = document
          .querySelector('[data-testid="adu-hub-overview"] div.grid')!
          .getBoundingClientRect();
        return grid.top - title.bottom;
      });
      expect(titleToStatsGap).toBeGreaterThan(24);
      expect(titleToStatsGap).toBeLessThan(160);

      // Overview hero: four stats in order, one row at every width,
      // open border-divided row (no Card box), gained in emerald
      // with a leading +.
      const overview = page.getByTestId('adu-hub-overview');
      await expect(overview).toBeVisible();
      const overviewText = (await overview.textContent()) ?? '';
      expect(overviewText.indexOf('Total Pages')).toBeLessThan(overviewText.indexOf('Active Pages'));
      expect(overviewText.indexOf('Active Pages')).toBeLessThan(overviewText.indexOf('Followers Gained'));
      expect(overviewText.indexOf('Followers Gained')).toBeLessThan(overviewText.indexOf('Total Followers'));
      const statIds = [
        'adu-overview-stat-total-pages',
        'adu-overview-stat-active-pages',
        'adu-overview-stat-followers-gained',
        'adu-overview-stat-total-followers',
      ];
      const statBoxes = [];
      for (const id of statIds) {
        statBoxes.push(await box(page, id));
      }
      // One row: all four cells share a top, lefts increase.
      for (let i = 1; i < statBoxes.length; i++) {
        expect(within1px(statBoxes[i].y, statBoxes[0].y)).toBe(true);
        expect(statBoxes[i].x).toBeGreaterThan(statBoxes[i - 1].x);
      }
      await expect(page.getByTestId('adu-overview-stat-total-pages')).toContainText('4');
      await expect(page.getByTestId('adu-overview-stat-active-pages')).toContainText('2');
      await expect(page.getByTestId('adu-overview-stat-followers-gained')).toContainText('+232');
      await expect(page.getByTestId('adu-overview-stat-total-followers')).toContainText('232');
      const gainedStyle = await page
        .getByTestId('adu-overview-stat-followers-gained')
        .locator('p')
        .evaluate((el) => getComputedStyle(el).color);
      expect(gainedStyle).toBe(await resolvedColor(page, '--color-brand-emerald'));
      // Open row, not a Card: 1px top/bottom borders, no shadow,
      // transparent background.
      const heroRow = await overview
        .locator('div.grid')
        .evaluate((el) => {
          const style = getComputedStyle(el);
          return {
            borderTopWidth: style.borderTopWidth,
            borderBottomWidth: style.borderBottomWidth,
            boxShadow: style.boxShadow,
            backgroundColor: style.backgroundColor,
          };
        });
      expect(heroRow.borderTopWidth).toBe('1px');
      expect(heroRow.borderBottomWidth).toBe('1px');
      expect(heroRow.boxShadow).toBe('none');
      expect(heroRow.backgroundColor).toBe('rgba(0, 0, 0, 0)');

      // Filters: pill controls at the large control height, search
      // with a clear button once text is typed.
      const search = page.getByLabel('Search pages or sources');
      const controlHeight = await token(page, '--component-control-height-lg');
      const searchBox = await search.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return { height: rect.height, radius: style.borderTopLeftRadius };
      });
      expect(within1px(searchBox.height, parseFloat(controlHeight))).toBe(true);
      expect(searchBox.radius).toBe('9999px');
      for (const label of ['Filter by status', 'Sort pages']) {
        const triggerBox = await page.getByLabel(label).evaluate((el) => {
          const rect = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return { height: rect.height, radius: style.borderTopLeftRadius };
        });
        expect(within1px(triggerBox.height, parseFloat(controlHeight))).toBe(true);
        expect(triggerBox.radius).toBe('9999px');
      }
      await expect(page.getByTestId('adu-search-clear-btn')).toHaveCount(0);
      // Spec 296: the hub search is type="text", not type="search" —
      // a type="search" input renders the browser's native clear (×)
      // button next to the app's own clear button (two crosses). A
      // text input has no native clear control, so the app's button
      // is the only one. This type assertion is the negative control:
      // reverting to "search" fails it.
      await expect(search).toHaveAttribute('type', 'text');
      await search.fill('ellie');
      await expect(page.getByTestId('adu-search-clear-btn')).toHaveCount(1);
      await expect(page.getByTestId('adu-search-clear-btn')).toBeVisible();
      await expect(page).toHaveURL(/q=ellie/);
      // Spec 296: while searching, the Overview numbers stay global
      // and the Needs Attention tab keeps the global error count — only the
      // card list below filters, and its page count drops to a single
      // page (the pagination row renders only when totalPages > 1, so
      // it disappears).
      await expectGlobalOverview(page);
      await expect(page.getByTestId('adu-page-card-cfg-1')).toBeVisible();
      await expect(page.getByTestId('adu-page-card-cfg-4')).toHaveCount(0);
      await expect(page.getByTestId('adu-hub-pagination')).toHaveCount(0);
      await page.getByTestId('adu-search-clear-btn').click();
      await expect(search).toHaveValue('');
      await expect(page).not.toHaveURL(/q=/);
      await expect(page.getByTestId('adu-search-clear-btn')).toHaveCount(0);
      // Clearing the search restores the full list.
      await expect(page.getByTestId('adu-page-card-cfg-4')).toBeVisible();
      await expect(page.getByTestId('adu-hub-pagination')).toContainText('Page 1 of 2');

      // Status menu: grouped under Posting and Errors, tick on the
      // selected item; picking Needs Attention lights the Needs
      // Attention tab (shared state), and the tab and the dropdown
      // stay in sync.
      await page.getByLabel('Filter by status').click();
      await expect(page.getByText('Posting', { exact: true })).toBeVisible();
      await expect(page.getByText('Errors', { exact: true })).toBeVisible();
      await page.getByRole('option', { name: 'Needs Attention', exact: true }).click();
      await expect(page).toHaveURL(/status=Error/);
      await expect(page.getByTestId('adu-status-tab-error')).toHaveAttribute('aria-selected', 'true');
      await expect(page.getByLabel('Filter by status')).toContainText('Needs Attention');
      // Spec 296: under a status filter the Overview numbers still
      // read the workspace totals and the Needs Attention tab keeps
      // the global count; only the list filters (error page only,
      // single page so the pagination row is gone).
      await expectGlobalOverview(page);
      await expect(page.getByTestId('adu-page-card-cfg-4')).toBeVisible();
      await expect(page.getByTestId('adu-page-card-cfg-1')).toHaveCount(0);
      await expect(page.getByTestId('adu-hub-pagination')).toHaveCount(0);
      // A specific error status in the dropdown still lights the
      // Needs Attention tab.
      await page.getByLabel('Filter by status').click();
      await page.getByRole('option', { name: 'Invalid Token', exact: true }).click();
      await expect(page).toHaveURL(/status=Invalid\+Token/);
      await expect(page.getByTestId('adu-status-tab-error')).toHaveAttribute('aria-selected', 'true');
      // Spec 296: a specific error status also leaves the Overview
      // numbers and the Needs Attention tab count global.
      await expectGlobalOverview(page);
      // Back to All via the tab: the dropdown follows. All is the
      // default status, so the URL carries no status param at all.
      await page.getByTestId('adu-status-tab-all').click();
      await expect(page).toHaveURL(/\/tenant\/e2e\/auto-download-upload$/);
      await expect(page.getByLabel('Filter by status')).toContainText('All Statuses');

      // Sort menu offers Most Followers Gained.
      await page.getByLabel('Sort pages').click();
      await expect(page.getByRole('option', { name: 'Most Followers Gained' })).toBeVisible();
      await page.getByRole('option', { name: 'Most Followers Gained' }).click();
      await expect(page).toHaveURL(/sort=Most\+Followers\+Gained/);

      // Tabs (spec 292): they share the filter row at the right end —
      // same row as the search and dropdowns at desktop; on narrow
      // screens the row wraps and the tabs drop below rather than
      // squeezing the controls. Needs Attention carries the red count.
      const tabs = page.getByTestId('adu-status-tabs');
      await expect(tabs).toBeVisible();
      const filtersBox = await search.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return { top: rect.top + window.scrollY, bottom: rect.bottom + window.scrollY };
      });
      const tabsBox = await tabs.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return { top: rect.top + window.scrollY, bottom: rect.bottom + window.scrollY, right: rect.right };
      });
      if (viewport.name === 'desktop') {
        // One row: the tabs' top sits on the search's top (the 44px
        // tab buttons centre against the 40px controls, so the tops
        // differ by ~2px) and the tabs end inside the row's span.
        expect(tabsBox.top).toBeGreaterThanOrEqual(filtersBox.top - 3);
        expect(tabsBox.top).toBeLessThanOrEqual(filtersBox.top + 3);
        expect(tabsBox.bottom).toBeLessThanOrEqual(filtersBox.bottom + 3);
      } else {
        // Wrapped: the tabs sit below the filters, not overlapping
        // them, and nothing on the page overflows horizontally.
        expect(tabsBox.top).toBeGreaterThanOrEqual(filtersBox.bottom);
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow).toBeLessThanOrEqual(0);
      }
      // Right-aligned: the tabs row ends at the hub container's
      // content-box right edge (border box minus its padding).
      const containerBox = await page
        .getByTestId('adu-hub-overview')
        .evaluate((el) => {
          // The overview and the tabs share the hub's max-width
          // container; the tabs row ends at its right edge.
          let parent: HTMLElement | null = el.parentElement;
          while (parent && !parent.className.includes('max-w-300')) parent = parent.parentElement;
          const rect = parent!.getBoundingClientRect();
          const style = getComputedStyle(parent!);
          return {
            left: rect.left,
            right: rect.right,
            paddingLeft: parseFloat(style.paddingLeft),
            paddingRight: parseFloat(style.paddingRight),
          };
        });
      expect(within1px(tabsBox.right, containerBox.right - containerBox.paddingRight)).toBe(true);
      // Spec 322: the tab reads "Needs Attention" with the same red
      // error count beside it.
      await expect(page.getByTestId('adu-status-tab-error')).toContainText('Needs Attention');
      await expect(page.getByTestId('adu-status-tab-error')).toContainText('(1)');
      // Spec 294: the Needs Attention tab counts what the cards show — the
      // tab's count (1) equals the number of cards carrying an error
      // label, and the error card shows its specific reason, never
      // bare "Error".
      await expect(
        page.getByTestId('adu-page-card-cfg-4').getByTestId('adu-page-status'),
      ).toContainText('Invalid token');
      const statusLabels = await page
        .locator('[data-testid="adu-page-status"]')
        .allTextContents();
      expect(statusLabels.filter((t) => t.trim() === 'Invalid token')).toHaveLength(1);
      expect(statusLabels.filter((t) => t.trim() === 'Error')).toHaveLength(0);
      const errorCountStyle = await page
        .getByTestId('adu-status-tab-error')
        .locator('.text-signal-critical')
        .evaluate((el) => getComputedStyle(el).color);
      expect(errorCountStyle).toBe(await resolvedColor(page, '--color-signal-critical'));

      // Pagination: centered at the bottom, below the cards. Centred
      // within the hub container's content box — not against the
      // viewport centre, which a desktop layout scrollbar shifts.
      // The CONTENT span is measured (first to last child), not the
      // row's own box: the row is full-width either way, so its box
      // centre cannot catch a missing justify-center.
      const pagination = page.getByTestId('adu-hub-pagination');
      await expect(pagination).toBeVisible();
      await expect(pagination).toContainText('Page 1 of 2');
      const paginationBox = await pagination.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const first = el.firstElementChild!.getBoundingClientRect();
        const last = el.lastElementChild!.getBoundingClientRect();
        return {
          top: rect.top + window.scrollY,
          centerX: (first.left + last.right) / 2,
        };
      });
      const lastCardBox = await box(page, 'adu-page-card-cfg-4');
      expect(paginationBox.top).toBeGreaterThan(lastCardBox.y + lastCardBox.height);
      const containerCenterX =
        (containerBox.left + containerBox.paddingLeft + containerBox.right - containerBox.paddingRight) / 2;
      expect(within1px(paginationBox.centerX, containerCenterX)).toBe(true);

      if (viewport.name === 'phone') {
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow).toBe(0);
      }
    });
  });
}

/**
 * Spec 298 — header corners at a wide viewport (1920px).
 *
 * At 1280px with the sidebar expanded the content area (~1024px) is
 * narrower than the max-w-300 column (1200px), so the centered body
 * and a full-width header measure the same — the loop test above can
 * only check the corner alignment there. At 1920px the content area
 * (~1664px) is wider than the column, so this test proves the header
 * wrap escapes the centered column (wider than the body container)
 * while the body itself stays capped at max-w-300 and centred in the
 * inset. Negative control: with the header restored inside the
 * centered container the wrap is exactly as wide as the body, so the
 * wider-than-body assertion fails.
 */
test.describe('ADU hub header corners — wide (1920px)', () => {
  test.beforeEach(async ({ page, context }) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await context.addCookies([SESSION_COOKIE]);
    const state = createFixtureState();
    await installApiFixtures(page, state);
    await installAduHubFixtures(page);
  });

  test('header spans the full content area while the body stays in the centered column', async ({
    page,
  }) => {
    await page.goto(`/tenant/${TENANT.subdomain}/auto-download-upload`);
    await expect(page.getByTestId('adu-page-card-cfg-1')).toBeVisible();
    await page.evaluate(() => document.fonts.ready);

    const wrapBox = await box(page, 'adu-hub-header-wrap');
    const insetBox = await page.evaluate(() => {
      const el = document.querySelector('[data-slot="sidebar-inset"]')!;
      const rect = el.getBoundingClientRect();
      return { left: rect.left, right: rect.right, width: rect.width };
    });
    expect(within1px(wrapBox.x, insetBox.left)).toBe(true);
    expect(within1px(wrapBox.x + wrapBox.width, insetBox.right)).toBe(true);

    // The centered body container (found the same way the loop test
    // finds it: walk up from the overview to the max-w-300 parent).
    // Its width is the border box, so the overview (a flex child)
    // is compared against the content box: border box minus padding.
    const containerBox = await page
      .getByTestId('adu-hub-overview')
      .evaluate((el) => {
        let parent: HTMLElement | null = el.parentElement;
        while (parent && !parent.className.includes('max-w-300')) parent = parent.parentElement;
        const rect = parent!.getBoundingClientRect();
        const style = getComputedStyle(parent!);
        return {
          left: rect.left,
          right: rect.right,
          width: rect.width,
          maxWidth: parseFloat(style.maxWidth),
          paddingLeft: parseFloat(style.paddingLeft),
          paddingRight: parseFloat(style.paddingRight),
        };
      });
    // The header escapes the centered column: strictly wider than
    // the body container, which is capped at its max-width token.
    expect(within1px(containerBox.width, containerBox.maxWidth)).toBe(true);
    expect(wrapBox.width).toBeGreaterThan(containerBox.width + 1);
    // And the body is centred in the inset, not stretched with it.
    expect(within1px(containerBox.left, insetBox.left + (insetBox.width - containerBox.width) / 2)).toBe(
      true,
    );

    // Corners: title at the left padding, Add Page at the right
    // padding (24px, sm:px-6).
    const titleBox = await page
      .getByRole('heading', { name: 'Auto Download/Upload' })
      .evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return { left: rect.left };
      });
    expect(within1px(titleBox.left, wrapBox.x + 24)).toBe(true);
    const addPageBox = await page
      .getByRole('button', { name: 'Add Page' })
      .evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return { right: rect.right };
      });
    expect(within1px(addPageBox.right, wrapBox.x + wrapBox.width - 24)).toBe(true);

    // The stats row below is unchanged by the header move: same four
    // cells, one row, filling the body's content box (border box
    // minus its side padding).
    const overviewBox = await page.getByTestId('adu-hub-overview').evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return { left: rect.left, width: rect.width };
    });
    expect(
      within1px(overviewBox.width, containerBox.width - containerBox.paddingLeft - containerBox.paddingRight),
    ).toBe(true);
    expect(within1px(overviewBox.left, containerBox.left + containerBox.paddingLeft)).toBe(true);
  });
});
