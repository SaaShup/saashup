const { test, expect } = require('@playwright/test');
const path = require('node:path');

async function mockPayments(page, overrides = {}) {
  const calls = [];
  const state = {
    cards: [
      { id: 'pm_one', brand: 'Visa', last4: '4242', exp_month: 12, exp_year: 2030, default: true, billing: { name: 'Alice', email: 'alice@example.test', address: { line1: 'Card Street 1', city: 'Brussels', postal_code: '1000', country: 'BE' } } },
      { id: 'pm_two', brand: 'Mastercard', last4: '4444', exp_month: 1, exp_year: 2031, default: false, billing: { name: 'Alex', email: 'alex@example.test', address: { line1: 'Second Street 2', city: 'Paris', postal_code: '75001', country: 'FR' } } },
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
    if (endpoint === '/payment/upcoming') return overrides.upcomingFailure ? route.fulfill({ status: 503, json: { detail: 'Current price unavailable.' } }) : route.fulfill({ json: overrides.upcoming || { month: '2026-12', next_billing_date: '2027-01-01', snapshot_dates: ['2026-12-01'], missing_dates: ['2026-12-02'], total_cents: 3000, lines: [{ template: 'Tile', profile: 'prod', count: 3, monthly_price_cents: 1000, amount_cents: 3000 }] } });
    if (endpoint === '/payment/history') return route.fulfill({ json: overrides.history || { periods: [{ month: '2026-11', total_cents: 1000, missing_dates: ['2026-11-02'], lines: [{ template: 'Tile', profile: 'prod', count: 1, monthly_price_cents: 1000, amount_cents: 1000 }] }, { month: '2026-10', unavailable: true }] } });
    if (endpoint === '/payment/invoices') return overrides.invoiceFailure ? route.fulfill({ status: 503, json: { detail: 'Invoices are unavailable.' } }) : route.fulfill({ json: { invoices: overrides.invoices || [
      { id: 'in_paid', month: '2026-11', created: 1794000000, total: 500, currency: 'eur', status: 'paid', url: 'https://invoice.stripe.com/i/paid' },
      { id: 'in_open', month: '2026-12', created: 1794000000, total: 600, currency: 'eur', status: 'open', url: 'https://invoice.stripe.com/i/open' },
      { id: 'in_draft', month: '2027-01', created: 1794000000, total: 400, currency: 'eur', status: 'draft', url: null },
    ] } });
    if (endpoint === '/payment/customer' && overrides.customerFailure) return route.fulfill({ status: 503, json: { detail: 'Payment service unavailable.' } });
    if (endpoint === '/payment/setup/confirm' && overrides.confirmBilling) state.billing = overrides.confirmBilling;
    if (endpoint === '/payment/cards') return route.fulfill({ json: state });
    if (endpoint === '/payment/cards/default') state.cards.forEach(card => { card.default = card.id === body.id; });
    if (endpoint === '/payment/cards/remove') {
      if (overrides.removeFailure) return route.fulfill({ status: 409, json: { detail: 'A card is required while instances are running.' } });
      state.cards = state.cards.filter(card => card.id !== body.id);
    }
    if (endpoint === '/payment/billing') state.billing = { name: body.name, email: body.email, address: body };
    if (endpoint === '/payment/setup' && overrides.setupFailure) return route.fulfill({ status: 503, json: { detail: 'Stripe is unavailable.' } });
    if (endpoint === '/payment/setup') return route.fulfill({ json: { url: '/test-stripe-checkout' } });
    if (endpoint === '/payment/pay-now') return route.fulfill({ json: { paid: true } });
    return route.fulfill({ json: {} });
  });
  return { calls, state };
}

test('buyer can choose a default card, remove a card, and save billing details', async ({ page }) => {
  const { calls } = await mockPayments(page, { upcoming: { total_cents: 0, missing_dates: [] } });
  await page.goto('/payment-methods');
  await expect(page.getByRole('link', { name: 'Payment methods' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'AI assistant' })).toBeVisible();
  await expect(page.locator('.brand-badge')).toBeVisible();
  await expect(page.locator('#authUser')).toContainText('Alice');
  await expect(page.getByRole('button', { name: 'Remove' }).first().locator('svg')).toHaveAttribute('aria-hidden', 'true');
  const mastercard = page.locator('.payment-card').filter({ hasText: '4444' });
  await expect(page.locator('.payment-card').filter({ hasText: '4242' })).toContainText('Card Street 1');
  await expect(mastercard).toContainText('Second Street 2');
  await expect(page.getByRole('heading', { name: 'Invoice billing details' })).toBeVisible();
  await expect(page.locator('#payment-billing [name="line1"]')).toHaveValue('Old street');
  await expect(page.locator('.payment-card').filter({ hasText: '4242' }).locator('.payment-default-badge')).toHaveText('Default');
  await expect(mastercard.locator('.payment-default-badge')).toHaveCount(0);
  await mastercard.getByRole('button', { name: 'Make default' }).click();
  await expect(page.locator('#payment-message')).toHaveText('Default card updated.');
  await expect(mastercard.locator('.payment-default-badge')).toHaveText('Default');
  await expect(page.locator('.payment-card').filter({ hasText: '4242' }).locator('.payment-default-badge')).toHaveCount(0);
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

test('buyer sees current monthly price and historical estimates', async ({ page }) => {
  await mockPayments(page);
  await page.goto('/payment-methods');
  await expect(page.locator('#upcoming-bill-title')).toHaveText('Current price for the month');
  await expect(page.locator('#upcoming-bill')).toContainText('€30.00');
  await expect(page.getByRole('button', { name: 'Pay now' })).toBeDisabled();
  const removeButtons = page.getByRole('button', { name: 'Remove' });
  await expect(removeButtons).toHaveCount(2);
  await expect(removeButtons.first()).toBeDisabled();
  await expect(removeButtons.last()).toBeDisabled();
  await expect(page.locator('#payment-remove-warning')).toHaveText('Pay the current balance before removing a card.');
  const title = await page.locator('#upcoming-bill-title').boundingBox();
  const amount = await page.locator('#upcoming-bill').boundingBox();
  expect(amount.x).toBeGreaterThan(title.x + title.width);
  await expect(page.locator('#billing-history')).toContainText('2026-11 — €5.00 — Paid');
  await expect(page.locator('#billing-history')).toContainText('2026-12 — €6.00 — Awaiting payment');
  await expect(page.locator('#billing-history')).toContainText('2027-01 — €4.00 — Draft — under review');
  await expect(page.locator('#billing-history').getByRole('link', { name: 'View or pay invoice' })).toHaveAttribute('href', 'https://invoice.stripe.com/i/open');
  await expect(page.locator('#billing-history').getByRole('link', { name: 'View invoice' }).locator('svg')).toHaveAttribute('aria-hidden', 'true');
  await expect(page.locator('#billing-history').getByRole('link')).toHaveCount(2);
  await page.getByText('Past usage estimates').click();
  await page.getByText('2026-11: estimated €10.00').click();
  await expect(page.locator('#usage-history')).toContainText('Tile (prod): peak 1 × €10.00 = €10.00');
  await page.getByText('2026-10: estimate unavailable').click();
  await expect(page.locator('#usage-history')).toContainText('This month requires review.');
});

test('copies a card billing address into the invoice form without saving or changing the default card', async ({ page }) => {
  const { calls, state } = await mockPayments(page);
  await page.goto('/payment-methods');
  const card = page.locator('.payment-card').filter({ hasText: '4444' });
  await card.getByRole('button', { name: 'Use for invoices' }).click();
  await expect(page.locator('#payment-billing [name="name"]')).toHaveValue('Alex');
  await expect(page.locator('#payment-billing [name="email"]')).toHaveValue('alex@example.test');
  await expect(page.locator('#payment-billing [name="line1"]')).toHaveValue('Second Street 2');
  await expect(page.locator('#payment-billing [name="city"]')).toHaveValue('Paris');
  await expect(page.locator('#payment-billing [name="country"]')).toHaveValue('FR');
  await expect(page.locator('#payment-message')).toContainText('Review and save');
  expect(calls.filter(call => call.endpoint === '/payment/billing')).toHaveLength(0);
  expect(state.cards.find(item => item.default).id).toBe('pm_one');
  await page.getByRole('button', { name: 'Save billing details' }).click();
  await expect(page.locator('#payment-message')).toHaveText('Billing details saved.');
  expect(calls.find(call => call.endpoint === '/payment/billing').body).toMatchObject({ name: 'Alex', email: 'alex@example.test', line1: 'Second Street 2', city: 'Paris', postal_code: '75001', country: 'FR' });
});

test('pay now requests an invoice when the balance and records are available', async ({ page }) => {
  const { calls } = await mockPayments(page, { upcoming: { snapshot_dates: ['2026-12-01'], missing_dates: [], total_cents: 500, has_instances: false } });
  await page.goto('/payment-methods');
  await page.getByRole('button', { name: 'Pay now' }).click();
  await expect(page.locator('#payment-message')).toHaveText('No outstanding invoice to pay.');
  expect(calls.find(call => call.endpoint === '/payment/pay-now').body).toEqual({});
});

test('pay now requires all instances to be deleted', async ({ page }) => {
  const options = { upcoming: { total_cents: 500, missing_dates: [], has_instances: true } };
  await mockPayments(page, options);
  await page.goto('/payment-methods');
  await expect(page.getByRole('button', { name: 'Pay now' })).toBeDisabled();
  await expect(page.locator('#payment-billing-warning')).toContainText('including stopped instances');
  options.upcoming.has_instances = false;
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
  await expect(page.getByRole('button', { name: 'Pay now' })).toBeEnabled();
});

test('pay now stays disabled when instance inventory cannot be checked', async ({ page }) => {
  await mockPayments(page, { upcoming: { total_cents: 500, missing_dates: [], has_instances: null } });
  await page.goto('/payment-methods');
  await expect(page.locator('#payment-billing-warning')).toContainText('Unable to check your instances');
  await expect(page.getByRole('button', { name: 'Pay now' })).toBeDisabled();
});

test('Stripe return is verified with the server and removed from the address', async ({ page }) => {
  const { calls } = await mockPayments(page);
  await page.goto('/payment-methods?session_id=cs_test_123');
  await expect(page.locator('#payment-message')).toHaveText('Card verified and saved.');
  expect(calls.find(call => call.endpoint === '/payment/setup/confirm').body).toEqual({ session_id: 'cs_test_123' });
  await expect(page).toHaveURL(/\/payment-methods$/);
  await expect(page.getByRole('button', { name: 'Add a card' })).toBeEnabled();
});

test('billing details collected during Stripe setup appear after returning', async ({ page }) => {
  await mockPayments(page, { confirmBilling: { name: 'Checkout Buyer', email: 'billing@example.test', address: { line1: 'Test Street 1', city: 'Brussels', postal_code: '1000', country: 'BE' } } });
  await page.goto('/payment-methods?session_id=cs_test_123');
  await expect(page.locator('#payment-message')).toHaveText('Card verified and saved.');
  await expect(page.locator('#payment-billing [name="name"]')).toHaveValue('Checkout Buyer');
  await expect(page.locator('#payment-billing [name="line1"]')).toHaveValue('Test Street 1');
  await expect(page.locator('#payment-billing [name="country"]')).toHaveValue('BE');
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

test('zero monthly price and empty history are displayed when no usage is recorded', async ({ page }) => {
  await mockPayments(page, { upcoming: { snapshot_dates: [], total_cents: 0, next_billing_date: '2027-01-01' }, history: { periods: [] }, invoices: [] });
  await page.goto('/payment-methods');
  await expect(page.locator('#upcoming-bill')).toHaveText('€0.00');
  await expect(page.getByRole('button', { name: 'Remove' }).first()).toBeEnabled();
  await expect(page.locator('#payment-remove-warning')).toBeHidden();
  await expect(page.locator('#billing-history')).toContainText('No invoices yet.');
  await page.getByText('Past usage estimates').click();
  await expect(page.locator('#usage-history')).toContainText('No past monthly usage recorded yet.');
});
test('invoice failure offers a retry without showing stale data', async ({ page }) => {
  const { calls } = await mockPayments(page, { invoiceFailure: true });
  await page.goto('/payment-methods');
  await expect(page.locator('#billing-history')).toContainText('Invoices are unavailable.');
  const before = calls.filter(call => call.endpoint === '/payment/invoices').length;
  await page.locator('#billing-history').getByRole('button', { name: 'Retry' }).click();
  await expect.poll(() => calls.filter(call => call.endpoint === '/payment/invoices').length).toBeGreaterThan(before);
});

test('checkout failures and last-card restrictions are visible to the buyer', async ({ page }) => {
  await mockPayments(page, { setupFailure: true, removeFailure: true, upcoming: { total_cents: 0, missing_dates: [] } });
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

test('card removal stays disabled if the current price cannot be checked', async ({ page }) => {
  await mockPayments(page, { upcomingFailure: true });
  await page.goto('/payment-methods');
  await expect(page.getByRole('button', { name: 'Remove' }).first()).toBeDisabled();
  await expect(page.locator('#payment-remove-warning')).toContainText('current price cannot be checked');
});

test('card removal becomes available when the balance returns to zero', async ({ page }) => {
  const options = { upcoming: { total_cents: 500, missing_dates: [] } };
  await mockPayments(page, options);
  await page.goto('/payment-methods');
  await expect(page.getByRole('button', { name: 'Remove' }).first()).toBeDisabled();
  options.upcoming.total_cents = 0;
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
  await expect(page.getByRole('button', { name: 'Remove' }).first()).toBeEnabled();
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
