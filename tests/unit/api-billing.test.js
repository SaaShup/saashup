const { registerBillingRoutes } = require('../../api/billing');
const { associationKey } = require('../../api/payment-customers');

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
