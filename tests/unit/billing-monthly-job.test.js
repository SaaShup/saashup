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
  return { job, snapshots, drafts, key };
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
