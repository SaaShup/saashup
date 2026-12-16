const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAuthHelpers } = require('../../lib/auth');
const { createSharedStorage } = require('../../lib/shared-storage');
const { createCustomerStore } = require('../../lib/customer-store');
const { createBrandingStore, contextName } = require('../../lib/branding-store');
const { createBillingSnapshotStore } = require('../../lib/billing-snapshot-store');
const { customerContextName } = require('../../lib/customer-context-name');
const { calculateMonthlyPeak } = require('../../lib/billing-peak');

function setup(sameServer = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-scope-'));
  const state = { config: { profile: 'prod', profiles: { prod: { netbox: 'http://server-a', token: 'secret', tag: 'prod' }, test: { netbox: sameServer ? 'http://server-a' : 'http://server-b', token: 'secret', tag: 'test' } } } };
  const databases = new Map(); let id = 0;
  class Client {
    constructor(config) { this.server = config.netbox; }
    async list(_path, query) { return structuredClone((databases.get(this.server) || []).filter(item => !query?.q || item.name.includes(query.q))); }
    async request(method, url, { body } = {}) {
      const entries = databases.get(this.server) || []; databases.set(this.server, entries);
      if (method === 'POST') entries.push({ id: ++id, ...structuredClone(body) });
      else if (method === 'PATCH') Object.assign(entries.find(item => item.id === Number(url.split('/').filter(Boolean).at(-1))), structuredClone(body));
      return { payload: {} };
    }
  }
  const { selectedProfileConfig } = createAuthHelpers({ adminAllowedEmails: [], readState: () => state });
  const make = () => createSharedStorage({ dataPath: dir, readState: () => state, selectedProfileConfig, PaaShupClient: Client });
  const stores = resolver => ({ customers: createCustomerStore({ selectedProfileConfig: resolver.resolve, PaaShupClient: Client, dataPath: dir }), branding: createBrandingStore({ selectedProfileConfig: resolver.resolve, PaaShupClient: Client, dataPath: dir }), billing: createBillingSnapshotStore({ selectedProfileConfig: resolver.resolve, PaaShupClient: Client, dataPath: dir }) });
  return { dir, state, databases, make, stores, selectedProfileConfig };
}

test.each([true, false])('shared customer, branding and billing data survive profile switches and restarts (same server: %s)', async (sameServer) => {
  const t = setup(sameServer);
  try {
    const resolver = t.make(); await resolver.initialize();
    const stores = t.stores(resolver);
    await stores.customers.update(s => { s.users.buyer = { limit: 3 }; s.stripe_customers.key = { customer_id: 'cus_test' }; });
    await stores.branding.update(s => { s.brandings.Demo = { brand_footer: 'Demo' }; });
    const sample = { date: '2025-01-01', sampled_at: '2025-01-01T12:00:00Z', records: [{ instance_id: '1', owner: 'buyer@example.test', profile: 'test', template: 'app', monthly_price_cents: 500 }, { instance_id: '2', owner: 'buyer@example.test', profile: 'prod', template: 'app', monthly_price_cents: 1000 }] };
    await stores.billing.save(sample);
    t.state.config.profile = 'test';
    t.state.config.profiles.prod.tag = 'changed';
    const restarted = t.make(); await restarted.initialize();
    const after = t.stores(restarted);
    expect((await after.customers.read()).stripe_customers.key.customer_id).toBe('cus_test');
    expect((await after.customers.read()).users.buyer.limit).toBe(3);
    expect((await after.branding.read()).brandings.Demo.brand_footer).toBe('Demo');
    expect((await after.billing.read('2025-01'))['2025-01-01']).toEqual(sample);
    expect(calculateMonthlyPeak({ month: '2025-01', snapshots: await after.billing.read('2025-01'), owner: 'buyer@example.test' }).total_cents).toBe(1500);
    expect(restarted.resolve()).toMatchObject({ profile: 'prod', tag: 'prod', netbox: 'http://server-a' });
    t.state.config.profiles.prod.token = 'rotated';
    expect(restarted.resolve().token).toBe('rotated');
    t.state.config.profiles.prod.netbox = 'http://new-server';
    expect(() => restarted.resolve()).toThrow('connection changed');
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('fails closed if a locator is lost and the profile scope was changed', async () => {
  const t = setup();
  try {
    const original = t.selectedProfileConfig({ profile: 'prod' });
    t.databases.set(original.netbox, [{ id: 1, name: customerContextName(original) }]);
    t.state.config.profiles.prod.tag = 'new-tag';
    await expect(t.make().initialize()).rejects.toThrow('older or conflicting profile scope');
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('finds an existing storage scope even if another profile is selected', async () => {
  const t = setup();
  try {
    const original = t.selectedProfileConfig({ profile: 'prod' });
    t.databases.set(original.netbox, [{ id: 1, name: customerContextName(original), data: { saashup_customer_data_version: 1, users: { buyer: {} }, stripe_customers: {} } }, { id: 2, name: contextName(original), data: { saashup_branding_version: 1 } }]);
    t.state.config.profile = 'test';
    const resolver = t.make(); await resolver.initialize();
    expect(resolver.resolve().profile).toBe('prod');
    expect((await t.stores(resolver).customers.read()).users).toEqual({ buyer: {} });
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test.each([true, false])('refuses split data across profile scopes (same server: %s)', async (sameServer) => {
  const t = setup(sameServer);
  try {
    const prod = t.selectedProfileConfig({ profile: 'prod' });
    const other = t.selectedProfileConfig({ profile: 'test' });
    t.databases.set(prod.netbox, [{ id: 1, name: customerContextName(prod) }]);
    const otherContexts = t.databases.get(other.netbox) || [];
    otherContexts.push({ id: 2, name: contextName(other) });
    t.databases.set(other.netbox, otherContexts);
    const resolver = t.make();
    await expect(resolver.initialize()).rejects.toThrow('multiple profile scopes');
    expect(resolver.readScope()).toBeNull();
    expect(() => resolver.resolve()).toThrow('multiple profile scopes');
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});
