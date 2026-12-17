const { createBillingMonthlyJob } = require('../../lib/billing-monthly-job');

function fixture() {
  const account = { accountId: 'acct_123', mode: 'test', secretKey: 'secret' };
  const key = 'a'.repeat(64);
  const customerStore = { read: async () => ({ stripe_customers: { [key]: { customer_id: 'cus_123', account_id: account.accountId, mode: account.mode, email: 'buyer@example.test' } } }) };
  const snapshots = {};
  for (let day = 1; day <= 30; day++) {
    const date = `2026-11-${String(day).padStart(2, '0')}`;
    snapshots[date] = { date, instance_policy: 'owned', records: Array.from({ length: day === 2 ? 3 : 1 }, (_, index) => ({ instance_id: String(index), owner: 'buyer@example.test', profile: 'prod', template: 'App', monthly_price_cents: 200 })) };
  }
  const drafts = { prepare: vi.fn(async () => ({ invoice_id: 'in_123' })) };
  const store = { read: vi.fn(async () => snapshots) };
  const job = createBillingMonthlyJob({ store, customerStore, stripeSettings: { read: () => account }, drafts, now: () => new Date('2026-12-01T04:00:00Z') });
  return { job, snapshots, drafts, key, account, customerStore, store };
}
test('prepares the previous month peak for the Stripe customer', async () => {
  const f = fixture();
  expect(await f.job.run()).toEqual({ month: '2026-11', created: 1 });
  expect(f.drafts.prepare).toHaveBeenCalledWith({ customerKey: f.key, month: '2026-11', lines: [expect.objectContaining({ profile: 'prod', template: 'App', count: 3, amount_cents: 600 })] });
});
test('refuses incomplete snapshots or a missing customer', async () => {
  const f = fixture();
  delete f.snapshots['2026-11-03'];
  await expect(f.job.run()).rejects.toThrow('incomplete');
  expect(f.drafts.prepare).not.toHaveBeenCalled();
  f.snapshots['2026-11-03'] = { date: '2026-11-03', instance_policy: 'owned', records: [{ instance_id: 'x', owner: 'unknown@example.test', profile: 'prod', template: 'App', monthly_price_cents: 100 }] };
  await expect(f.job.run()).rejects.toThrow('Stripe customer');
  expect(f.drafts.prepare).not.toHaveBeenCalled();
});
test('requires review for older snapshots that omitted stopped instances', async () => {
  const f = fixture();
  delete f.snapshots['2026-11-03'].instance_policy;
  await expect(f.job.run()).rejects.toThrow('older instance policy');
  expect(f.drafts.prepare).not.toHaveBeenCalled();
});
test('does nothing without a configured Stripe account or snapshots', async () => {
  const f = fixture();
  delete f.account.secretKey;
  expect(await f.job.run()).toEqual({ month: '2026-11', created: 0 });
  expect(f.store.read).not.toHaveBeenCalled();
  f.account.secretKey = 'secret';
  f.store.read.mockResolvedValueOnce({});
  expect(await f.job.run()).toEqual({ month: '2026-11', created: 0 });
  expect(f.drafts.prepare).not.toHaveBeenCalled();
});
test('handles missing customer associations and blank email aliases safely', async () => {
  const f = fixture();
  f.customerStore.read = async () => ({});
  f.store.read.mockResolvedValueOnce({});
  expect(await f.job.run()).toEqual({ month: '2026-11', created: 0 });
  f.customerStore.read = async () => ({ stripe_customers: { [f.key]: { customer_id: 'cus_123', account_id: f.account.accountId, mode: f.account.mode, emails: [null, ' ', ' BUYER@example.test '] } } });
  expect(await f.job.run()).toEqual({ month: '2026-11', created: 1 });
});
test('rejects duplicate Stripe customers and overlapping email ownership', async () => {
  const f = fixture();
  const original = { customer_id: 'cus_123', account_id: f.account.accountId, mode: f.account.mode, email: 'buyer@example.test' };
  f.customerStore.read = async () => ({ stripe_customers: { first: original, second: { ...original, email: 'other@example.test' } } });
  await expect(f.job.run()).rejects.toThrow('Stripe customer is linked to multiple accounts');
  f.customerStore.read = async () => ({ stripe_customers: { first: original, second: { ...original, customer_id: 'cus_456', email: 'other@example.test', emails: [' BUYER@example.test '] } } });
  await expect(f.job.run()).rejects.toThrow('ownership is ambiguous');
  expect(f.drafts.prepare).not.toHaveBeenCalled();
});
test('rejects malformed snapshots before preparing any invoices', async () => {
  const f = fixture();
  f.snapshots['2026-11-03'].records = null;
  await expect(f.job.run()).rejects.toThrow('Invalid billing snapshot');
  expect(f.drafts.prepare).not.toHaveBeenCalled();
});
test('ignores unrelated Stripe accounts and does not create invoices for zero usage', async () => {
  const f = fixture();
  f.customerStore.read = async () => ({ stripe_customers: {
    unrelated: { customer_id: 'cus_other', account_id: 'different', mode: 'test', email: 'buyer@example.test' },
    wrongMode: { customer_id: 'cus_other2', account_id: f.account.accountId, mode: 'live', email: 'buyer@example.test' },
    missing: { account_id: f.account.accountId, mode: 'test', email: 'buyer@example.test' },
    [f.key]: { customer_id: 'cus_123', account_id: f.account.accountId, mode: f.account.mode, email: 'buyer@example.test' },
  } });
  for (const snapshot of Object.values(f.snapshots)) for (const record of snapshot.records) record.monthly_price_cents = 0;
  expect(await f.job.run()).toEqual({ month: '2026-11', created: 0 });
  expect(f.drafts.prepare).not.toHaveBeenCalled();
});
test('uses the system clock by default and counts only newly prepared invoices', async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2026-12-01T04:00:00Z'));
    const f = fixture();
    f.drafts.prepare.mockResolvedValue({});
    const job = createBillingMonthlyJob({ store: f.store, customerStore: f.customerStore, stripeSettings: { read: () => f.account }, drafts: f.drafts });
    expect(await job.run()).toEqual({ month: '2026-11', created: 0 });
    expect(f.drafts.prepare).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});
test('rerunning the job does not create a second invoice', async () => {
  const { createBillingDrafts } = require('../../lib/billing-drafts');
  const { createPaymentGuard } = require('../../lib/payment-guard');
  const f = fixture();
  const account = { accountId: 'acct_123', mode: 'test', secretKey: 'secret' };
  const state = { stripe_customers: { [f.key]: { customer_id: 'cus_123', account_id: account.accountId, mode: account.mode, email: 'buyer@example.test' } } };
  const customerStore = { read: async () => state, update: async mutate => mutate(state) };
  const calls = [];
  const drafts = createBillingDrafts({ customerStore, stripeSettings: { read: () => account }, paymentGuard: createPaymentGuard(customerStore), fetchImpl: async (url, opts) => {
    calls.push({ url, opts });
    if (!opts.method) return { ok: true, json: async () => ({ id: 'in_123', customer: 'cus_123', status: 'draft', livemode: false }) };
    return { ok: true, json: async () => url.endsWith('/invoices') ? { id: 'in_123', customer: 'cus_123', status: 'draft', livemode: false } : { id: 'ii_123', customer: 'cus_123', invoice: 'in_123', livemode: false } };
  } });
  const job = createBillingMonthlyJob({ store: { read: async () => f.snapshots }, customerStore, stripeSettings: { read: () => account }, drafts, now: () => new Date('2026-12-01T04:00:00Z') });
  expect((await job.run()).created).toBe(1);
  expect((await job.run()).created).toBe(0);
  expect(calls.filter(call => call.url.endsWith('/invoices') && call.opts.method === 'POST')).toHaveLength(1);
});
