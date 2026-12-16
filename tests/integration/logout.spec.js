const { test, expect } = require('@playwright/test');

test('logout returns from Keycloak without an invalid redirect', async ({ page }) => {
  await page.goto('/login');
  await expect(page.locator('#username')).toBeVisible();
  await page.locator('#username').fill('admin');
  await page.locator('#password').fill('saashup');
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(new URL('/', test.info().project.use.baseURL).href);
  await expect(page.locator('#logoutBtn')).toBeVisible();
  await page.locator('#logoutBtn').click();
  await expect(page.getByText('Invalid redirect uri', { exact: false })).toHaveCount(0);
  await expect(page.locator('#username')).toBeVisible();
});
