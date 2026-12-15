const { test, expect } = require('@playwright/test');
const { createBillingDrafts } = require('../../lib/billing-drafts');
const { createPaymentGuard } = require('../../lib/payment-guard');
const { createBuyerPayments } = require('../../api/buyer-payments');
const { associationKey } = require('../../api/payment-customers');
const { registerBillingRoutes } = require('../../api/billing');

test.use({ trace: 'off' });
test('Stripe sandbox drafts, payment and last-card protection', async () => {
  let key = String(process.env.STRIPE_INTEGRATION_TEST_KEY || '').trim();
  if (!key && process.env.STRIPE_USE_LOCAL_STACK === '1') {
    const { execFileSync } = require('node:child_process');
    key = execFileSync('docker', ['compose', '-f', 'tests/integration/docker-compose.yml', 'exec', '-T', 'saashup', 'node', '-e', 'process.stdout.write(JSON.parse(require("fs").readFileSync("/data/stripe-settings.json")).secretKey || "")'], { encoding: 'utf8' }).trim();
  }
  test.skip(!key, 'Set STRIPE_INTEGRATION_TEST_KEY to a Stripe test-mode secret key.');
  if (!/^(sk|rk)_test_[A-Za-z0-9]+$/.test(key)) throw new Error('Stripe sandbox test requires a test-mode key.');
  const stripe = async (method, endpoint, data = {}) => {
    const response = await fetch(`https://api.stripe.com/v1${endpoint}`, { method, headers: { Authorization: `Bearer ${key}`, 'Stripe-Version': '2025-03-31.basil', ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) }, ...(method === 'POST' ? { body: new URLSearchParams(data).toString() } : {}), signal: AbortSignal.timeout(20000) });
    const result = await response.json();
    return { status: response.status, result };
  };
  const checked = async (...args) => { const response = await stripe(...args); if (response.status < 200 || response.status >= 300) throw new Error(`Stripe sandbox returned ${response.status}: ${response.result.error?.code || 'request_failed'}`); return response.result; };
  const accountInfo = await checked('GET', '/account');
  const account = { accountId: accountInfo.id, mode: 'test', secretKey: key };
  const identity = { issuer: 'https://sandbox.example', subject: `billing-${Date.now()}`, email: 'billing-integration@example.test' };
  const customer = await checked('POST', '/customers', { email: identity.email, name: 'SaaShup sandbox test' });
  expect(customer.livemode).toBe(false);
  const customerKey = associationKey(identity, account);
  const state = { stripe_customers: { [customerKey]: { customer_id: customer.id, account_id: account.accountId, mode: 'test', email: identity.email, verified_cards: [] } } };
  const customerStore = { read: async () => state, update: async mutate => mutate(state) };
  const stripeSettings = { read: () => account };
  const guard = createPaymentGuard(customerStore);
  const drafts = createBillingDrafts({ customerStore, stripeSettings, paymentGuard: guard });
  let lines = [{ profile: 'sandbox', template: 'Test application', count: 2, monthly_price_cents: 200 }];
  const month = '2026-01';
  try {
    const visa = await checked('POST', '/payment_methods/pm_card_visa/attach', { customer: customer.id });
    const other = await checked('POST', '/payment_methods/pm_card_mastercard/attach', { customer: customer.id });
    state.stripe_customers[customerKey].verified_cards.push(visa.id, other.id);
    await checked('POST', `/customers/${customer.id}`, { 'invoice_settings[default_payment_method]': visa.id });
    const snapshotStore = { months: async () => [], read: async () => ({ '2026-01-01': { date: '2026-01-01', instance_policy: 'owned', records: Array.from({ length: lines[0].count }, (_, index) => ({ instance_id: String(index), owner: identity.email, profile: lines[0].profile, template: lines[0].template, monthly_price_cents: lines[0].monthly_price_cents })) } }) };
    const express = require('express'); const request = require('supertest');
    const app = express(); app.use(express.json()); app.use((req, _res, next) => { req.paymentIdentity = identity; next(); });
    let hasInstances = true;
    const billing = registerBillingRoutes(app, { authorization: { requireProtectedLogin: (_req, _res, next) => next() }, store: snapshotStore, customerStore, stripeSettings, drafts, inventory: { hasInstances: async () => hasInstances }, now: () => new Date('2026-01-01T10:00:00Z') });
    const buyers = createBuyerPayments({ customers: { get: async () => ({ linked: true, customer_id: customer.id }) }, stripeSettings, readState: customerStore.read, writeState: customerStore.update, inventory: { hasInstances: async () => false }, paymentGuard: guard, billingObligations: billing.hasUnpaidObligations });

    const made = await drafts.prepare({ customerKey, month, lines });
    const draft = await checked('GET', `/invoices/${made.invoice_id}`);
    expect(draft).toMatchObject({ status: 'draft', auto_advance: false, collection_method: 'send_invoice', livemode: false });
    await checked('POST', `/invoices/${made.invoice_id}`, { description: 'Reviewed in sandbox' });
    const invoiceItemId = draft.lines.data[0].parent?.invoice_item_details?.invoice_item || draft.lines.data[0].invoice_item;
    if (!/^ii_[A-Za-z0-9]+$/.test(String(invoiceItemId || ''))) throw new Error('Stripe sandbox invoice has no editable item.');
    await checked('POST', `/invoiceitems/${invoiceItemId}`, { amount: '350' });
    expect((await checked('GET', `/invoices/${made.invoice_id}`)).description).toBe('Reviewed in sandbox');
    expect((await request(app).get('/payment/invoices').expect(200)).body.invoices).toEqual(expect.arrayContaining([expect.objectContaining({ id: made.invoice_id, month, status: 'draft', total: 350, url: null })]));
    expect((await drafts.prepare({ customerKey, month, lines })).invoice_id).toBeNull();
    await expect(buyers.remove(identity, other.id)).resolves.toEqual({ removed: true });
    await expect(buyers.remove(identity, visa.id)).rejects.toMatchObject({ status: 409 });

    await request(app).post('/payment/pay-now').send({}).expect(409);
    hasInstances = false;
    const pay = await request(app).post('/payment/pay-now').send({}).expect(200);
    expect(pay.body.url).toMatch(/^https:\/\/invoice\.stripe\.com\//);
    expect((await request(app).get('/payment/upcoming').expect(200)).body.total_cents).toBe(350);
    expect((await drafts.summary({ customerKey, month, lines })).total_cents).toBe(350);
    const declined = await checked('POST', '/payment_methods/pm_card_chargeCustomerFail/attach', { customer: customer.id });
    const failed = await stripe('POST', `/invoices/${made.invoice_id}/pay`, { payment_method: declined.id });
    expect(failed.status).toBe(402);
    expect(failed.result.error?.code).toBe('card_declined');
    expect((await checked('GET', `/invoices/${made.invoice_id}`)).status).toBe('open');
    expect((await checked('POST', `/invoices/${made.invoice_id}/pay`, { payment_method: visa.id })).status).toBe('paid');
    expect((await drafts.summary({ customerKey, month, lines })).total_cents).toBe(0);
    expect((await request(app).get('/payment/invoices').expect(200)).body.invoices).toEqual(expect.arrayContaining([expect.objectContaining({ id: made.invoice_id, status: 'paid', total: 350, url: expect.stringMatching(/^https:\/\/invoice\.stripe\.com\//) })]));
    expect((await request(app).get('/payment/upcoming').expect(200)).body.total_cents).toBe(0);
    lines = [{ ...lines[0], count: 3 }];
    const second = await drafts.prepare({ customerKey, month, lines });
    const secondInvoice = await checked('GET', `/invoices/${second.invoice_id}`);
    expect(secondInvoice.amount_due).toBe(200);
    await expect(buyers.remove(identity, visa.id)).rejects.toMatchObject({ status: 409 });
    await request(app).post('/payment/pay-now').send({}).expect(200);
    expect((await checked('POST', `/invoices/${second.invoice_id}/pay`, { payment_method: visa.id })).status).toBe('paid');
    await expect(buyers.remove(identity, visa.id)).resolves.toEqual({ removed: true });
  } finally {
    await stripe('DELETE', `/customers/${customer.id}`).catch(() => {});
  }
});
