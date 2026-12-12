const { test, expect } = require('@playwright/test');
const request = require('supertest');
const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { PaaShupClient } = require('../../lib/paashup');
const { createBillingSnapshotStore } = require('../../lib/billing-snapshot-store');
const { customerContextName } = require('../../lib/customer-context-name');
const { registerBillingRoutes } = require('../../api/billing');

test('billing snapshots persist in PaaShup and the API reports per-template monthly peaks', async () => {
  const base = process.env.INTEGRATION_PAASHUP_URL || 'http://127.0.0.1:8001';
  const token = process.env.INTEGRATION_PAASHUP_TOKEN || process.env.INTEGRATION_NETBOX_TOKEN || 'integration';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-billing-integration-'));
  // Give this test a unique context scope while sending requests to the real server.
  const config = { netbox: `${base}/billing-test-${randomUUID()}`, token };
  class TestClient extends PaaShupClient {
    constructor(value) { super({ ...value, netbox: base }); }
  }
  const store = () => createBillingSnapshotStore({ selectedProfileConfig: () => config, PaaShupClient: TestClient, dataPath: dir });
  const client = new TestClient(config);
  const name = customerContextName(config).replace(/^saashup-customer-data-/, 'saashup-billing-') + '-2025-01';
  const buyer = { issuer: 'https://identity.test', subject: 'buyer', email: 'buyer@example.test' };
  const record = (id, owner = buyer.email) => ({ instance_id: id, owner, profile: 'paid', template: 'example', monthly_price_cents: 1000 });
  const snapshot = (day, records) => ({ date: `2025-01-${day}`, sampled_at: `2025-01-${day}T12:00:00.000Z`, records });
  const snapshots = [snapshot('01', [record('1'), record('2')]), snapshot('02', [record('1')]), snapshot('03', [record('1'), record('2'), record('3'), record('other', 'other@example.test')])];
  try {
    const first = store();
    for (const sample of snapshots) expect(await first.save(sample)).toBe(true);
    expect(await first.save(snapshots[0])).toBe(false);
    // Recreate the store and HTTP application to simulate a process restart.
    const restarted = store();
    expect(Object.keys(await restarted.read('2025-01')).sort()).toEqual(snapshots.map(item => item.date));
    const app = express();
    const authorization = { requireProtectedLogin: (req, res, next) => { req.paymentIdentity = buyer; next(); } };
    registerBillingRoutes(app, { authorization, store: restarted, customerStore: { read: async () => ({ stripe_customers: {} }) }, stripeSettings: { read: () => ({}) }, now: () => new Date('2025-02-04T12:00:00Z') });
    const history = await request(app).get('/payment/history').expect(200);
    expect(history.body).toMatchObject({ currency: 'EUR', invoiced: false, periods: [{ month: '2025-01', total_cents: 3000, lines: [{ count: 3, amount_cents: 3000 }] }] });
    const upcoming = await request(app).get('/payment/upcoming').expect(200);
    expect(upcoming.body).toMatchObject({ month: '2025-02', total_cents: 0, next_billing_date: '2025-03-01', scheduled: false });
    const contexts = await client.list('/api/extras/config-contexts/', { q: name, limit: 1000 });
    expect(contexts.filter(item => item.name === name)).toHaveLength(1);
    expect(contexts.find(item => item.name === name).is_active).toBe(false);
  } finally {
    const contexts = await client.list('/api/extras/config-contexts/', { q: name, limit: 1000 });
    for (const context of contexts.filter(item => item.name === name)) await client.request('DELETE', `/api/extras/config-contexts/${context.id}/`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
