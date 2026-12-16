const { test, expect } = require('@playwright/test');

test.use({ trace: 'off' });
if (process.env.STRIPE_CAPTCHA_INTERACTIVE === '1') test.use({ headless: false });
test('buyer pays a Stripe invoice from billing history and sees it marked paid', async ({ browser, request }) => {
  test.setTimeout(240_000);
  test.skip(process.env.INTEGRATION_FRESH_STACK === '1' && process.env.STRIPE_HOSTED_BROWSER_TEST !== '1', 'Run the hosted Stripe browser test separately; CAPTCHA can require a human.');
  let key = String(process.env.STRIPE_INTEGRATION_TEST_KEY || '').trim();
  if (!key && process.env.STRIPE_USE_LOCAL_STACK === '1') {
    const { execFileSync } = require('node:child_process');
    key = execFileSync('docker', ['compose', '-f', 'tests/integration/docker-compose.yml', 'exec', '-T', 'saashup', 'node', '-e', 'process.stdout.write(JSON.parse(require("fs").readFileSync("/data/stripe-settings.json")).secretKey || "")'], { encoding: 'utf8' }).trim();
  }
  test.skip(!key, 'Set STRIPE_INTEGRATION_TEST_KEY to a Stripe test-mode secret key.');
  test.skip(process.env.STRIPE_CAPTCHA_INTERACTIVE === '1' && Boolean(process.env.CI), 'Interactive CAPTCHA verification requires a human and a headed browser.');
  if (!/^(sk|rk)_test_[A-Za-z0-9]+$/.test(key)) throw new Error('Stripe sandbox test requires a test-mode key.');
  const stripe = async (method, endpoint, data = {}) => {
    const response = await fetch(`https://api.stripe.com/v1${endpoint}`, { method, headers: { Authorization: `Bearer ${key}`, 'Stripe-Version': '2025-03-31.basil', ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) }, ...(method === 'POST' ? { body: new URLSearchParams(data).toString() } : {}), signal: AbortSignal.timeout(20000) });
    const result = await response.json();
    if (!response.ok) throw new Error(`Stripe sandbox returned ${response.status}: ${result.error?.code || 'request_failed'}`);
    return result;
  };
  const keycloak = String(process.env.INTEGRATION_KEYCLOAK_HOST_URL || `http://127.0.0.1:${process.env.INTEGRATION_KEYCLOAK_PORT || '8083'}`).replace(/\/$/, '');
  const realm = process.env.INTEGRATION_KEYCLOAK_REALM || 'integration-realm';
  const token = await request.post(`${keycloak}/realms/master/protocol/openid-connect/token`, { form: { grant_type: 'password', client_id: 'admin-cli', username: process.env.INTEGRATION_KEYCLOAK_ADMIN || 'admin', password: process.env.INTEGRATION_KEYCLOAK_PASSWORD || 'admin' } });
  expect(token.ok()).toBe(true);
  const headers = { Authorization: `Bearer ${(await token.json()).access_token}` };
  const name = `invoice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const email = `${name}@example.test`;
  const created = await request.post(`${keycloak}/admin/realms/${encodeURIComponent(realm)}/users`, { headers, data: { username: name, email, firstName: 'Invoice', lastName: 'Test', emailVerified: true, enabled: true, credentials: [{ type: 'password', value: 'integration-only', temporary: false }] } });
  expect(created.status()).toBe(201);
  const buyerId = new URL(created.headers().location).pathname.split('/').at(-1);
  const context = await browser.newContext();
  const buyer = await context.newPage();
  let customerId; let invoiceId;
  try {
    await buyer.goto('/login');
    await buyer.locator('#username').fill(name);
    await buyer.locator('#password').fill('integration-only');
    await buyer.locator('#kc-login').click();
    await expect(buyer).toHaveURL(new RegExp(`^${(process.env.INTEGRATION_APP_URL || 'http://127.0.0.1:3000').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/$`));
    const linked = await buyer.request.post('/payment/customer', { data: {} });
    expect(linked.ok()).toBe(true);
    customerId = (await linked.json()).customer_id;
    if (!/^cus_[A-Za-z0-9]+$/.test(String(customerId || ''))) throw new Error('The local buyer has no Stripe customer.');
    await stripe('POST', `/customers/${customerId}`, { name: 'Invoice Test', email });
    const invoice = await stripe('POST', '/invoices', { customer: customerId, collection_method: 'send_invoice', days_until_due: '30', auto_advance: 'false', description: `SaaShup integration ${name}` });
    expect(invoice.livemode).toBe(false); invoiceId = invoice.id;
    await stripe('POST', '/invoiceitems', { customer: customerId, invoice: invoiceId, currency: 'eur', amount: '237', description: 'Integration test invoice' });
    await stripe('POST', `/invoices/${invoiceId}/finalize`, { auto_advance: 'false' });

    await buyer.goto('/payment-methods');
    const row = buyer.locator('#billing-history .payment-invoice').filter({ hasText: '€2.37' });
    await expect(row).toContainText('Awaiting payment', { timeout: 30000 });
    const popupPromise = context.waitForEvent('page');
    await row.getByRole('link', { name: 'View or pay invoice' }).click();
    const payment = await popupPromise;
    payment.setDefaultTimeout(20000);
    await payment.waitForLoadState('domcontentloaded');
    expect(new URL(payment.url()).hostname).toBe('invoice.stripe.com');
    let paymentMethodFrame;
    await expect.poll(async () => {
      for (const frame of payment.frames()) {
        try { if (await frame.getByText('Card', { exact: true }).isVisible()) { paymentMethodFrame = frame; return true; } } catch { /* Stripe may replace a frame during loading. */ }
      }
      return false;
    }, { timeout: 45000, message: 'Stripe hosted invoice should offer card payment' }).toBe(true);
    await paymentMethodFrame.getByText('Card', { exact: true }).click();
    console.log('Selected card payment on the Stripe test invoice.');
    let cardFrame;
    await expect.poll(async () => {
      for (const frame of payment.frames()) {
        try { if (await frame.locator('input[autocomplete="cc-number"], input[name="cardnumber"]').count()) { cardFrame = frame; return true; } } catch { /* Stripe may replace a frame during loading. */ }
      }
      return false;
    }, { timeout: 45000, message: 'Stripe hosted invoice should show a card form' }).toBe(true);
    await cardFrame.locator('input[autocomplete="cc-number"], input[name="cardnumber"]').first().fill('4242424242424242');
    await cardFrame.locator('input[autocomplete="cc-exp"], input[name="exp-date"]').first().fill('1234');
    await cardFrame.locator('input[autocomplete="cc-csc"], input[name="cvc"]').first().fill('123');
    console.log('Entered Stripe test-card details.');
    const postal = cardFrame.locator('input[autocomplete="postal-code"], input[name="postal"]');
    if (await postal.count() && await postal.first().isVisible()) await postal.first().fill('1000');
    await payment.getByRole('button', { name: 'Pay', exact: true }).click();
    console.log('Submitted the Stripe test payment.');
    if (process.env.STRIPE_CAPTCHA_INTERACTIVE === '1') {
      console.log('Complete the Stripe CAPTCHA if shown, then resume the test in the Playwright Inspector.');
      await payment.pause();
    }
    try { await expect.poll(async () => (await stripe('GET', `/invoices/${invoiceId}`)).status, { timeout: 45000 }).toBe('paid'); }
    catch (error) {
      for (const frame of payment.frames()) {
        const origin = (() => { try { return new URL(frame.url()).origin; } catch { return ''; } })();
        if (origin.includes('hcaptcha')) {
          const text = await frame.locator('body').innerText().catch(() => '');
          if (text.includes('Verify')) console.error('Stripe CAPTCHA requires attention; the hosted payment may need a human.');
        }
        if (origin === 'https://js.stripe.com') {
          const invalid = await frame.locator('[aria-invalid="true"]').count().catch(() => 0);
          const text = (await frame.locator('body').innerText().catch(() => '')).slice(0, 200);
          if (invalid || text) console.error(`Stripe payment form: ${text}; invalid fields: ${invalid}`);
        }
      }
      throw error;
    }
    await payment.close();
    await buyer.reload();
    await expect(buyer.locator('#billing-history .payment-invoice').filter({ hasText: '€2.37' })).toContainText('Paid', { timeout: 30000 });
  } finally {
    await context.close();
    if (invoiceId) {
      try { const invoice = await stripe('GET', `/invoices/${invoiceId}`); if (invoice.status === 'open') await stripe('POST', `/invoices/${invoiceId}/void`); } catch { /* Continue cleaning up the test user. */ }
    }
    if (customerId && process.env.STRIPE_USE_LOCAL_STACK === '1') {
      const { execFileSync } = require('node:child_process');
      const cleanup = `const fs=require('fs');const scope=JSON.parse(fs.readFileSync('/data/shared-storage-scope.json'));const state=JSON.parse(fs.readFileSync('/data/app-state.json'));let profiles=state.config.profiles;if(typeof profiles==='string')profiles=JSON.parse(profiles);const config={...profiles[scope.profile],...scope};const {createCustomerStore}=require('./lib/customer-store');const {PaaShupClient}=require('./lib/paashup');const store=createCustomerStore({selectedProfileConfig:()=>config,PaaShupClient,dataPath:'/data'});store.update(s=>{for(const [k,v] of Object.entries(s.stripe_customers||{})){if(v.customer_id===process.argv[1]&&v.email===process.argv[2])delete s.stripe_customers[k]}}).catch(()=>{process.exitCode=1});`;
      try { execFileSync('docker', ['compose', '-f', 'tests/integration/docker-compose.yml', 'exec', '-T', 'saashup', 'node', '-e', cleanup, customerId, email], { stdio: 'ignore' }); }
      catch { console.error('Could not remove the temporary PaaShup customer association.'); }
    }
    if (customerId) await stripe('DELETE', `/customers/${customerId}`).catch(() => {});
    await request.delete(`${keycloak}/admin/realms/${encodeURIComponent(realm)}/users/${encodeURIComponent(buyerId)}`, { headers }).catch(() => {});
  }
});
