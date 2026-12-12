const { test, expect } = require('@playwright/test');
const path = require('node:path');

async function mockPayments(page, overrides = {}) {
  const calls = [];
  const state = {
    cards: [
      { id: 'pm_one', brand: 'Visa', last4: '4242', exp_month: 12, exp_year: 2030, default: true },
      { id: 'pm_two', brand: 'Mastercard', last4: '4444', exp_month: 1, exp_year: 2031, default: false },
    ],
    billing: { name: 'Alice', email: 'alice@example.test', address: { line1: 'Old street', city: 'Brussels', postal_code: '1000', country: 'BE' } },
  };
  // The E2E web server has OIDC disabled. Serve the real page while mocking
  // its authenticated APIs; authentication itself is covered by integration tests.
  await page.route(url => url.pathname === '/payment-methods', route => route.fulfill({ path: path.join(__dirname, '../../public/payment-methods.html'), contentType: 'text/html' }));
  await page.route('**/config', route => route.fulfill({ json: { payment_available: overrides.paymentAvailable !== false } }));
  await page.route('**/session/user', route => route.fulfill({ json: { name: 'Alice', email: 'alice@example.test', admin: false, public_image: false } }));
  await page.route('**/payment/**', async route => {
    const request = route.request();
    const endpoint = new URL(request.url()).pathname;
    const body = request.method() === 'POST' ? request.postDataJSON() : undefined;
    calls.push({ endpoint, body });
    if (endpoint === '/payment/upcoming') return route.fulfill({ json: overrides.upcoming || { month: '2026-12', next_billing_date: '2027-01-01', snapshot_dates: ['2026-12-01'], missing_dates: ['2026-12-02'], total_cents: 3000, lines: [{ template: 'Tile', profile: 'prod', count: 3, monthly_price_cents: 1000, amount_cents: 3000 }] } });
    if (endpoint === '/payment/history') return route.fulfill({ json: overrides.history || { periods: [{ month: '2026-11', total_cents: 1000, missing_dates: ['2026-11-02'], lines: [{ template: 'Tile', profile: 'prod', count: 1, monthly_price_cents: 1000, amount_cents: 1000 }] }, { month: '2026-10', unavailable: true }] } });
    if (endpoint === '/payment/customer' && overrides.customerFailure) return route.fulfill({ status: 503, json: { detail: 'Payment service unavailable.' } });
    if (endpoint === '/payment/cards') return route.fulfill({ json: state });
    if (endpoint === '/payment/cards/default') state.cards.forEach(card => { card.default = card.id === body.id; });
    if (endpoint === '/payment/cards/remove') {
      if (overrides.removeFailure) return route.fulfill({ status: 409, json: { detail: 'A card is required while instances are running.' } });
      state.cards = state.cards.filter(card => card.id !== body.id);
    }
    if (endpoint === '/payment/billing') state.billing = { name: body.name, email: body.email, address: body };
    if (endpoint === '/payment/setup' && overrides.setupFailure) return route.fulfill({ status: 503, json: { detail: 'Stripe is unavailable.' } });
    if (endpoint === '/payment/setup') return route.fulfill({ json: { url: '/test-stripe-checkout' } });
    return route.fulfill({ json: {} });
  });
  return { calls, state };
}

test('buyer can choose a default card, remove a card, and save billing details', async ({ page }) => {
  const { calls } = await mockPayments(page);
  await page.goto('/payment-methods');
  await expect(page.getByRole('link', { name: 'Payment methods' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'AI assistant' })).toBeVisible();
  await expect(page.locator('.brand-badge')).toBeVisible();
  await expect(page.locator('#authUser')).toContainText('Alice');
  const mastercard = page.locator('.payment-card').filter({ hasText: '4444' });
  await mastercard.getByRole('button', { name: 'Make default' }).click();
  await expect(page.locator('#payment-message')).toHaveText('Default card updated.');
  await expect(mastercard).toContainText('Default');
  expect(calls.find(call => call.endpoint === '/payment/cards/default').body).toEqual({ id: 'pm_two' });
  page.once('dialog', dialog => dialog.accept());
  await page.locator('.payment-card').filter({ hasText: '4242' }).getByRole('button', { name: 'Remove' }).click();
  await expect(page.locator('#payment-message')).toHaveText('Card removed.');
  await expect(page.locator('.payment-card')).toHaveCount(1);
  await page.locator('#payment-billing [name="line1"]').fill('New street 10');
  await page.getByRole('button', { name: 'Save billing details' }).click();
  await expect(page.locator('#payment-message')).toHaveText('Billing details saved.');
  expect(calls.find(call => call.endpoint === '/payment/billing').body).toMatchObject({ name: 'Alice', line1: 'New street 10', country: 'BE' });
  for (const name of ['name', 'email', 'line1', 'city', 'postal_code', 'country']) await expect(page.locator(`#payment-billing [name="${name}"]`)).toHaveAttribute('required', '');
});

test('buyer sees current and historical peak estimates and missing checks', async ({ page }) => {
  await mockPayments(page);
  await page.goto('/payment-methods');
  await expect(page.locator('#upcoming-bill')).toContainText('Recorded peak for 2026-12: €30.00');
  await expect(page.locator('#upcoming-bill')).toContainText('Tile (prod): peak 3 × €10.00 = €30.00');
  await expect(page.locator('#upcoming-bill')).toContainText('1 daily check(s) are missing');
  await expect(page.locator('#upcoming-bill')).toContainText('no invoice has been scheduled');
  await page.getByText('2026-11: estimated €10.00').click();
  await expect(page.locator('#billing-history')).toContainText('Tile (prod): peak 1 × €10.00 = €10.00');
  await page.getByText('2026-10: estimate unavailable').click();
  await expect(page.locator('#billing-history')).toContainText('This month requires review.');
  await expect(page.locator('#billing-history')).toContainText('not invoices or payments');
});

test('Stripe return is verified with the server and removed from the address', async ({ page }) => {
  const { calls } = await mockPayments(page);
  await page.goto('/payment-methods?session_id=cs_test_123');
  await expect(page.locator('#payment-message')).toHaveText('Card verified and saved.');
  expect(calls.find(call => call.endpoint === '/payment/setup/confirm').body).toEqual({ session_id: 'cs_test_123' });
  await expect(page).toHaveURL(/\/payment-methods$/);
  await expect(page.getByRole('button', { name: 'Add a card' })).toBeEnabled();
});

test('adding a card starts checkout and a cancelled return is reported', async ({ page }) => {
  const { calls } = await mockPayments(page);
  await page.route('**/test-stripe-checkout', route => route.fulfill({ contentType: 'text/html', body: 'Test checkout' }));
  await page.goto('/payment-methods');
  const add = page.getByRole('button', { name: 'Add a card' });
  await expect(add).toBeEnabled();
  await add.click();
  await expect(page).toHaveURL(/\/test-stripe-checkout$/);
  expect(calls.find(call => call.endpoint === '/payment/setup').body).toEqual({});
  await page.goto('/payment-methods?cancelled=1');
  await expect(page.locator('#payment-message')).toHaveText('Card setup cancelled.');
  await expect(page).toHaveURL(/\/payment-methods$/);
});

test('empty estimates explain that no checks or past usage have been recorded', async ({ page }) => {
  await mockPayments(page, { upcoming: { snapshot_dates: [], next_billing_date: '2027-01-01' }, history: { periods: [] } });
  await page.goto('/payment-methods');
  await expect(page.locator('#upcoming-bill')).toContainText('No daily usage checks have been recorded');
  await expect(page.locator('#billing-history')).toContainText('No past monthly usage recorded yet.');
});

test('checkout failures and last-card restrictions are visible to the buyer', async ({ page }) => {
  await mockPayments(page, { setupFailure: true, removeFailure: true });
  await page.goto('/payment-methods');
  const add = page.getByRole('button', { name: 'Add a card' });
  await expect(add).toBeEnabled();
  await add.click();
  await expect(page.locator('#payment-message')).toHaveText('Stripe is unavailable.');
  await expect(add).toBeEnabled();
  page.once('dialog', dialog => dialog.accept());
  await page.locator('.payment-card').first().getByRole('button', { name: 'Remove' }).click();
  await expect(page.locator('#payment-message')).toHaveText('A card is required while instances are running.');
  await expect(page.locator('.payment-card')).toHaveCount(2);
});

test('customer setup failure disables card and billing changes', async ({ page }) => {
  await mockPayments(page, { customerFailure: true, paymentAvailable: false });
  await page.goto('/payment-methods');
  await expect(page.locator('#payment-message')).toHaveText('Payment service unavailable.');
  await expect(page.locator('#payment-cards')).toHaveText('Payment methods could not be loaded.');
  await expect(page.getByRole('button', { name: 'Add a card' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Save billing details' })).toBeDisabled();
  await expect(page.getByRole('link', { name: 'Payment methods', includeHidden: true })).toBeHidden();
});

test('payment panels use two columns on desktop and one on mobile', async ({ page }) => {
  await mockPayments(page);
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto('/payment-methods');
  const panels = page.locator('.payment-panels > section');
  await expect(page.getByRole('button', { name: 'Add a card' })).toBeEnabled();
  let first = await panels.nth(0).boundingBox(); let second = await panels.nth(1).boundingBox();
  expect(Math.abs(first.y - second.y)).toBeLessThan(2);
  expect(second.x).toBeGreaterThan(first.x + first.width - 1);
  await page.setViewportSize({ width: 390, height: 844 });
  first = await panels.nth(0).boundingBox(); second = await panels.nth(1).boundingBox();
  expect(Math.abs(first.x - second.x)).toBeLessThan(2);
  expect(second.y).toBeGreaterThanOrEqual(first.y + first.height);
});
