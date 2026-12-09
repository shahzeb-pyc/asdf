/**
 * Create Workspace dialog error timing (spec 304).
 *
 * Owner-reported: the Workspace Name field shows the red border and
 * "Please provide a workspace name." before the user has typed
 * anything. The dialog must open clean — the name error (border AND
 * message together) appears only once the user has typed or tried to
 * submit.
 *
 * Fixture-served like the other flows (intercepted API, no production
 * data): the session cookie is real, the workspace list falls through
 * to the fixtures' catch-all, and POST /api/workspaces is stubbed per
 * test (success / server failure) after installApiFixtures so it takes
 * precedence. The dialog opens from the workspace switcher, as in the
 * app.
 */

import { test, expect, type Page, type Route } from '@playwright/test';
import { createFixtureState, installApiFixtures } from './fixtures/api';
import { SESSION_COOKIE, TENANT } from './fixtures/tenant';

const REQUIRED_ERROR = 'Please provide a workspace name.';
const MIN_LENGTH_ERROR = 'Workspace name must be at least 2 characters long.';
const DIALOG_DESCRIPTION =
  'Workspaces keep your social accounts, scheduled posts, and media organized in one dedicated space.';

async function openCreateDialog(page: Page): Promise<void> {
  await page.goto(`/tenant/${TENANT.subdomain}`);
  await expect(page.getByTestId('workspace-switcher-trigger')).toBeVisible({
    timeout: 30_000,
  });
  await page.getByTestId('workspace-switcher-trigger').click();
  await page.getByTestId('create-workspace-button').click();
  await expect(page.getByRole('dialog', { name: 'Create Workspace' })).toBeVisible();
}

async function openCreateDialogMobile(page: Page): Promise<void> {
  await page.goto(`/tenant/${TENANT.subdomain}`);
  // Phone widths render the sidebar as a drawer; open it first — the
  // switcher trigger is hidden until the drawer is open.
  const sidebarToggle = page
    .getByRole('button', { name: 'Toggle Sidebar' })
    .filter({ visible: true })
    .first();
  await expect(sidebarToggle).toBeVisible({ timeout: 30_000 });
  await sidebarToggle.click();
  await page.getByTestId('workspace-switcher-trigger').click();
  await page.getByTestId('create-workspace-button').click();
  await expect(page.getByRole('dialog', { name: 'Create Workspace' })).toBeVisible();
}

function nameInput(page: Page) {
  return page.getByLabel('Workspace Name');
}

async function assertDialogClean(page: Page): Promise<void> {
  await expect(page.getByText(REQUIRED_ERROR)).toHaveCount(0);
  await expect(page.getByText(MIN_LENGTH_ERROR)).toHaveCount(0);
  await expect(nameInput(page)).toHaveAttribute('aria-invalid', 'false');
}

async function routeCreateWorkspace(
  page: Page,
  handler: (route: Route) => Promise<void>
): Promise<void> {
  await page.route('**/api/workspaces', async (route) => {
    if (route.request().method() === 'POST') {
      await handler(route);
      return;
    }
    await route.fallback();
  });
}

test.describe('create workspace modal error timing', () => {
  test.beforeEach(async ({ page, context }) => {
    await context.addCookies([SESSION_COOKIE]);
    await installApiFixtures(page, createFixtureState());
  });

  test('open + blur before typing shows no error and no red border', async ({ page }) => {
    await openCreateDialog(page);
    // Clean on open, before any interaction.
    await assertDialogClean(page);
    await expect(
      page.getByTestId('create-workspace-submit')
    ).toBeDisabled();

    // Blur without typing: click the dialog description, then Tab away.
    await page.getByText(DIALOG_DESCRIPTION).click();
    await assertDialogClean(page);
    await page.keyboard.press('Tab');
    await assertDialogClean(page);
  });

  test('typing one character then blurring shows the min-length error', async ({
    page,
  }) => {
    await openCreateDialog(page);
    await nameInput(page).fill('A');
    await page.getByText(DIALOG_DESCRIPTION).click();

    await expect(page.getByText(MIN_LENGTH_ERROR)).toBeVisible();
    await expect(nameInput(page)).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByTestId('create-workspace-submit')).toBeEnabled();
  });

  test('typing then clearing shows the required error', async ({ page }) => {
    await openCreateDialog(page);
    await nameInput(page).fill('Acme');
    await nameInput(page).fill('');
    await page.getByText(DIALOG_DESCRIPTION).click();

    await expect(page.getByText(REQUIRED_ERROR)).toBeVisible();
    await expect(nameInput(page)).toHaveAttribute('aria-invalid', 'true');
    await expect(
      page.getByTestId('create-workspace-submit')
    ).toBeDisabled();
  });

  test('valid name submits, creates the workspace, dialog closes', async ({
    page,
  }) => {
    const created: Array<Record<string, unknown>> = [];
    await routeCreateWorkspace(page, async (route) => {
      created.push(route.request().postDataJSON() as Record<string, unknown>);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          workspace: {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            ownerId: TENANT.userId,
            name: 'Acme Media',
            subdomain: 'acme-media',
            createdAt: '2026-12-09T00:00:00.000Z',
            updatedAt: '2026-12-09T00:00:00.000Z',
          },
        }),
      });
    });

    await openCreateDialog(page);
    await nameInput(page).fill('Acme Media');
    await page.getByTestId('create-workspace-submit').click();

    await expect(
      page.getByRole('dialog', { name: 'Create Workspace' })
    ).toBeHidden({ timeout: 15_000 });
    expect(created).toHaveLength(1);
    expect(created[0]?.name).toBe('Acme Media');
  });

  test('Enter with an empty field creates nothing and stays clean', async ({
    page,
  }) => {
    let postCount = 0;
    await routeCreateWorkspace(page, async (route) => {
      postCount += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, workspace: {} }),
      });
    });

    await openCreateDialog(page);
    await nameInput(page).press('Enter');
    await page.waitForTimeout(500);

    expect(postCount).toBe(0);
    await expect(
      page.getByRole('dialog', { name: 'Create Workspace' })
    ).toBeVisible();
    await assertDialogClean(page);
  });

  test('server failure shows the dialog Alert and keeps the typed name', async ({
    page,
  }) => {
    await routeCreateWorkspace(page, async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Workspace service is down' }),
      });
    });

    await openCreateDialog(page);
    await nameInput(page).fill('Acme Media');
    await page.getByTestId('create-workspace-submit').click();

    await expect(page.getByText('Workspace service is down')).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      page.getByRole('dialog', { name: 'Create Workspace' })
    ).toBeVisible();
    await expect(nameInput(page)).toHaveValue('Acme Media');
  });

  test.describe('phone width', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test('open + blur before typing shows no error and no red border', async ({
      page,
    }) => {
      await openCreateDialogMobile(page);
      await assertDialogClean(page);

      await page.getByText(DIALOG_DESCRIPTION).click();
      await assertDialogClean(page);
    });

    test('typing one character then blurring shows the min-length error', async ({
      page,
    }) => {
      await openCreateDialogMobile(page);
      await nameInput(page).fill('A');
      await page.getByText(DIALOG_DESCRIPTION).click();

      await expect(page.getByText(MIN_LENGTH_ERROR)).toBeVisible();
      await expect(nameInput(page)).toHaveAttribute('aria-invalid', 'true');
    });
  });
});
