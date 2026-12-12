import { test, expect } from '@playwright/test';

test.describe('login flow', () => {
  test('offers OAuth sign-in only', async ({ page }) => {
    await page.goto('/ru/login');

    await expect(page.getByRole('heading', { name: 'Добро пожаловать' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Войти через OAuth' })).toBeVisible();
    await expect(page.getByLabel('Пароль')).toHaveCount(0);
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
  });

  // The authorize route needs a reachable Stalwart to build a real redirect, so
  // the request itself is what this test asserts: the page starts the OAuth flow.
  test('starts the OAuth authorization flow', async ({ page }) => {
    await page.route('**/api/auth/oauth/authorize', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<p>authorize</p>' })
    );

    await page.goto('/ru/login');
    await page.getByRole('button', { name: 'Войти через OAuth' }).click();

    await expect(page.getByText('authorize')).toBeVisible();
    await expect(page).toHaveURL(/\/api\/auth\/oauth\/authorize$/);
  });
});
