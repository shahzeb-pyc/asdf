/**
 * Flow — Settings Posting tab, per-workspace + comment image pool
 * (spec 357).
 *
 * Drives the Posting tab in the browser: workspace heading naming
 * the workspace, both cards, caption/comment text pools, the
 * comment-images pool with two selected images, adding/removing
 * entries, saving, and the toast naming the workspace. A second
 * case checks the phone width for document overflow.
 *
 * Fixture discipline: the posting route is intercepted at the
 * browser boundary with a stateful handler whose payloads satisfy
 * the shipped zod schemas; PUT flips the state the next GET serves.
 * No production data.
 */

import { test, expect, type Page, type Route } from '@playwright/test';
import { createFixtureState, installApiFixtures } from './fixtures/api';
import { expectNoDocumentOverflow } from './fixtures/mobile';
import { SESSION_COOKIE, TENANT } from './fixtures/tenant';

interface PostingFixture {
  captionStartEnabled: boolean;
  captionStartTexts: string[];
  firstCommentEnabled: boolean;
  firstCommentTexts: string[];
  firstCommentImages: Array<{
    mediaItemId: string;
    url: string;
    thumbnailUrl: string | null;
  }>;
  workspaceName: string;
}

const INITIAL: PostingFixture = {
  captionStartEnabled: true,
  captionStartTexts: ['Follow for more', 'Watch till the end'],
  firstCommentEnabled: true,
  firstCommentTexts: ['Link in comment', 'Details below'],
  firstCommentImages: [
    {
      mediaItemId: '44444444-4444-4444-a444-444444444444',
      url: 'https://media.example.com/a.jpg',
      thumbnailUrl: null,
    },
    {
      mediaItemId: '55555555-5555-4555-a555-555555555555',
      url: 'https://media.example.com/b.jpg',
      thumbnailUrl: null,
    },
  ],
  workspaceName: 'E2E Workspace',
};

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

async function installPostingFixtures(
  page: Page,
  initial: PostingFixture = INITIAL,
): Promise<{
  puts: Array<Record<string, unknown>>;
}> {
  const state = createFixtureState();
  await installApiFixtures(page, state);

  await page.route('**/api/workspaces', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return json(route, {
      workspaces: [
        {
          id: TENANT.userId,
          ownerId: TENANT.userId,
          name: 'E2E Workspace',
          subdomain: TENANT.subdomain,
          createdAt: '2026-10-01T00:00:00.000Z',
          updatedAt: '2026-10-01T00:00:00.000Z',
        },
      ],
    });
  });

  let posting: PostingFixture = structuredClone(initial);
  const puts: Array<Record<string, unknown>> = [];
  await page.route(
    `**/api/tenant/${TENANT.subdomain}/settings/posting`,
    async (route) => {
      const method = route.request().method();
      if (method === 'GET') return json(route, posting);
      if (method === 'PUT') {
        const body = (route.request().postDataJSON() ?? {}) as Record<
          string,
          unknown
        >;
        puts.push(body);
        posting = {
          ...(body as unknown as Omit<PostingFixture, 'workspaceName'>),
          workspaceName: 'E2E Workspace',
        };
        return json(route, posting);
      }
      return route.fallback();
    }
  );
  return { puts };
}

test.describe('Settings Posting tab (spec 357)', () => {
  test('workspace heading, text/image pool edits, save toast names the workspace', async ({
    page,
    context,
  }) => {
    const { puts } = await installPostingFixtures(page);
    await context.addCookies([SESSION_COOKIE]);
    await page.goto(`/tenant/${TENANT.subdomain}/settings?tab=posting`);

    await expect(
      page.getByRole('heading', { name: 'Posting settings' })
    ).toBeVisible();
    await expect(
      page.getByText('These settings apply to the')
    ).toBeVisible();
    await expect(
      page
        .getByRole('tabpanel', { name: 'Posting' })
        .getByText('E2E Workspace')
    ).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'Caption start — Reels' })
    ).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'First comment — all posts' })
    ).toBeVisible();
    await expect(page.getByText('Caption texts')).toBeVisible();
    await expect(
      page.getByText('One caption start is picked at random for each reel.')
    ).toBeVisible();
    await expect(page.getByText('Comment texts')).toBeVisible();
    await expect(
      page.getByText('One comment is picked at random for each post.')
    ).toBeVisible();
    await expect(page.getByText('2 texts')).toHaveCount(2);
    await expect(page.getByText('Comment images')).toBeVisible();
    await expect(
      page.getByText('One image is picked at random for each post.')
    ).toBeVisible();
    await expect(page.getByText('2 images selected')).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Add from Media Library' })
    ).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Upload' })).toBeEnabled();

    await page.getByRole('button', { name: 'Remove caption text 1' }).click();
    await page.getByRole('button', { name: 'Add another' }).nth(1).click();
    await page.getByTestId('posting-comment-texts-input-2').fill('Questions below');
    await page.getByRole('button', { name: 'Remove image 1' }).click();
    await expect(page.getByText('1 image selected')).toBeVisible();

    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(
      page.getByText('Posting settings saved for E2E Workspace.')
    ).toBeVisible();
    expect(puts).toHaveLength(1);
    expect(puts[0]?.captionStartTexts).toEqual(['Watch till the end']);
    expect(puts[0]?.firstCommentTexts).toEqual([
      'Link in comment',
      'Details below',
      'Questions below',
    ]);
    expect(puts[0]?.firstCommentImages).toEqual([
      {
        mediaItemId: '55555555-5555-4555-a555-555555555555',
        url: 'https://media.example.com/b.jpg',
        thumbnailUrl: null,
      },
    ]);
  });

  test('phone width: pool grid fits with no document overflow', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installPostingFixtures(page);
    await context.addCookies([SESSION_COOKIE]);
    await page.goto(`/tenant/${TENANT.subdomain}/settings?tab=posting`);

    await expect(page.getByText('2 images selected')).toBeVisible();
    await expectNoDocumentOverflow(page);
  });

  test('3,000-entry comment pool renders windowed at desktop and phone widths (spec 359)', async ({
    page,
    context,
  }) => {
    const full: PostingFixture = {
      ...structuredClone(INITIAL),
      firstCommentTexts: Array.from(
        { length: 3000 },
        (_, i) => `First comment number ${i + 1} with realistic length`,
      ),
    };
    await installPostingFixtures(page, full);
    await context.addCookies([SESSION_COOKIE]);

    const started = Date.now();
    await page.goto(`/tenant/${TENANT.subdomain}/settings?tab=posting`);
    await expect(page.getByText('3,000 texts', { exact: true })).toBeVisible();
    // Windowed render: the page must not freeze building 3,000 rows.
    expect(Date.now() - started).toBeLessThan(15_000);
    await expect(page.getByText('Showing 50 of 3,000')).toBeVisible();
    await expect(page.getByTestId('posting-comment-texts-input-49')).toBeVisible();
    await expect(page.getByTestId('posting-comment-texts-input-50')).toHaveCount(0);
    await expect(
      page.getByText('The pool is full (3,000 texts). Remove one to add another.'),
    ).toBeVisible();

    await page.getByTestId('posting-comment-texts-show-more').click();
    await expect(page.getByText('Showing 100 of 3,000')).toBeVisible();
    await expect(page.getByTestId('posting-comment-texts-input-99')).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByText('3,000 texts', { exact: true })).toBeVisible();
    await expectNoDocumentOverflow(page);
  });
});

