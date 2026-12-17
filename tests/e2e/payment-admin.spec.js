const { test, expect } = require('@playwright/test');

test('admin connects and tests Stripe and can then enable profile payments', async ({ page }) => {
  let configured = false;
  const calls = [];
  await page.route('**/config', route => route.fulfill({ json: {} }));
  await page.route('**/admin/payment-settings**', route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (request.method() === 'POST') {
      calls.push({ pathname, body: request.postDataJSON() });
      if (pathname === '/admin/payment-settings') configured = true;
      return route.fulfill({ json: { configured: true, mode: 'test', account_id: 'acct_example' } });
    }
    return route.fulfill({ json: configured ? { configured: true, mode: 'test', account_id: 'acct_example' } : { configured: false } });
  });
  await page.goto('/admin');
  await expect(page.locator('#payment_required')).toBeDisabled();
  await expect(page.locator('#testStripeBtn')).toBeHidden();
  await page.getByRole('button', { name: 'Customers', exact: true }).click();
  await page.locator('#menu_payments').click();
  await expect(page.locator('#stripe-status')).toHaveText('No Stripe account configured.');
  await expect(page.locator('#testStripeBtn')).toBeVisible();
  await page.locator('#stripe-secret').fill('sk_test_example');
  await page.locator('#testStripeBtn').click();
  await expect.poll(() => calls.some(call => call.pathname.endsWith('/test'))).toBe(true);
  await page.locator('#stripe-settings-form button[type="submit"]').click();
  await expect(page.locator('#stripe-message')).toHaveText('Stripe account verified and saved.');
  await expect(page.locator('#stripe-status')).toHaveClass(/stripe-connected/);
  await expect(page.locator('#stripe-secret')).toHaveValue('');
  expect(calls).toEqual([
    { pathname: '/admin/payment-settings/test', body: { secret_key: 'sk_test_example' } },
    { pathname: '/admin/payment-settings', body: { secret_key: 'sk_test_example' } },
  ]);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.locator('#menu_config').click();
  await expect(page.locator('#testStripeBtn')).toBeHidden();
  await expect(page.locator('#payment_required')).toBeEnabled();
  await page.locator('#payment_required').check();
  await expect(page.locator('#payment_required')).toBeChecked();
});

test('admin sees a Stripe verification failure without marking the account connected', async ({ page }) => {
  await page.route('**/config', route => route.fulfill({ json: {} }));
  await page.route('**/admin/payment-settings**', route => route.fulfill(route.request().method() === 'POST'
    ? { status: 400, json: { detail: 'The Stripe key is invalid.' } }
    : { json: { configured: false } }));
  await page.goto('/admin');
  await page.getByRole('button', { name: 'Customers', exact: true }).click();
  await page.locator('#menu_payments').click();
  await expect(page.locator('#stripe-status')).toHaveText('No Stripe account configured.');
  await page.locator('#stripe-secret').fill('sk_test_invalid');
  await page.locator('#stripe-settings-form button[type="submit"]').click();
  await expect(page.locator('#stripe-message')).toHaveText('The Stripe key is invalid.');
  await expect(page.locator('#stripe-status')).not.toHaveClass(/stripe-connected/);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.locator('#menu_config').click();
  await expect(page.locator('#payment_required')).toBeDisabled();
});

test('customers show ready, incomplete and unknown payment statuses', async ({ page }) => {
  await page.route('**/config', route => route.fulfill({ json: {} }));
  await page.route('**/admin/users', route => route.fulfill({ json: {
    users: [
      { user: 'ready@example.test', template: 'Tile', profiles: ['prod'], instances: 1 },
      { user: 'incomplete@example.test', template: 'Tile', profiles: ['prod'], instances: 0 },
      { user: 'unknown@example.test', template: 'Tile', profiles: ['prod'], instances: 0 },
    ],
    payment_statuses: { 'ready@example.test': 'ready', 'incomplete@example.test': 'incomplete', 'unknown@example.test': 'unknown' },
  } }));
  await page.goto('/admin');
  await page.getByRole('button', { name: 'Customers', exact: true }).click();
  await page.locator('#menu_users').click();
  await expect(page.locator('[data-user-row="ready@example.test"]')).toContainText('Payment ready');
  await expect(page.locator('[data-user-row="incomplete@example.test"]')).toContainText('Payment setup incomplete');
  await expect(page.locator('[data-user-row="unknown@example.test"]')).toContainText('Payment status unknown');
});
