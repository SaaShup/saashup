const { registerBillingRoutes } = require('../../api/billing');
const { associationKey } = require('../../api/payment-customers');

function billingHarness() {
  const handlers = {};
  const identity = { issuer: 'issuer', subject: 'buyer', email: 'buyer@example.test' };
  const account = { accountId: 'acct_1', mode: 'test' };
  const controls = { months: [], customers: {}, inventory: false, balance: { total_cents: 0, uninvoiced_cents: 0 }, dates: ['2026-12-01T10:00:00Z'] };
  const snapshots = month => Object.fromEntries(Array.from({ length: month < '2026-12' ? new Date(Date.UTC(...month.split('-').map(Number), 0)).getUTCDate() : 1 }, (_, index) => {
    const date = `${month}-${String(index + 1).padStart(2, '0')}`;
    return [date, { date, instance_policy: 'owned', records: [] }];
  }));
  const drafts = {
    summary: vi.fn(async () => controls.balance),
    hasOutstandingInvoices: async () => false,
    listInvoices: async () => [],
    payNow: async ({ loadLines }) => { await loadLines(); return { paid: true }; },
  };
  const app = { get: (path, ...args) => { handlers[path] = args.at(-1); }, post: (path, ...args) => { handlers[path] = args.at(-1); } };
  const billing = registerBillingRoutes(app, {
    authorization: {}, store: { months: async () => controls.months, read: async month => snapshots(month) },
    customerStore: { read: async () => ({ stripe_customers: controls.customers }) }, stripeSettings: { read: () => account }, drafts,
    inventory: { hasInstances: async () => { if (controls.inventory instanceof Error) throw controls.inventory; return controls.inventory; } },
    now: () => new Date(controls.dates.length > 1 ? controls.dates.shift() : controls.dates[0]),
  });
  const invoke = async (path, overrides = {}) => {
    const res = { statusCode: 200, set() {}, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
    const req = { paymentIdentity: identity, is: () => true, get: () => undefined, ...overrides };
    await handlers[path](req, res); return res;
  };
  return { identity, account, controls, drafts, billing, invoke };
}

test('upcoming billing combines previous uninvoiced usage and inventory status', async () => {
  const f = billingHarness();
  f.controls.months = ['2026-11'];
  f.controls.balance = { total_cents: 50, uninvoiced_cents: 50 };
  f.controls.inventory = true;
  let res = await f.invoke('/payment/upcoming');
  expect(res.body).toMatchObject({ total_cents: 100, uninvoiced_cents: 100, has_instances: true });
  f.controls.inventory = new Error('offline');
  res = await f.invoke('/payment/upcoming');
  expect(res.body.has_instances).toBeNull();
  f.controls.balance = { total_cents: Number.MAX_SAFE_INTEGER, uninvoiced_cents: Number.MAX_SAFE_INTEGER };
  res = await f.invoke('/payment/upcoming');
  expect(res.statusCode).toBe(503);
});

test('pay now checks request content, origin, inventory and unpaid previous usage', async () => {
  const f = billingHarness();
  expect((await f.invoke('/payment/pay-now', { is: () => false })).statusCode).toBe(415);
  expect((await f.invoke('/payment/pay-now', { get: name => name === 'origin' ? 'invalid' : 'app.test' })).statusCode).toBe(403);
  expect((await f.invoke('/payment/pay-now', { get: name => name === 'origin' ? 'https://app.test' : 'app.test' })).statusCode).toBe(200);
  f.controls.inventory = 'unknown';
  expect((await f.invoke('/payment/pay-now')).statusCode).toBe(503);
  f.controls.inventory = false;
  f.controls.months = ['2026-11'];
  f.controls.balance = { total_cents: 10, uninvoiced_cents: 10 };
  const unpaid = await f.invoke('/payment/pay-now');
  expect(unpaid.statusCode).toBe(409);
  expect(unpaid.body.detail).toContain('Previous usage must be invoiced');
});

test('billing detects a month change while preparing payment and checking obligations', async () => {
  const f = billingHarness();
  f.controls.dates = ['2026-12-31T23:59:59Z', '2027-01-01T00:00:00Z'];
  const payment = await f.invoke('/payment/pay-now');
  expect(payment.statusCode).toBe(409);
  expect(payment.body.detail).toContain('billing month changed');
  f.controls.dates = ['2026-12-31T23:59:59Z', '2027-01-01T00:00:00Z'];
  await expect(f.billing.hasUnpaidObligations(f.identity)).rejects.toThrow('Billing month changed');
});

test('billing fails closed when draft services are unavailable or previous totals overflow', async () => {
  const billing = registerBillingRoutes({ get() {}, post() {} }, { authorization: {} });
  await expect(billing.hasUnpaidObligations({})).rejects.toThrow('Billing verification is unavailable');
  const f = billingHarness();
  f.controls.months = ['2026-10', '2026-11'];
  f.controls.balance = { total_cents: 0, uninvoiced_cents: Number.MAX_SAFE_INTEGER };
  await expect(f.billing.hasUnpaidObligations(f.identity)).rejects.toThrow('Billing amount is too large');
});

test('payment refuses another Stripe customer sharing a historical email', async () => {
  const f = billingHarness();
  f.controls.customers = {
    [associationKey(f.identity, f.account)]: { account_id: f.account.accountId, mode: 'test', customer_id: 'cus_1', emails: ['old@example.test'] },
    other: { account_id: f.account.accountId, mode: 'test', customer_id: 'cus_2', emails: [' OLD@example.test '] },
  };
  const result = await f.invoke('/payment/pay-now');
  expect(result.statusCode).toBe(409);
  expect(result.body.detail).toContain('Billing ownership requires review');
});

test('payment handles missing customer records and detects another customer sharing the current email', async () => {
  const f = billingHarness();
  f.controls.customers = undefined;
  expect((await f.invoke('/payment/pay-now')).statusCode).toBe(200);
  f.controls.customers = { other: { account_id: f.account.accountId, mode: 'test', email: ' BUYER@example.test ' } };
  const conflict = await f.invoke('/payment/pay-now');
  expect(conflict.statusCode).toBe(409);
  expect(conflict.body.detail).toContain('Billing ownership requires review');
});

test('pay now hides unexpected provider errors and requires an inventory provider', async () => {
  const f = billingHarness();
  f.drafts.payNow = async () => { throw new Error('private provider details'); };
  const failure = await f.invoke('/payment/pay-now');
  expect(failure.statusCode).toBe(503);
  expect(failure.body.detail).toBe('Billing is unavailable. Please try again later.');
  let handler;
  registerBillingRoutes({ get() {}, post: (path, ...args) => { if (path === '/payment/pay-now') handler = args.at(-1); } }, {
    authorization: {}, drafts: { payNow: async ({ loadLines }) => { await loadLines(); } }, stripeSettings: { read: () => f.account }, now: () => new Date('2026-12-01T10:00:00Z'),
  });
  const res = { set() {}, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await handler({ paymentIdentity: f.identity, is: () => true, get: () => undefined }, res);
  expect(res.statusCode).toBe(503);
  expect(res.body.detail).toContain('Could not check your instances');
});

test('pay now requires verified identity and complete records and uses the signed-in customer', async () => {
  const express = require('express'); const request = require('supertest');
  const app = express(); app.use(express.json());
  const identity = { issuer: 'issuer', subject: 'buyer', email: 'buyer@example.test' };
  app.use((req, _res, next) => { if (req.get('x-user') === 'yes') req.paymentIdentity = identity; next(); });
  const account = { accountId: 'acct_1', mode: 'test' };
  let valid = false;
  let hasInstances = false;
  let inventoryAvailable = true;
  const record = { instance_id: 'a', owner: identity.email, profile: 'prod', template: 'App', monthly_price_cents: 500 };
  const drafts = { summary: vi.fn(async () => ({ uninvoiced_cents: 0, invoice_outstanding_cents: 0, total_cents: 0 })), payNow: vi.fn(async ({ customerKey, loadLines, checkEligibility }) => { expect(customerKey).toBe(associationKey(identity, account)); expect(await loadLines()).toMatchObject([{ count: 1 }]); await checkEligibility(); return { url: 'https://invoice.stripe.com/i/test' }; }) };
  const inventory = { hasInstances: async () => { if (!inventoryAvailable) throw new Error('offline'); return hasInstances; } };
  registerBillingRoutes(app, { authorization: { requireProtectedLogin: (_req, _res, next) => next() }, store: { months: async () => [], read: async () => ({ '2026-12-01': { date: '2026-12-01', instance_policy: valid ? 'owned' : undefined, records: [record] } }) }, customerStore: { read: async () => ({ stripe_customers: {} }) }, stripeSettings: { read: () => account }, drafts, inventory, now: () => new Date('2026-12-01T10:00:00Z') });
  await request(app).post('/payment/pay-now').send({}).expect(403);
  await request(app).post('/payment/pay-now').set('x-user', 'yes').set('Origin', 'https://evil.example').send({}).expect(403);
  await request(app).post('/payment/pay-now').set('x-user', 'yes').send({}).expect(409);
  valid = true;
  hasInstances = true;
  expect((await request(app).post('/payment/pay-now').set('x-user', 'yes').send({}).expect(409)).body.detail).toContain('stopped instances');
  hasInstances = false;
  inventoryAvailable = false;
  await request(app).post('/payment/pay-now').set('x-user', 'yes').send({}).expect(503);
  inventoryAvailable = true;
  expect((await request(app).post('/payment/pay-now').set('x-user', 'yes').send({ customer: 'cus_other' }).expect(200)).body.url).toBe('https://invoice.stripe.com/i/test');
});
test('invoice history requires an identity and looks up only its Stripe association', async () => {
  const express = require('express'); const request = require('supertest');
  const app = express(); const account = { accountId: 'acct_1', mode: 'test' };
  const identity = { issuer: 'issuer', subject: 'buyer', email: 'buyer@example.test' };
  app.use((req, _res, next) => { if (req.get('x-user')) req.paymentIdentity = identity; next(); });
  const listInvoices = vi.fn(async () => [{ id: 'in_1', status: 'paid' }]);
  registerBillingRoutes(app, { authorization: { requireProtectedLogin: (_req, _res, next) => next() }, stripeSettings: { read: () => account }, drafts: { listInvoices } });
  await request(app).get('/payment/invoices').expect(403);
  const response = await request(app).get('/payment/invoices?customer=cus_other').set('x-user', 'yes').expect(200);
  expect(listInvoices).toHaveBeenCalledWith(associationKey(identity, account));
  expect(response.body.invoices).toEqual([{ id: 'in_1', status: 'paid' }]);
  expect(response.headers['cache-control']).toBe('no-store');
  listInvoices.mockRejectedValueOnce(new Error('private Stripe details'));
  const failed = await request(app).get('/payment/invoices').set('x-user', 'yes').expect(503);
  expect(JSON.stringify(failed.body)).not.toContain('private');
});
test('billing obligations include usage and invoices and fail closed for incomplete snapshots', async () => {
  const identity = { issuer: 'issuer', subject: 'buyer', email: 'buyer@example.test' };
  const account = { accountId: 'acct_1', mode: 'test' };
  const key = associationKey(identity, account);
  let total = 100; let outstanding = false; let complete = true;
  const drafts = { summary: async () => ({ total_cents: total, uninvoiced_cents: total }), hasOutstandingInvoices: async () => outstanding };
  const app = { get() {}, post() {} };
  const billing = registerBillingRoutes(app, { authorization: {}, store: { months: async () => [], read: async () => complete ? { '2026-12-01': { date: '2026-12-01', instance_policy: 'owned', records: [] } } : {} }, customerStore: { read: async () => ({ stripe_customers: { [key]: { customer_id: 'cus_1', account_id: account.accountId, mode: account.mode, email: identity.email } } }) }, stripeSettings: { read: () => account }, drafts, now: () => new Date('2026-12-01T10:00:00Z') });
  expect(await billing.hasUnpaidObligations(identity)).toBe(true);
  total = 0; outstanding = true;
  expect(await billing.hasUnpaidObligations(identity)).toBe(true);
  outstanding = false;
  expect(await billing.hasUnpaidObligations(identity)).toBe(false);
  complete = false;
  await expect(billing.hasUnpaidObligations(identity)).rejects.toThrow('incomplete');
});

test('pay now refuses ambiguous billing ownership and incomplete previous months', async () => {
  const express = require('express'); const request = require('supertest');
  const app = express(); app.use(express.json());
  const identity = { issuer: 'issuer', subject: 'buyer', email: 'buyer@example.test' };
  const account = { accountId: 'acct_1', mode: 'test' };
  const key = associationKey(identity, account);
  let duplicate = true;
  app.use((req, _res, next) => { req.paymentIdentity = identity; next(); });
  const payNow = vi.fn(async ({ loadLines }) => { await loadLines(); return { url: 'https://invoice.stripe.com/i/test' }; });
  registerBillingRoutes(app, {
    authorization: { requireProtectedLogin: (_req, _res, next) => next() },
    store: { months: async () => ['2026-11'], read: async month => month === '2026-12' ? { '2026-12-01': { date: '2026-12-01', instance_policy: 'owned', records: [] } } : {} },
    customerStore: { read: async () => ({ stripe_customers: {
      [key]: { customer_id: 'cus_1', account_id: 'acct_1', mode: 'test', email: identity.email },
      ...(duplicate ? { other: { customer_id: 'cus_1', account_id: 'acct_1', mode: 'test', email: 'other@example.test' } } : {}),
    } }) },
    stripeSettings: { read: () => account }, drafts: { payNow, summary: vi.fn() },
    inventory: { hasInstances: async () => false }, now: () => new Date('2026-12-01T10:00:00Z'),
  });
  let response = await request(app).post('/payment/pay-now').send({}).expect(409);
  expect(response.body.detail).toContain('ownership requires review');
  duplicate = false;
  response = await request(app).post('/payment/pay-now').send({}).expect(409);
  expect(response.body.detail).toContain('Previous billing records require review');
  expect(payNow).toHaveBeenCalledTimes(2);
});

test('last-card protection accounts for uninvoiced previous usage without counting it twice', async () => {
  const identity = { issuer: 'issuer', subject: 'buyer', email: 'buyer@example.test' };
  const account = { accountId: 'acct_1', mode: 'test' };
  const records = [{ instance_id: 'a', owner: identity.email, profile: 'prod', template: 'App', monthly_price_cents: 500 }];
  const november = Object.fromEntries(Array.from({ length: 30 }, (_, i) => {
    const date = `2026-11-${String(i + 1).padStart(2, '0')}`;
    return [date, { date, instance_policy: 'owned', records }];
  }));
  let pastBalance = 500;
  const summary = vi.fn(async ({ month }) => ({ total_cents: month === '2026-11' ? pastBalance : 0, uninvoiced_cents: month === '2026-11' ? pastBalance : 0 }));
  const billing = registerBillingRoutes({ get() {}, post() {} }, {
    authorization: {}, store: { months: async () => ['2026-11', '2026-12'], read: async month => month === '2026-11' ? november : { '2026-12-01': { date: '2026-12-01', instance_policy: 'owned', records: [] } } },
    customerStore: { read: async () => ({ stripe_customers: {} }) }, stripeSettings: { read: () => account },
    drafts: { summary, hasOutstandingInvoices: async () => false }, now: () => new Date('2026-12-01T10:00:00Z'),
  });
  expect(await billing.hasUnpaidObligations(identity)).toBe(true);
  expect(summary.mock.calls.find(([args]) => args.month === '2026-11')[0].lines).toMatchObject([{ count: 1 }]);
  pastBalance = 0;
  expect(await billing.hasUnpaidObligations(identity)).toBe(false);
});

test('upcoming billing shows only the verified customer’s records and marks missing days', async () => {
  let handler; const app = { get: (path, ...handlers) => { if (path === '/payment/upcoming') handler = handlers.at(-1); } };
  const identity = { issuer: 'https://id.test', subject: 'a', email: 'new@example.test' };
  const account = { accountId: 'acct_1', mode: 'test' };
  const record = (id, owner) => ({ instance_id: id, owner, profile: 'prod', template: 'Tile', monthly_price_cents: 1000 });
  registerBillingRoutes(app, { authorization: { requireProtectedLogin: () => {} }, store: { read: async () => ({ '2026-12-01': { date: '2026-12-01', records: [record('1', 'old@example.test'), record('2', 'other@example.test')] } }) }, customerStore: { read: async () => ({ stripe_customers: { [associationKey(identity, account)]: { emails: ['old@example.test'] } } }) }, stripeSettings: { read: () => account }, now: () => new Date('2026-12-03T08:00:00Z') });
  const res = { set() {}, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await handler({ paymentIdentity: identity }, res);
  expect(res.body.total_cents).toBe(1000);
  expect(res.body.lines[0].count).toBe(1);
  expect(res.body.missing_dates).toEqual(['2026-12-02', '2026-12-03']);
  expect(JSON.stringify(res.body)).not.toContain('other@example.test');
});

test('upcoming billing ignores records with no owner', async () => {
  let handler;
  const app = { get: (path, ...handlers) => { if (path === '/payment/upcoming') handler = handlers.at(-1); } };
  const identity = { issuer: 'issuer', subject: 'buyer', email: 'buyer@example.test' };
  const records = [{ instance_id: 'a', owner: identity.email, profile: 'prod', template: 'Tile', monthly_price_cents: 500 }, { instance_id: 'b', profile: 'prod', template: 'Tile', monthly_price_cents: 500 }];
  registerBillingRoutes(app, { authorization: { requireProtectedLogin: () => {} }, store: { read: async () => ({ '2026-12-01': { date: '2026-12-01', records } }) }, customerStore: { read: async () => ({}) }, stripeSettings: { read: () => ({}) }, now: () => new Date('2026-12-01T08:00:00Z') });
  const res = { set() {}, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await handler({ paymentIdentity: identity }, res);
  expect(res.body.total_cents).toBe(500);
  expect(res.body.lines[0].count).toBe(1);
});

test('billing endpoints require identity and report unavailable or inconsistent data safely', async () => {
  const handlers = {};
  const app = { get: (path, ...args) => { handlers[path] = args.at(-1); } };
  const identity = { issuer: 'issuer', subject: 'subject', email: 'buyer@example.test' };
  let mode = 'offline';
  const record = price => ({ instance_id: 'a', owner: identity.email, profile: 'prod', template: 'Tile', monthly_price_cents: price });
  const store = {
    read: async month => {
      if (mode === 'offline') throw new Error('private upstream details');
      if (month === '2026-11') throw new Error('bad month');
      return { '2026-12-01': { date: '2026-12-01', records: [record(100)] }, '2026-12-02': { date: '2026-12-02', records: [record(200)] } };
    },
    months: async () => { if (mode === 'offline') throw new Error('private upstream details'); return ['2026-12', '2026-11']; },
  };
  registerBillingRoutes(app, { authorization: { requireProtectedLogin: () => {} }, store, customerStore: { read: async () => ({}) }, stripeSettings: { read: () => ({}) }, now: () => new Date('2026-12-03T08:00:00Z') });
  const response = () => ({ set() {}, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } });
  for (const route of ['/payment/upcoming', '/payment/history']) {
    const denied = response(); await handlers[route]({}, denied); expect(denied.statusCode).toBe(403);
    const offline = response(); await handlers[route]({ paymentIdentity: identity }, offline); expect(offline.statusCode).toBe(503); expect(JSON.stringify(offline.body)).not.toContain('private');
  }
  mode = 'price-change';
  const upcoming = response(); await handlers['/payment/upcoming']({ paymentIdentity: identity }, upcoming);
  expect(upcoming.statusCode).toBe(503); expect(upcoming.body.detail).toContain('price changed');
  const history = response(); await handlers['/payment/history']({ paymentIdentity: identity }, history);
  expect(history.body.periods).toEqual([{ month: '2026-11', unavailable: true }]);
});

test('history returns only this customer’s past usage and flags incomplete months', async () => {
  let handler; const app = { get: (path, ...handlers) => { if (path === '/payment/history') handler = handlers.at(-1); } };
  const identity = { issuer: 'https://id.test', subject: 'a', email: 'buyer@example.test' };
  const record = (id, owner) => ({ instance_id: id, owner, profile: 'prod', template: 'Tile', monthly_price_cents: 1000 });
  registerBillingRoutes(app, { authorization: { requireProtectedLogin: () => {} }, store: { months: async () => ['2026-12', '2026-11'], read: async () => ({ '2026-11-02': { date: '2026-11-02', records: [record('1', identity.email), record('2', 'other@example.test')] } }) }, customerStore: { read: async () => ({}) }, stripeSettings: { read: () => ({}) }, now: () => new Date('2026-12-03T08:00:00Z') });
  const res = { set() {}, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await handler({ paymentIdentity: identity }, res);
  expect(res.body.periods).toHaveLength(1);
  expect(res.body.periods[0].total_cents).toBe(1000);
  expect(res.body.periods[0].missing_dates).toHaveLength(29);
  expect(JSON.stringify(res.body)).not.toContain('other@example.test');
  expect(res.body.invoiced).toBe(false);
});

test('upcoming billing rolls into the next UTC year and history skips months with no buyer usage', async () => {
  const handlers = {};
  const app = { get: (path, ...args) => { handlers[path] = args.at(-1); } };
  const store = { read: async month => month === '2026-12' ? { '2026-12-31': { date: '2026-12-31', records: [] } } : { '2026-11-01': { date: '2026-11-01', records: [{ instance_id: 'a', owner: 'other@example.test', profile: 'prod', template: 'App', monthly_price_cents: 500 }] } }, months: async () => ['2026-12', '2026-11'] };
  registerBillingRoutes(app, { authorization: { requireProtectedLogin: () => {} }, store, customerStore: { read: async () => ({}) }, stripeSettings: { read: () => ({}) }, now: () => new Date('2026-12-31T23:59:00Z') });
  const identity = { issuer: 'issuer', subject: 'buyer', email: 'buyer@example.test' };
  const response = () => ({ set() {}, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } });
  const upcoming = response(); await handlers['/payment/upcoming']({ paymentIdentity: identity }, upcoming);
  expect(upcoming.body).toMatchObject({ next_billing_date: '2027-01-01', total_cents: 0, scheduled: false });
  expect(upcoming.body.missing_dates).toHaveLength(30);
  const history = response(); await handlers['/payment/history']({ paymentIdentity: identity }, history);
  expect(history.body.periods).toEqual([]);
});

test('upcoming billing uses the current UTC month when no clock is supplied', async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2027-02-01T00:01:00Z'));
    let handler; const app = { get: (path, ...args) => { if (path === '/payment/upcoming') handler = args.at(-1); } };
    const read = vi.fn(async () => ({}));
    registerBillingRoutes(app, { authorization: { requireProtectedLogin: () => {} }, store: { read }, customerStore: { read: async () => ({}) }, stripeSettings: { read: () => ({}) } });
    const res = { set() {}, status() { return this; }, json(value) { this.body = value; return this; } };
    await handler({ paymentIdentity: { issuer: 'issuer', subject: 'buyer', email: 'buyer@example.test' } }, res);
    expect(read).toHaveBeenCalledWith('2027-02');
    expect(res.body.next_billing_date).toBe('2027-03-01');
  } finally { vi.useRealTimers(); }
});

test('billing history accounts for leap days and historical customer email addresses', async () => {
  let handler;
  const identity = { issuer: 'issuer', subject: 'buyer', email: 'new@example.test' };
  const account = { accountId: 'acct_1', mode: 'test' };
  const app = { get: (path, ...args) => { if (path === '/payment/history') handler = args.at(-1); } };
  registerBillingRoutes(app, {
    authorization: { requireProtectedLogin: () => {} },
    store: { months: async () => ['2024-02'], read: async () => ({ '2024-02-29': { date: '2024-02-29', records: [{ instance_id: 'a', owner: 'OLD@example.test', profile: 'prod', template: 'App', monthly_price_cents: 500 }] } }) },
    customerStore: { read: async () => ({ stripe_customers: { [associationKey(identity, account)]: { emails: ['old@example.test'] } } }) },
    stripeSettings: { read: () => account }, now: () => new Date('2024-03-01T00:00:00Z'),
  });
  const res = { set() {}, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await handler({ paymentIdentity: identity }, res);
  expect(res.body.periods[0]).toMatchObject({ month: '2024-02', total_cents: 500 });
  expect(res.body.periods[0].missing_dates).toHaveLength(28);
  expect(res.body.periods[0].missing_dates).not.toContain('2024-02-29');
});
