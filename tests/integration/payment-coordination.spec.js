const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCustomerStore } = require('../../lib/customer-store');
const { createPaymentGuard } = require('../../lib/payment-guard');

test('customer context serializes competing payment operations', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-payment-integration-'));
  let context;
  class Client {
    async list() { return context ? [structuredClone(context)] : []; }
    async request(_method, _url, { body }) { context = { id: 1, ...structuredClone(body) }; }
  }
  const options = { dataPath: dir, selectedProfileConfig: () => ({ netbox: 'http://paashup', token: 'token' }), PaaShupClient: Client };
  const a = createPaymentGuard(createCustomerStore(options));
  const b = createPaymentGuard(createCustomerStore(options));
  const identity = { issuer: 'https://identity.test', subject: 'buyer' };
  try {
    const results = await Promise.allSettled([a.acquire(identity, 'create-instance'), b.acquire(identity, 'remove-card')]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')[0].reason.status).toBe(409);
    expect(Object.keys(context.data.payment_locks)).toHaveLength(1);
    await results.find(result => result.status === 'fulfilled').value();
    expect(Object.keys(context.data.payment_locks)).toHaveLength(0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
