const { createBillingDrafts } = require('../../lib/billing-drafts');
const { createPaymentGuard } = require('../../lib/payment-guard');

const customerKey = 'a'.repeat(64);
const account = { accountId: 'acct_123', mode: 'test', secretKey: 'sk_test_fake' };
const lines = [{ profile: 'prod', template: 'App', count: 2, monthly_price_cents: 200 }];
function fixture({ failAt = '' } = {}) {
  const state = { stripe_customers: { [customerKey]: { customer_id: 'cus_123', account_id: account.accountId, mode: account.mode } } };
  const customerStore = { read: async () => state, update: async mutate => mutate(state) };
  const calls = [];
  const drafts = createBillingDrafts({ customerStore, stripeSettings: { read: () => account }, paymentGuard: createPaymentGuard(customerStore), fetchImpl: async (url, options) => {
    calls.push({ url, options });
    if (!options.method) return { ok: true, json: async () => ({ id: 'in_123', customer: 'cus_123', status: 'paid', livemode: false }) };
    if (url.endsWith(failAt) && failAt) throw new Error('network timeout');
    return { ok: true, json: async () => url.endsWith('/invoices') ? { id: 'in_123', customer: 'cus_123', status: 'draft', livemode: false } : { id: 'ii_123', invoice: 'in_123', customer: 'cus_123', livemode: false } };
  } });
  return { drafts, state, calls };
}
test('reserves usage and creates a Stripe draft for manual review', async () => {
  const f = fixture();
  expect(await f.drafts.prepare({ customerKey, month: '2026-12', lines })).toEqual({ invoice_id: 'in_123', month: '2026-12' });
  const invoice = new URLSearchParams(f.calls[0].options.body);
  expect(Object.fromEntries(invoice)).toMatchObject({ customer: 'cus_123', collection_method: 'send_invoice', auto_advance: 'false' });
  const item = new URLSearchParams(f.calls[1].options.body);
  expect(Object.fromEntries(item)).toMatchObject({ invoice: 'in_123', amount: '400', currency: 'eur' });
  expect(f.state.stripe_customers[customerKey].billing_invoices).toEqual([expect.objectContaining({ month: '2026-12', lines: [expect.objectContaining(lines[0])], state: 'ready', invoice_id: 'in_123' })]);
  expect(await f.drafts.prepare({ customerKey, month: '2026-12', lines })).toEqual({ month: '2026-12', invoice_id: null });
  expect(f.calls).toHaveLength(3);
});
test('only adds usage above an earlier paid invoice in the same month', async () => {
  const f = fixture();
  await f.drafts.prepare({ customerKey, month: '2026-12', lines });
  await f.drafts.prepare({ customerKey, month: '2026-12', lines: [{ ...lines[0], count: 3 }] });
  const secondItem = new URLSearchParams(f.calls.at(-1).options.body);
  expect(secondItem.get('amount')).toBe('200');
});
test('pay now checks eligibility again under the finalization lock', async () => {
  const f = fixture();
  const checkEligibility = vi.fn(async () => { throw Object.assign(new Error('An instance exists'), { status: 409 }); });
  await expect(f.drafts.payNow({ customerKey, month: '2026-12', loadLines: async () => lines, checkEligibility })).rejects.toMatchObject({ status: 409 });
  expect(checkEligibility).toHaveBeenCalledOnce();
  expect(f.calls.some(call => call.url.endsWith('/finalize'))).toBe(false);
  expect(f.state.payment_global_lock).toBeUndefined();
});
test('an uncertain Stripe call leaves a reservation and refuses another attempt', async () => {
  const f = fixture({ failAt: '/invoiceitems' });
  await expect(f.drafts.prepare({ customerKey, month: '2026-12', lines })).rejects.toThrow('requires review');
  expect(f.state.stripe_customers[customerKey].billing_invoices[0]).toMatchObject({ state: 'preparing', invoice_id: 'in_123' });
  await expect(f.drafts.prepare({ customerKey, month: '2026-12', lines })).rejects.toMatchObject({ status: 409 });
  expect(f.calls).toHaveLength(2);
});
test('rejects invalid usage and customers without making a Stripe call', async () => {
  const f = fixture();
  await expect(f.drafts.prepare({ customerKey, month: '2026-12', lines: [{ ...lines[0], count: -1 }] })).rejects.toMatchObject({ status: 400 });
  await expect(f.drafts.prepare({ customerKey: 'b'.repeat(64), month: '2026-12', lines })).rejects.toThrow('customer is unavailable');
  expect(f.calls).toHaveLength(0);
});
test('pay now opens Stripe and keeps the invoice outstanding until Stripe marks it paid', async () => {
  const state = { stripe_customers: { [customerKey]: { customer_id: 'cus_123', account_id: account.accountId, mode: account.mode } } };
  const customerStore = { read: async () => state, update: async mutate => mutate(state) };
  let invoice;
  const calls = [];
  const drafts = createBillingDrafts({ customerStore, stripeSettings: { read: () => account }, paymentGuard: createPaymentGuard(customerStore), fetchImpl: async (url, opts) => {
    calls.push({ url, opts });
    let response;
    if (url.endsWith('/invoices') && opts.method === 'POST') { invoice = { id: 'in_123', customer: 'cus_123', livemode: false, status: 'draft', amount_due: 400, amount_remaining: 400 }; response = invoice; }
    else if (url.endsWith('/invoiceitems')) response = { id: 'ii_123', invoice: 'in_123', customer: 'cus_123', livemode: false };
    else if (url.endsWith('/finalize')) { invoice.status = 'open'; invoice.hosted_invoice_url = 'https://invoice.stripe.com/i/test'; response = invoice; }
    else response = invoice;
    return { ok: true, json: async () => ({ ...response }) };
  } });
  const args = { customerKey, month: '2026-12', loadLines: async () => lines };
  expect(await drafts.payNow(args)).toEqual({ url: 'https://invoice.stripe.com/i/test' });
  expect(await drafts.summary({ customerKey, month: '2026-12', lines })).toMatchObject({ total_cents: 400, uninvoiced_cents: 0, invoice_outstanding_cents: 400 });
  expect(await drafts.payNow(args)).toEqual({ url: 'https://invoice.stripe.com/i/test' });
  expect(calls.filter(call => call.url.endsWith('/invoices') && call.opts.method === 'POST')).toHaveLength(1);
  invoice.hosted_invoice_url = 'https://malicious.example/invoice';
  await expect(drafts.payNow(args)).rejects.toThrow('Stripe payment page is unavailable');
  invoice.status = 'paid'; invoice.amount_remaining = 0;
  expect(await drafts.summary({ customerKey, month: '2026-12', lines })).toMatchObject({ total_cents: 0 });
  expect(await drafts.summary({ customerKey, month: '2026-12', lines: [{ ...lines[0], count: 3 }] })).toMatchObject({ total_cents: 200 });
});
test('checks every Stripe invoice page, including invoices created outside SaaShup', async () => {
  const state = { stripe_customers: { [customerKey]: { customer_id: 'cus_123', account_id: account.accountId, mode: account.mode } } };
  const customerStore = { read: async () => state, update: async mutate => mutate(state) };
  let owed = true;
  const drafts = createBillingDrafts({ customerStore, stripeSettings: { read: () => account }, paymentGuard: createPaymentGuard(customerStore), fetchImpl: async url => {
    const cursor = new URL(url).searchParams.get('starting_after');
    const invoice = cursor ? { id: 'in_2', status: owed ? 'open' : 'paid', amount_remaining: owed ? 100 : 0 } : { id: 'in_1', status: 'paid', amount_remaining: 0 };
    return { ok: true, json: async () => ({ data: [{ ...invoice, customer: 'cus_123', livemode: false }], has_more: !cursor }) };
  } });
  expect(await drafts.hasOutstandingInvoices(customerKey)).toBe(true);
  owed = false;
  expect(await drafts.hasOutstandingInvoices(customerKey)).toBe(false);
});
test('invoice history returns current Stripe amounts and only safe finalized links across pages', async () => {
  const state = { stripe_customers: { [customerKey]: { customer_id: 'cus_123', account_id: account.accountId, mode: account.mode, billing_invoices: [{ invoice_id: 'in_1', month: '2026-12', state: 'ready' }, { invoice_id: 'in_hidden', month: '2026-12', state: 'preparing' }] } } };
  const store = { read: async () => state, update: async mutate => mutate(state) };
  let foreign = false;
  const drafts = createBillingDrafts({ customerStore: store, stripeSettings: { read: () => account }, paymentGuard: createPaymentGuard(store), fetchImpl: async url => {
    const cursor = new URL(url).searchParams.get('starting_after');
    const base = { customer: foreign ? 'cus_other' : 'cus_123', livemode: false, total: 500, currency: 'eur', created: 1794000000 };
    return { ok: true, json: async () => ({ data: cursor ? [
      { ...base, id: 'in_2', status: 'paid', hosted_invoice_url: 'https://malicious.test/i' },
      { ...base, id: 'in_hidden', status: 'draft' },
    ] : [{ ...base, id: 'in_1', status: 'open', hosted_invoice_url: 'https://invoice.stripe.com/i/abc' }], has_more: !cursor }) };
  } });
  expect(await drafts.listInvoices(customerKey)).toEqual([
    { id: 'in_1', month: '2026-12', created: 1794000000, status: 'open', total: 500, currency: 'eur', url: 'https://invoice.stripe.com/i/abc' },
    { id: 'in_2', month: null, created: 1794000000, status: 'paid', total: 500, currency: 'eur', url: null },
  ]);
  foreign = true;
  await expect(drafts.listInvoices(customerKey)).rejects.toThrow('require review');
});
