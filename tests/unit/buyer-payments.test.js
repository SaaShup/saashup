const { createBuyerPayments } = require('../../api/buyer-payments');
const { associationKey } = require('../../api/payment-customers');
const identity = { issuer: 'https://id.test', subject: 'user1', email: 'user@example.test' };
const account = { accountId: 'acct_123', mode: 'test', secretKey: 'sk_test_secret' };
function setup(options = {}) {
  const key = associationKey(identity, account);
  let state = { stripe_customers: { [key]: { customer_id: 'cus_123', email: identity.email, account_id: account.accountId, mode: account.mode, verified_cards: [] } } };
  let sessionCustomer = 'cus_123'; let intentStatus = 'succeeded'; let billingAddress = {}; let methods = [{ id: 'pm_123', customer: 'cus_123', type: 'card', card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030 } }];
  const calls = [];
  const service = createBuyerPayments({ customers: { get: () => ({ linked: options.linked !== false, customer_id: 'cus_123' }), ensure: async () => ({ customer_id: 'cus_123' }) }, stripeSettings: { read: () => options.account || account }, readState: () => state, writeState: fn => { state = fn(state); }, inventory: options.inventory || { hasInstances: async () => false }, paymentGuard: options.paymentGuard || { acquire: () => () => {} }, billingObligations: Object.hasOwn(options, 'billingObligations') ? options.billingObligations : async () => false, publicBaseUrl: options.publicBaseUrl === undefined ? 'http://localhost:3000' : options.publicBaseUrl, fetchImpl: async (url, requestOptions) => {
    calls.push({ url, options: requestOptions }); const parsed = new URL(url); if (options.failDetach && parsed.pathname.endsWith('/detach')) throw new Error('timeout'); let result;
    if (options.respond) { const override = options.respond(parsed, requestOptions); if (override) return override; }
    if (parsed.pathname === '/v1/checkout/sessions' && requestOptions.method === 'POST') result = { url: 'https://checkout.stripe.com/c/pay/cs_test_123' };
    else if (parsed.pathname === '/v1/checkout/sessions/cs_test_123') result = { customer: sessionCustomer, mode: 'setup', status: 'complete', setup_intent: 'seti_123' };
    else if (parsed.pathname === '/v1/setup_intents/seti_123') result = { customer: 'cus_123', status: intentStatus, payment_method: 'pm_123' };
    else if (parsed.pathname === '/v1/payment_methods/pm_123') result = methods[0];
    else if (parsed.pathname === '/v1/payment_methods') result = { data: methods, has_more: false };
    else if (parsed.pathname === '/v1/customers/cus_123') result = { invoice_settings: { default_payment_method: 'pm_123' }, name: 'Buyer', email: 'user@example.test', address: billingAddress };
    else result = {};
    return { ok: true, json: async () => result };
  } });
  return { service, calls, state: () => state, setCustomer: value => { sessionCustomer = value; }, setStatus: value => { intentStatus = value; }, setAddress: value => { billingAddress = value; }, setMethods: value => { methods = value; } };
}
test('setup uses Stripe Checkout and verifies the session, intent, card and customer', async () => {
  const f = setup(); expect((await f.service.begin(identity)).url).toContain('checkout.stripe.com');
  expect(f.calls[0].options.headers['Stripe-Version']).toBe('2025-03-31.basil');
  expect(new URLSearchParams(f.calls[0].options.body).get('billing_address_collection')).toBe('required');
  f.setCustomer('cus_other'); await expect(f.service.confirm(identity, 'cs_test_123')).rejects.toThrow('not completed');
  f.setCustomer('cus_123'); f.setStatus('requires_action'); await expect(f.service.confirm(identity, 'cs_test_123')).rejects.toThrow('not completed');
  f.setStatus('succeeded'); expect(await f.service.confirm(identity, 'cs_test_123')).toEqual({ verified: true });
  expect((await f.service.list(identity)).cards).toMatchObject([{ id: 'pm_123', last4: '4242', default: true }]);
  expect(await f.service.remove(identity, 'pm_123')).toEqual({ removed: true });
});
test('checkout card billing details fill an empty customer invoice address', async () => {
  const address = { line1: 'Test Street 1', line2: 'Floor 2', city: 'Brussels', postal_code: '1000', country: 'BE' };
  const f = setup({ respond: (path, options) => {
    if (path.pathname === '/v1/payment_methods/pm_123') return { ok: true, json: async () => ({ id: 'pm_123', customer: 'cus_123', type: 'card', billing_details: { name: 'Checkout Buyer', email: 'billing@example.test', address } }) };
    if (path.pathname === '/v1/customers/cus_123' && options.method === 'GET') return { ok: true, json: async () => ({ invoice_settings: {}, address: null }) };
    return null;
  } });
  await f.service.confirm(identity, 'cs_test_123');
  const update = f.calls.find(call => call.options.method === 'POST' && call.url.endsWith('/customers/cus_123'));
  expect(Object.fromEntries(new URLSearchParams(update.options.body))).toEqual({
    'invoice_settings[default_payment_method]': 'pm_123', name: 'Checkout Buyer', email: 'billing@example.test',
    'address[line1]': 'Test Street 1', 'address[line2]': 'Floor 2', 'address[city]': 'Brussels', 'address[postal_code]': '1000', 'address[country]': 'BE',
  });
});
test('card listing includes only the verified cards and their own billing details', async () => {
  const f = setup();
  await f.service.confirm(identity, 'cs_test_123');
  f.setMethods([
    { id: 'pm_123', customer: 'cus_123', type: 'card', card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030 }, billing_details: { name: 'Card Buyer', email: 'card@example.test', address: { line1: 'Card Street', city: 'Paris', postal_code: '75001', country: 'FR' } } },
    { id: 'pm_unverified', customer: 'cus_123', type: 'card', card: { brand: 'visa', last4: '0000' }, billing_details: { name: 'Hidden' } },
  ]);
  const result = await f.service.list(identity);
  expect(result.cards).toHaveLength(1);
  expect(result.cards[0].billing).toMatchObject({ name: 'Card Buyer', email: 'card@example.test', address: { line1: 'Card Street', city: 'Paris', postal_code: '75001', country: 'FR' } });
});

test('a second card does not replace existing customer invoice details', async () => {
  const f = setup({ respond: (path, options) => {
    if (path.pathname === '/v1/payment_methods/pm_123') return { ok: true, json: async () => ({ id: 'pm_123', customer: 'cus_123', type: 'card', billing_details: { name: 'Other Cardholder', email: 'other@example.test', address: { line1: 'Other Street', city: 'Paris', postal_code: '75001', country: 'FR' } } }) };
    if (path.pathname === '/v1/customers/cus_123' && options.method === 'GET') return { ok: true, json: async () => ({ name: 'Invoice Buyer', email: 'invoice@example.test', address: { line1: 'Main Street', city: 'Brussels', postal_code: '1000', country: 'BE' }, invoice_settings: { default_payment_method: 'pm_existing' } }) };
    return null;
  } });
  await f.service.confirm(identity, 'cs_test_123');
  expect(f.calls.some(call => call.options.method === 'POST' && call.url.endsWith('/customers/cus_123'))).toBe(false);
});

test('does not replace a partial invoice address or copy an incomplete card address', async () => {
  const f = setup({ respond: (path, options) => {
    if (path.pathname === '/v1/payment_methods/pm_123') return { ok: true, json: async () => ({ id: 'pm_123', customer: 'cus_123', type: 'card', billing_details: { address: { line1: 'Other Street', city: 'Paris', postal_code: '75001', country: 'FR' } } }) };
    if (path.pathname === '/v1/customers/cus_123' && options.method === 'GET') return { ok: true, json: async () => ({ name: 'Buyer', email: 'user@example.test', address: { country: 'BE' }, invoice_settings: { default_payment_method: 'pm_123' } }) };
    return null;
  } });
  await f.service.confirm(identity, 'cs_test_123');
  expect(f.calls.some(call => call.options.method === 'POST' && call.url.endsWith('/customers/cus_123'))).toBe(false);
});
test('checkout completes a matching partial invoice address without replacing it', async () => {
  const f = setup({ respond: (path, options) => {
    if (path.pathname === '/v1/payment_methods/pm_123') return { ok: true, json: async () => ({ id: 'pm_123', customer: 'cus_123', type: 'card', billing_details: { address: { line1: 'Test Street', city: 'Brussels', postal_code: '1000', country: 'BE' } } }) };
    if (path.pathname === '/v1/customers/cus_123' && options.method === 'GET') return { ok: true, json: async () => ({ name: 'Buyer', email: 'user@example.test', address: { country: 'BE' }, invoice_settings: { default_payment_method: 'pm_123' } }) };
    return null;
  } });
  await f.service.confirm(identity, 'cs_test_123');
  const update = f.calls.find(call => call.options.method === 'POST' && call.url.endsWith('/customers/cus_123'));
  expect(Object.fromEntries(new URLSearchParams(update.options.body))).toEqual({ 'address[line1]': 'Test Street', 'address[city]': 'Brussels', 'address[postal_code]': '1000' });
});
test('rejects foreign cards and validates billing details', async () => {
  const f = setup(); await f.service.confirm(identity, 'cs_test_123');
  await expect(f.service.defaultCard(identity, 'pm_other')).rejects.toThrow('not found');
  await expect(f.service.billing(identity, { name: 'Buyer' })).rejects.toThrow('complete');
  expect(await f.service.billing(identity, { name: 'Buyer', email: 'buyer@example.test', line1: 'Street', city: 'Brussels', postal_code: '1000', country: 'BE' })).toEqual({ updated: true });
});

test('billing updates normalize address fields and reject incomplete addresses before contacting Stripe', async () => {
  const f = setup();
  for (const address of [
    { name: '', email: 'buyer@example.test', line1: 'Street', city: 'Brussels', postal_code: '1000', country: 'BE' },
    { name: 'Buyer', email: 'buyer@example.test', line1: 'Street', city: 'Brussels', postal_code: '1000', country: 'BEL' },
  ]) await expect(f.service.billing(identity, address)).rejects.toThrow('complete');
  expect(f.calls).toHaveLength(0);
  await f.service.billing(identity, { name: ' Buyer ', email: ' buyer@example.test ', line1: ' Street ', line2: ' Floor 2 ', city: ' Brussels ', postal_code: ' 1000 ', country: ' be ' });
  const values = new URLSearchParams(f.calls[0].options.body);
  expect(Object.fromEntries(values)).toMatchObject({ name: 'Buyer', email: 'buyer@example.test', 'address[line1]': 'Street', 'address[line2]': 'Floor 2', 'address[city]': 'Brussels', 'address[postal_code]': '1000', 'address[country]': 'BE' });
});
test('order readiness requires a verified unexpired default card and complete billing', async () => {
  const f = setup();
  expect(await f.service.readyForOrder(null)).toBe(false);
  expect(await f.service.readyForOrder(identity)).toBe(false);
  await f.service.confirm(identity, 'cs_test_123');
  expect(await f.service.readyForOrder(identity)).toBe(false);
  f.setAddress({ line1: 'Street', city: 'Brussels', postal_code: '1000', country: 'BE' });
  expect(await f.service.readyForOrder(identity)).toBe(true);
});

test('order readiness propagates Stripe outages instead of treating them as missing cards', async () => {
  const f = setup({ respond: () => ({ ok: false, json: async () => ({}) }) });
  await expect(f.service.readyForOrder(identity)).rejects.toMatchObject({ status: 502, message: 'Stripe could not complete the request.' });
});

test('admin status reflects verified payment readiness for the current Stripe account', async () => {
  const f = setup();
  expect(await f.service.customerPaymentStatuses(f.state())).toEqual({ 'user@example.test': 'incomplete' });
  await f.service.confirm(identity, 'cs_test_123');
  f.setAddress({ line1: 'Street', city: 'Brussels', postal_code: '1000', country: 'BE' });
  expect(await f.service.customerPaymentStatuses(f.state())).toEqual({ 'user@example.test': 'ready' });
  expect(await f.service.customerPaymentStatuses({ stripe_customers: { old: { email: identity.email, account_id: 'acct_other', mode: 'test', customer_id: 'cus_other' } } })).toEqual({});
  const duplicate = { stripe_customers: { ...f.state().stripe_customers, duplicate: Object.values(f.state().stripe_customers)[0] } };
  expect(await f.service.customerPaymentStatuses(duplicate)).toEqual({ 'user@example.test': 'unknown' });
});

test('last-card removal refuses existing instances and unavailable inventory', async () => {
  for (const inventory of [{ hasInstances: async () => true }, { hasInstances: async () => { throw new Error('offline'); } }]) {
    const f = setup({ inventory }); await f.service.confirm(identity, 'cs_test_123');
    await expect(f.service.remove(identity, 'pm_123')).rejects.toThrow();
    expect(f.calls.some((item) => item.url.endsWith('/detach'))).toBe(false);
  }
});
test('last card is kept while usage or invoices are unpaid, and when billing cannot be checked', async () => {
  for (const [check, status] of [[async () => true, 409], [async () => { throw new Error('Stripe unavailable'); }, 503], [undefined, 503]]) {
    const f = setup({ billingObligations: check });
    await f.service.confirm(identity, 'cs_test_123');
    await expect(f.service.remove(identity, 'pm_123')).rejects.toMatchObject({ status });
    expect(f.calls.some(call => call.url.endsWith('/detach'))).toBe(false);
  }
  const settled = setup({ billingObligations: async () => false });
  await settled.service.confirm(identity, 'cs_test_123');
  expect(await settled.service.remove(identity, 'pm_123')).toEqual({ removed: true });
});
test('a buyer with two cards can remove one despite an outstanding bill', async () => {
  const check = vi.fn(async () => true);
  const f = setup({ billingObligations: check });
  await f.service.confirm(identity, 'cs_test_123');
  f.state().stripe_customers[associationKey(identity, account)].verified_cards.push('pm_456');
  f.setMethods([
    { id: 'pm_123', customer: 'cus_123', card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030 } },
    { id: 'pm_456', customer: 'cus_123', card: { brand: 'visa', last4: '4444', exp_month: 12, exp_year: 2030 } },
  ]);
  expect(await f.service.remove(identity, 'pm_123')).toEqual({ removed: true });
  expect(check).not.toHaveBeenCalled();
});
test('an expired second card does not allow removal of the last usable card with an outstanding bill', async () => {
  const f = setup({ billingObligations: async () => true });
  await f.service.confirm(identity, 'cs_test_123');
  f.state().stripe_customers[associationKey(identity, account)].verified_cards.push('pm_expired');
  f.setMethods([
    { id: 'pm_123', customer: 'cus_123', card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2099 } },
    { id: 'pm_expired', customer: 'cus_123', card: { brand: 'visa', last4: '4444', exp_month: 1, exp_year: 2000 } },
  ]);
  await expect(f.service.remove(identity, 'pm_123')).rejects.toMatchObject({ status: 409 });
  expect(f.calls.some(call => call.url.endsWith('/detach'))).toBe(false);
});

test('a stopped owned container prevents removal of the final card until it is deleted', async () => {
  const { createPaymentInventory } = require('../../lib/payment-inventory');
  let containers = [{ name: 'app', state: 'exited', status: 'stopped', labels: { owner: identity.email } }];
  const inventory = createPaymentInventory({
    readState: () => ({ config: { profiles: { prod: {} } } }), parseProfiles: value => value,
    selectedProfileConfig: () => ({ netbox: 'http://paashup.test', token: 'token' }),
    PaaShupClient: class { async request() { return { payload: containers }; } },
    labelMapFromContainer: container => container.labels, templateLabelValue: (labels, key) => labels[key] || '',
    ownerEnvVarName: () => 'OWNER', containerEnvValue: () => '',
  });
  const f = setup({ inventory });
  await f.service.confirm(identity, 'cs_test_123');
  await expect(f.service.remove(identity, 'pm_123')).rejects.toMatchObject({ status: 409, message: expect.stringContaining('including stopped instances') });
  expect(f.calls.some(call => call.url.endsWith('/detach'))).toBe(false);
  containers = [];
  expect(await f.service.remove(identity, 'pm_123')).toEqual({ removed: true });
  expect(f.calls.some(call => call.url.endsWith('/detach'))).toBe(true);
});

test('removing the last card blocks creation until inventory and Stripe complete', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const { createPaymentGuard } = require('../../lib/payment-guard');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payment-removal-'));
  try {
    const paymentStore = { state: {}, async update(fn) { fn(this.state); } };
    const paymentGuard = createPaymentGuard(paymentStore);
    let complete; let started;
    const scanning = new Promise((resolve) => { complete = resolve; });
    const entered = new Promise((resolve) => { started = resolve; });
    const f = setup({ paymentGuard, inventory: { hasInstances: async () => { started(); return scanning; } } });
    await f.service.confirm(identity, 'cs_test_123');
    const removal = f.service.remove(identity, 'pm_123');
    await entered;
    await expect(paymentGuard.acquire(identity, 'create-instance')).rejects.toThrow('in progress');
    complete(false);
    expect(await removal).toEqual({ removed: true });
    const release = await paymentGuard.acquire(identity, 'create-instance'); await release();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('an uncertain Stripe detach retains the payment guard', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const { createPaymentGuard } = require('../../lib/payment-guard');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payment-removal-'));
  try {
    const paymentStore = { state: {}, async update(fn) { fn(this.state); } };
    const paymentGuard = createPaymentGuard(paymentStore);
    const f = setup({ paymentGuard, failDetach: true });
    await f.service.confirm(identity, 'cs_test_123');
    await expect(f.service.remove(identity, 'pm_123')).rejects.toThrow('Unable to connect');
    await expect(createPaymentGuard(paymentStore).acquire(identity, 'create-instance')).rejects.toThrow('in progress');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('rejects invalid setup sessions and foreign cards before saving', async () => {
  const f = setup();
  await expect(f.service.confirm(identity, 'invalid')).rejects.toThrow('Invalid setup session');
  f.setMethods([{ id: 'pm_123', customer: 'cus_foreign', type: 'card' }]);
  await expect(f.service.confirm(identity, 'cs_test_123')).rejects.toThrow('does not belong');
  expect(f.state().stripe_customers[associationKey(identity, account)].verified_cards).toEqual([]);
  expect(await setup({ linked: false }).service.readyForOrder(identity)).toBe(false);
  await expect(setup({ publicBaseUrl: '' }).service.begin(identity)).rejects.toThrow('return URL');
  for (const url of ['not a url', 'http://checkout.stripe.com/x', 'https://other.example/x']) {
    const invalid = setup({ respond: path => path.pathname === '/v1/checkout/sessions' ? { ok: true, json: async () => ({ url }) } : null });
    await expect(invalid.service.begin(identity)).rejects.toThrow('invalid setup URL');
  }
});

test('card listing rejects malformed Stripe pages and only returns verified customer cards', async () => {
  const f = setup(); await f.service.confirm(identity, 'cs_test_123');
  f.setMethods([{ id: 'pm_123', customer: 'cus_123', card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030 } }, { id: 'pm_foreign', customer: 'cus_foreign', card: {} }, { id: 'pm_unverified', customer: 'cus_123', card: {} }]);
  expect((await f.service.list(identity)).cards).toHaveLength(1);
  for (const page of [{}, { data: [], has_more: true }]) {
    const bad = setup({ respond: path => path.pathname === '/v1/payment_methods' ? { ok: true, json: async () => page } : null });
    await expect(bad.service.list(identity)).rejects.toThrow(/invalid card list|incomplete card list/);
  }
  const deleted = setup({ respond: path => path.pathname === '/v1/customers/cus_123' ? { ok: true, json: async () => ({ deleted: true }) } : null });
  expect(await deleted.service.readyForOrder(identity)).toBe(false);
  const failure = setup({ respond: () => ({ ok: false, json: async () => ({}) }) });
  await expect(failure.service.list(identity)).rejects.toThrow('Stripe could not complete');
  expect(await failure.service.customerPaymentStatuses(failure.state())).toEqual({ 'user@example.test': 'unknown' });
  expect(await setup({ account: {} }).service.customerPaymentStatuses({})).toEqual({});
});

test('default card changes and paginated lists retain only verified cards', async () => {
  let pageRequests = 0;
  const f = setup({ respond: path => {
    if (path.pathname !== '/v1/payment_methods') return null;
    pageRequests++;
    if (!path.searchParams.has('starting_after')) return { ok: true, json: async () => ({ data: [{ id: 'pm_123', customer: 'cus_123', card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030 } }], has_more: true }) };
    expect(path.searchParams.get('starting_after')).toBe('pm_123');
    return { ok: true, json: async () => ({ data: [{ id: 'pm_unverified', customer: 'cus_123', card: {} }], has_more: false }) };
  } });
  await f.service.confirm(identity, 'cs_test_123');
  expect(await f.service.defaultCard(identity, 'pm_123')).toEqual({ updated: true });
  expect(pageRequests).toBe(2);
  expect(f.calls.some(call => call.options.method === 'POST' && String(call.options.body).includes('invoice_settings%5Bdefault_payment_method%5D=pm_123'))).toBe(true);
});

test('setup confirmation makes the first verified card the default', async () => {
  const f = setup({ respond: (path, options) => path.pathname === '/v1/customers/cus_123' && options.method === 'GET'
    ? { ok: true, json: async () => ({ invoice_settings: {} }) } : null });
  expect(await f.service.confirm(identity, 'cs_test_123')).toEqual({ verified: true });
  expect(f.calls.some(call => call.options.method === 'POST' && String(call.options.body).includes('default_payment_method'))).toBe(true);
});

test('setup confirmation rejects a deleted Stripe customer', async () => {
  const f = setup({ respond: (path, options) => path.pathname === '/v1/customers/cus_123' && options.method === 'GET'
    ? { ok: true, json: async () => ({ deleted: true }) } : null });
  await expect(f.service.confirm(identity, 'cs_test_123')).rejects.toMatchObject({ status: 409, message: 'Stripe customer is unavailable.' });
  expect(f.calls.some(call => call.options.method === 'POST' && call.url.endsWith('/customers/cus_123'))).toBe(false);
});

test('card removal completes when the local association disappears during Stripe detach', async () => {
  let f;
  f = setup({ respond: path => {
    if (!path.pathname.endsWith('/detach')) return null;
    delete f.state().stripe_customers[associationKey(identity, account)];
    return { ok: true, json: async () => ({}) };
  } });
  await f.service.confirm(identity, 'cs_test_123');
  await expect(f.service.remove(identity, 'pm_123')).resolves.toEqual({ removed: true });
});

test('repeating a successful setup confirmation does not duplicate verified cards or replace an existing default', async () => {
  const f = setup();
  await f.service.confirm(identity, 'cs_test_123');
  await f.service.confirm(identity, 'cs_test_123');
  expect(f.state().stripe_customers[associationKey(identity, account)].verified_cards).toEqual(['pm_123']);
  expect(f.calls.some(call => call.options.method === 'POST' && String(call.options.body).includes('default_payment_method'))).toBe(false);
});

test('validates expiration, required billing address and guarded card operations', async () => {
  const f = setup(); await f.service.confirm(identity, 'cs_test_123');
  f.setAddress({ line1: 'Street', city: 'Brussels', postal_code: '1000', country: 'BE' });
  f.setMethods([{ id: 'pm_123', customer: 'cus_123', card: { exp_month: 0, exp_year: 2030 } }]);
  expect(await f.service.readyForOrder(identity)).toBe(false);
  f.setMethods([{ id: 'pm_123', customer: 'cus_123', card: { exp_month: 12, exp_year: 2000 } }]);
  expect(await f.service.readyForOrder(identity)).toBe(false);
  await expect(f.service.remove(identity, 'pm_unknown')).rejects.toThrow('Card not found');
  const locked = setup({ paymentGuard: { acquire: () => { throw Object.assign(new Error('busy'), { status: 409 }); } } });
  await expect(locked.service.remove(identity, 'pm_123')).rejects.toThrow('busy');
  const broken = setup({ paymentGuard: { acquire: () => { throw new Error('private'); } } });
  await expect(broken.service.remove(identity, 'pm_123')).rejects.toThrow('Unable to coordinate');
});

test('removing a default card selects another verified card without requiring an inventory check', async () => {
  const inventory = { hasInstances: vi.fn(async () => true) };
  const f = setup({ inventory }); await f.service.confirm(identity, 'cs_test_123');
  f.state().stripe_customers[associationKey(identity, account)].verified_cards.push('pm_456');
  f.setMethods([
    { id: 'pm_123', customer: 'cus_123', card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030 } },
    { id: 'pm_456', customer: 'cus_123', card: { brand: 'visa', last4: '4444', exp_month: 12, exp_year: 2030 } },
  ]);
  expect(await f.service.remove(identity, 'pm_123')).toEqual({ removed: true });
  expect(inventory.hasInstances).not.toHaveBeenCalled();
  expect(f.calls.some(call => call.options.method === 'POST' && String(call.options.body).includes('default_payment_method%5D=pm_456'))).toBe(true);
  expect(f.state().stripe_customers[associationKey(identity, account)].verified_cards).toEqual(['pm_456']);
});

test('card expiry and country validation use UTC calendar month and ISO country code', async () => {
  const f = setup(); await f.service.confirm(identity, 'cs_test_123');
  const now = new Date();
  f.setAddress({ line1: 'Street', city: 'Brussels', postal_code: '1000', country: 'BE' });
  f.setMethods([{ id: 'pm_123', customer: 'cus_123', card: { exp_month: now.getUTCMonth() + 1, exp_year: now.getUTCFullYear() } }]);
  expect(await f.service.readyForOrder(identity)).toBe(true);
  f.setAddress({ line1: 'Street', city: 'Brussels', postal_code: '1000', country: 'Belgium' });
  expect(await f.service.readyForOrder(identity)).toBe(false);
});

test('a failed card update does not block a queued valid default-card change', async () => {
  const f = setup(); await f.service.confirm(identity, 'cs_test_123');
  const invalid = f.service.defaultCard(identity, 'pm_unknown');
  const valid = f.service.defaultCard(identity, 'pm_123');
  await expect(invalid).rejects.toThrow('Card not found');
  await expect(valid).resolves.toEqual({ updated: true });
});

test('card confirmation fails if the buyer association changes during setup', async () => {
  let fixture;
  fixture = setup({ respond: parsed => {
    if (parsed.pathname !== '/v1/payment_methods/pm_123') return null;
    delete fixture.state().stripe_customers[associationKey(identity, account)];
    return { ok: true, json: async () => ({ id: 'pm_123', type: 'card', customer: 'cus_123' }) };
  } });
  await expect(fixture.service.confirm(identity, 'cs_test_123')).rejects.toThrow('Payment account changed');
  expect(fixture.calls.some(call => call.options.method === 'POST' && String(call.options.body).includes('default_payment_method'))).toBe(false);
});

test('setup confirmation rejects incomplete or mismatched Stripe objects before trusting a card', async () => {
  const validSession = { customer: 'cus_123', mode: 'setup', status: 'complete', setup_intent: 'seti_123' };
  const validIntent = { customer: 'cus_123', status: 'succeeded', payment_method: 'pm_123' };
  const cases = [
    ['/v1/checkout/sessions/cs_test_123', { ...validSession, mode: 'payment' }],
    ['/v1/checkout/sessions/cs_test_123', { ...validSession, status: 'open' }],
    ['/v1/checkout/sessions/cs_test_123', { ...validSession, setup_intent: 'invalid' }],
    ['/v1/setup_intents/seti_123', { ...validIntent, customer: 'cus_other' }],
    ['/v1/setup_intents/seti_123', { ...validIntent, payment_method: 'invalid' }],
    ['/v1/payment_methods/pm_123', { id: 'pm_123', customer: 'cus_123', type: 'bank_account' }],
  ];
  for (const [endpoint, body] of cases) {
    const f = setup({ respond: path => path.pathname === endpoint ? { ok: true, json: async () => body } : null });
    await expect(f.service.confirm(identity, 'cs_test_123')).rejects.toThrow();
    expect(f.state().stripe_customers[associationKey(identity, account)].verified_cards).toEqual([]);
    expect(f.calls.some(call => call.options.method === 'POST' && String(call.options.body).includes('default_payment_method'))).toBe(false);
  }
});

test('last-card inventory checks include historical buyer emails and release the guard when blocked', async () => {
  const inventory = { hasInstances: vi.fn(async () => true) };
  const release = vi.fn();
  const f = setup({ inventory, paymentGuard: { acquire: () => release } });
  f.state().stripe_customers[associationKey(identity, account)].emails = ['old@example.test'];
  await f.service.confirm(identity, 'cs_test_123');
  await expect(f.service.remove(identity, 'pm_123')).rejects.toThrow('including stopped instances');
  expect(inventory.hasInstances).toHaveBeenCalledWith(expect.arrayContaining(['user@example.test', 'old@example.test']));
  expect(release).toHaveBeenCalledOnce();
  expect(f.calls.some(call => call.url.endsWith('/detach'))).toBe(false);
});

test('removing a non-default card keeps the existing default and does not check instance inventory', async () => {
  const inventory = { hasInstances: vi.fn(async () => true) };
  const f = setup({ inventory });
  await f.service.confirm(identity, 'cs_test_123');
  f.state().stripe_customers[associationKey(identity, account)].verified_cards.push('pm_456');
  f.setMethods([
    { id: 'pm_123', customer: 'cus_123', card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030 } },
    { id: 'pm_456', customer: 'cus_123', card: { brand: 'mastercard', last4: '4444', exp_month: 12, exp_year: 2030 } },
  ]);
  f.calls.length = 0;
  expect(await f.service.remove(identity, 'pm_456')).toEqual({ removed: true });
  expect(inventory.hasInstances).not.toHaveBeenCalled();
  expect(f.calls.some(call => call.options.method === 'POST' && call.url.endsWith('/customers/cus_123'))).toBe(false);
  expect(f.calls.some(call => call.options.method === 'POST' && call.url.endsWith('/payment_methods/pm_456/detach'))).toBe(true);
  expect(f.state().stripe_customers[associationKey(identity, account)].verified_cards).toEqual(['pm_123']);
});

test('payment routes require trusted identity, JSON and a same-origin request', async () => {
  const express = require('express'); const request = require('supertest');
  const { registerBuyerPaymentRoutes } = require('../../api/buyer-payments');
  const app = express(); app.use(express.json());
  const auth = (req, _res, next) => { if (req.get('x-identity') === 'yes') req.paymentIdentity = identity; next(); };
  registerBuyerPaymentRoutes(app, { authorization: { requireProtectedLogin: auth }, customers: { get: async () => ({ linked: false }), ensure: async () => {} }, stripeSettings: { read: () => account }, readState: () => ({}), writeState: () => {}, inventory: {}, paymentGuard: {}, publicBaseUrl: 'http://localhost' });
  await request(app).get('/payment/cards').expect(403);
  await request(app).get('/payment/cards').set('x-identity', 'yes').expect(409);
  await request(app).get('/payment/order-readiness').expect(403);
  const readiness = await request(app).get('/payment/order-readiness').set('x-identity', 'yes').expect(200);
  expect(readiness.body).toEqual({ ready: false });
  expect(readiness.headers['cache-control']).toBe('no-store');
  for (const endpoint of ['/payment/setup', '/payment/setup/confirm', '/payment/cards/default', '/payment/cards/remove', '/payment/billing']) {
    await request(app).post(endpoint).send({}).expect(403);
    await request(app).post(endpoint).set('x-identity', 'yes').type('text').send('invalid').expect(415);
    await request(app).post(endpoint).set('x-identity', 'yes').set('Origin', 'https://other.example').send({}).expect(403);
    await request(app).post(endpoint).set('x-identity', 'yes').set('Origin', 'invalid').send({}).expect(403);
    await request(app).post(endpoint).set('x-identity', 'yes').set('Host', 'app.example').set('Origin', 'https://app.example').send({}).expect(endpoint.endsWith('/confirm') ? 400 : 409);
    const response = await request(app).post(endpoint).set('x-identity', 'yes').send({}).expect(endpoint.endsWith('/confirm') ? 400 : 409);
    expect(response.headers['cache-control']).toBe('no-store');
  }
});

test('billing route handles JSON requests without a parsed body', async () => {
  const express = require('express'); const request = require('supertest');
  const { registerBuyerPaymentRoutes } = require('../../api/buyer-payments');
  const app = express();
  app.use((req, _res, next) => { req.paymentIdentity = identity; next(); });
  registerBuyerPaymentRoutes(app, {
    authorization: { requireProtectedLogin: (_req, _res, next) => next() },
    customers: { get: async () => ({ linked: true, customer_id: 'cus_123' }) },
    stripeSettings: { read: () => account }, readState: () => ({}), writeState: () => {}, inventory: {}, paymentGuard: {},
  });
  const response = await request(app).post('/payment/billing').set('Content-Type', 'application/json').send('{}').expect(400);
  expect(response.body.detail).toContain('complete your billing');
});

test('payment routes do not leak unexpected account storage errors', async () => {
  const express = require('express'); const request = require('supertest');
  const { registerBuyerPaymentRoutes } = require('../../api/buyer-payments');
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.paymentIdentity = identity; next(); });
  registerBuyerPaymentRoutes(app, {
    authorization: { requireProtectedLogin: (_req, _res, next) => next() },
    customers: { get: async () => { throw new Error('private database details'); } },
    stripeSettings: { read: () => account }, readState: () => ({}), writeState: () => {}, inventory: {}, paymentGuard: {}, publicBaseUrl: 'http://localhost',
  });
  const response = await request(app).get('/payment/cards').expect(500);
  expect(response.body.detail).toBe('Unable to manage payments.');
  expect(response.text).not.toContain('private database details');
  expect(response.headers['cache-control']).toBe('no-store');
});
