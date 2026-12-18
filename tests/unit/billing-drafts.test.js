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
  invoice.hosted_invoice_url = 'not a URL';
  await expect(drafts.payNow(args)).rejects.toThrow('Stripe payment page is unavailable');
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

test('fails closed when invoice status or invoice listing cannot be fetched', async () => {
  const f = fixture();
  f.state.stripe_customers[customerKey].billing_invoices = [{ month: '2026-12', state: 'ready', invoice_id: 'in_123', lines }];
  const customerStore = { read: async () => f.state, update: async mutate => mutate(f.state) };
  const drafts = createBillingDrafts({ customerStore, stripeSettings: { read: () => account }, paymentGuard: createPaymentGuard(customerStore), fetchImpl: async () => { throw new Error('private network error'); } });
  await expect(drafts.summary({ customerKey, month: '2026-12', lines })).rejects.toThrow('Stripe invoice status is unavailable');
  await expect(drafts.hasOutstandingInvoices(customerKey)).rejects.toThrow('Stripe invoices are unavailable');
});

test('pay now refuses uncollectible invoices and reports when all invoices are paid', async () => {
  const f = fixture();
  f.state.stripe_customers[customerKey].billing_invoices = [{ month: '2026-12', state: 'ready', operation_id: 'op', invoice_id: 'in_123', lines }];
  const customerStore = { read: async () => f.state, update: async mutate => mutate(f.state) };
  let status = 'uncollectible';
  const drafts = createBillingDrafts({ customerStore, stripeSettings: { read: () => account }, paymentGuard: createPaymentGuard(customerStore), fetchImpl: async () => ({ ok: true, json: async () => ({ id: 'in_123', customer: 'cus_123', status, livemode: false }) }) });
  const args = { customerKey, month: '2026-12', loadLines: async () => lines };
  await expect(drafts.payNow(args)).rejects.toMatchObject({ status: 409, message: 'An invoice requires administrator review.' });
  status = 'paid';
  expect(await drafts.payNow(args)).toEqual({ paid: true });
});

test('rejects duplicate customers and malformed invoice pagination', async () => {
  const f = fixture();
  const customerStore = { read: async () => f.state, update: async mutate => mutate(f.state) };
  let body = { data: [], has_more: true };
  const drafts = createBillingDrafts({ customerStore, stripeSettings: { read: () => account }, paymentGuard: createPaymentGuard(customerStore), fetchImpl: async () => ({ ok: true, json: async () => body }) });
  f.state.stripe_customers['b'.repeat(64)] = { ...f.state.stripe_customers[customerKey] };
  await expect(drafts.listInvoices(customerKey)).rejects.toThrow('association requires review');
  delete f.state.stripe_customers['b'.repeat(64)];
  await expect(drafts.listInvoices(customerKey)).rejects.toThrow('invoices are incomplete');
  body = { data: [], has_more: 'yes' };
  await expect(drafts.listInvoices(customerKey)).rejects.toThrow('invoices require review');
});

test('validates billing reservations, customer associations and invoice records', async () => {
  const f = fixture();
  for (const invalid of [
    { customerKey: 'invalid', month: '2026-12', lines },
    { customerKey, month: '2026-13', lines },
    { customerKey, month: '2026-12', loadLines: async () => null },
    { customerKey, month: '2026-12', lines: [lines[0], lines[0]] },
    { customerKey, month: '2026-12', lines: [{ ...lines[0], count: Number.MAX_SAFE_INTEGER }] },
  ]) await expect(f.drafts.prepare(invalid)).rejects.toMatchObject({ status: 400 });
  const original = f.state.stripe_customers[customerKey];
  original.billing_invoices = [{ month: '2026-12', state: 'ready', invoice_id: 'invalid', lines }];
  await expect(f.drafts.prepare({ customerKey, month: '2026-12', lines })).rejects.toThrow('Invalid recorded invoice');
  original.billing_invoices = [{ state: 'preparing' }];
  await expect(f.drafts.summary({ customerKey, month: '2026-12', lines })).rejects.toThrow('incomplete invoice');
  delete f.state.stripe_customers[customerKey];
  await expect(f.drafts.summary({ customerKey, month: '2026-12', lines })).rejects.toThrow('customer is unavailable');
  await expect(f.drafts.listInvoices(customerKey)).rejects.toThrow('customer is unavailable');
});

test('does not trust rejected or mismatched Stripe draft and invoice-item responses', async () => {
  for (const scenario of ['rejected', 'wrong-customer', 'wrong-item']) {
    const state = { stripe_customers: { [customerKey]: { customer_id: 'cus_123', account_id: account.accountId, mode: account.mode } } };
    const store = { read: async () => state, update: async mutate => mutate(state) };
    const drafts = createBillingDrafts({ customerStore: store, stripeSettings: { read: () => account }, paymentGuard: createPaymentGuard(store), fetchImpl: async url => ({
      ok: scenario !== 'rejected', json: async () => url.endsWith('/invoices')
        ? { id: 'in_123', customer: scenario === 'wrong-customer' ? 'cus_other' : 'cus_123', status: 'draft', livemode: false }
        : { id: 'ii_123', customer: 'cus_other', invoice: 'in_123', livemode: false },
    }) });
    await expect(drafts.prepare({ customerKey, month: '2026-12', lines })).rejects.toThrow('requires review');
    expect(state.stripe_customers[customerKey].billing_invoices[0].state).toBe('preparing');
  }
});

test('rejects invalid invoice amounts, details and duplicate pages', async () => {
  const f = fixture();
  const store = { read: async () => f.state, update: async mutate => mutate(f.state) };
  let invoice = { id: 'in_1', customer: 'cus_123', livemode: false, status: 'draft', amount_due: -1, total: 500, currency: 'eur', created: 1794000000 };
  let page = { data: [invoice], has_more: false };
  const drafts = createBillingDrafts({ customerStore: store, stripeSettings: { read: () => account }, paymentGuard: createPaymentGuard(store), fetchImpl: async () => ({ ok: true, json: async () => page }) });
  await expect(drafts.hasOutstandingInvoices(customerKey)).rejects.toThrow('amount requires review');
  invoice.amount_due = 0;
  expect(await drafts.hasOutstandingInvoices(customerKey)).toBe(false);
  invoice.currency = 'invalid';
  await expect(drafts.listInvoices(customerKey)).rejects.toThrow('details require review');
  invoice.currency = 'eur';
  f.state.stripe_customers[customerKey].billing_invoices = [{ state: 'preparing' }];
  await expect(drafts.listInvoices(customerKey)).rejects.toThrow('Billing records require review');
  f.state.stripe_customers[customerKey].billing_invoices = {};
  await expect(drafts.listInvoices(customerKey)).rejects.toThrow('Billing records require review');
  delete f.state.stripe_customers[customerKey].billing_invoices;
  page = { data: [invoice], has_more: true };
  await expect(drafts.listInvoices(customerKey)).rejects.toThrow('invoices require review');
});

test('void invoices do not reserve usage and invalid invoice data requires review', async () => {
  const f = fixture();
  const customer = f.state.stripe_customers[customerKey];
  customer.billing_invoices = [{ month: '2026-12', state: 'ready', invoice_id: 'in_123', lines }];
  const store = { read: async () => f.state, update: async mutate => mutate(f.state) };
  let invalid = true;
  const drafts = createBillingDrafts({ customerStore: store, stripeSettings: { read: () => account }, paymentGuard: createPaymentGuard(store), fetchImpl: async (_url, options) => {
    if (!options.method) return { ok: true, json: async () => ({ id: 'in_123', customer: invalid ? 'cus_other' : 'cus_123', status: 'void', livemode: false }) };
    return { ok: true, json: async () => options.body.includes('collection_method=') ? { id: 'in_456', customer: 'cus_123', status: 'draft', livemode: false } : { id: 'ii_456', customer: 'cus_123', invoice: 'in_456', livemode: false } };
  } });
  await expect(drafts.prepare({ customerKey, month: '2026-12', lines })).rejects.toThrow('invoice status requires review');
  invalid = false;
  expect(await drafts.summary({ customerKey, month: '2026-12', lines })).toMatchObject({ uninvoiced_cents: 400, total_cents: 400 });
  expect(await drafts.prepare({ customerKey, month: '2026-12', lines })).toMatchObject({ invoice_id: 'in_456' });
});

test('rejects invalid Stripe settings and overflow in the combined usage amount', async () => {
  const f = fixture();
  const store = { read: async () => f.state, update: async mutate => mutate(f.state) };
  const drafts = createBillingDrafts({ customerStore: store, stripeSettings: { read: () => ({ ...account, secretKey: '' }) }, paymentGuard: createPaymentGuard(store) });
  await expect(drafts.prepare({ customerKey, month: '2026-12', lines })).rejects.toThrow('Stripe is not configured');
  const excessive = [{ ...lines[0], count: Number.MAX_SAFE_INTEGER, monthly_price_cents: 1 }, { ...lines[0], template: 'Other', count: 1, monthly_price_cents: 1 }];
  await expect(f.drafts.prepare({ customerKey, month: '2026-12', lines: excessive })).rejects.toThrow('Billing amount is too large');
  expect(f.calls).toHaveLength(0);
});

test.each([
  ['customer disappears', 1, customer => { customer.account_id = 'acct_changed'; }, 'Stripe customer is unavailable'],
  ['ledger is corrupted', 1, customer => { customer.billing_invoices = {}; }, 'Billing records require review'],
  ['another invoice is preparing', 1, customer => { customer.billing_invoices = [{ state: 'preparing' }]; }, 'incomplete invoice'],
  ['customer changes', 1, customer => { customer.customer_id = 'cus_changed'; }, 'Stripe customer changed'],
  ['reservation disappears after draft', 2, customer => { customer.billing_invoices = []; }, 'Billing reservation changed'],
  ['reservation changes before completion', 3, customer => { customer.billing_invoices[0].invoice_id = 'in_other'; }, 'Billing reservation changed'],
])('fails safely if %s during draft preparation', async (_label, targetUpdate, mutateCustomer, error) => {
  const f = fixture(); let updates = 0; let releases = 0;
  const store = { read: async () => f.state, update: async mutate => { if (++updates === targetUpdate) mutateCustomer(f.state.stripe_customers[customerKey]); return mutate(f.state); } };
  const drafts = createBillingDrafts({ customerStore: store, stripeSettings: { read: () => account }, paymentGuard: { acquireGlobal: async () => async () => { releases++; } }, fetchImpl: async url => ({ ok: true, json: async () => url.endsWith('/invoices') ? { id: 'in_123', customer: 'cus_123', status: 'draft', livemode: false } : { id: 'ii_123', customer: 'cus_123', invoice: 'in_123', livemode: false } }) });
  await expect(drafts.prepare({ customerKey, month: '2026-12', lines })).rejects.toThrow(error);
  expect(releases).toBe(1);
});

test('validates recorded invoice IDs and outstanding amounts, including overflow', async () => {
  const f = fixture(); const customer = f.state.stripe_customers[customerKey];
  const store = { read: async () => f.state, update: async mutate => mutate(f.state) };
  let amount = -1; let status = 'open';
  const drafts = createBillingDrafts({ customerStore: store, stripeSettings: { read: () => account }, paymentGuard: createPaymentGuard(store), fetchImpl: async url => ({ ok: true, json: async () => ({ id: url.split('/').at(-1), customer: 'cus_123', status, livemode: false, amount_remaining: amount, amount_due: amount }) }) });
  customer.billing_invoices = [{ state: 'ready' }];
  await expect(drafts.summary({ customerKey, month: '2026-12', lines })).rejects.toThrow('Invalid recorded invoice');
  customer.billing_invoices = [{ state: 'ready', invoice_id: 'in_1', month: '2026-11', lines: [] }];
  await expect(drafts.summary({ customerKey, month: '2026-12', lines })).rejects.toThrow('invoice amount requires review');
  amount = Number.MAX_SAFE_INTEGER;
  customer.billing_invoices.push({ state: 'ready', invoice_id: 'in_2', month: '2026-11', lines: [] });
  await expect(drafts.summary({ customerKey, month: '2026-12', lines })).rejects.toThrow('Billing amount is too large');
  customer.billing_invoices.pop();
  await expect(drafts.summary({ customerKey, month: '2026-12', lines })).rejects.toThrow('Billing amount is too large');
  status = 'draft'; amount = 100;
  expect(await drafts.summary({ customerKey, month: '2026-12', lines })).toMatchObject({ invoice_outstanding_cents: 100, total_cents: 500 });
});

test.each(['customer', 'ledger', 'finalize'])('pay now refuses a changed %s', async scenario => {
  const f = fixture(); let locks = 0;
  const customer = f.state.stripe_customers[customerKey];
  customer.billing_invoices = [{ state: 'ready', invoice_id: 'in_123', operation_id: 'op', month: '2026-12', lines }];
  const store = { read: async () => f.state, update: async mutate => mutate(f.state) };
  const drafts = createBillingDrafts({ customerStore: store, stripeSettings: { read: () => account }, paymentGuard: { acquireGlobal: async () => { if (++locks === 2) { if (scenario === 'customer') customer.mode = 'live'; if (scenario === 'ledger') customer.billing_invoices = [{ state: 'preparing' }]; } return async () => {}; } }, fetchImpl: async (_url, options) => ({ ok: true, json: async () => ({ id: 'in_123', customer: options.method ? 'cus_other' : 'cus_123', status: options.method ? 'open' : 'draft', livemode: false }) }) });
  await expect(drafts.payNow({ customerKey, month: '2026-12', loadLines: async () => lines })).rejects.toThrow(scenario === 'customer' ? 'customer is unavailable' : scenario === 'ledger' ? 'incomplete invoice' : 'Finalized invoice requires review');
});
