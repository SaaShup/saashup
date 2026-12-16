const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCustomerStore } = require('../../lib/customer-store');

test('serializes context updates and reads the saved data', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'customer-context-'));
  let context;
  class Client {
    async list() { return context ? [structuredClone(context)] : []; }
    async request(_method, _url, { body }) { await new Promise(resolve => setTimeout(resolve, 5)); context = { id: 1, ...structuredClone(body) }; }
  }
  try {
    const store = createCustomerStore({ dataPath: dir, selectedProfileConfig: () => ({ netbox: 'http://example.test', token: 'token' }), PaaShupClient: Client });
    await Promise.all([
      store.update(s => { s.users.a = { templates: { app: 1 } }; }),
      store.update(s => { s.stripe_customers.key = { customer_id: 'cus_1' }; }),
    ]);
    expect(await store.read()).toEqual({ users: { a: { templates: { app: 1 } } }, stripe_customers: { key: { customer_id: 'cus_1' } } });
    expect(context.is_active).toBe(false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('preserves a global billing lock across unrelated customer data updates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'customer-billing-lock-'));
  let context;
  class Client {
    async list() { return context ? [structuredClone(context)] : []; }
    async request(_method, _url, { body }) { context = { id: 1, ...structuredClone(body) }; }
  }
  try {
    const store = createCustomerStore({ dataPath: dir, selectedProfileConfig: () => ({ netbox: 'http://example.test', token: 'token' }), PaaShupClient: Client });
    await store.update(s => { s.payment_global_lock = { purpose: 'monthly-invoices', token: 'operation' }; });
    await store.update(s => { s.users.a = {}; });
    expect((await store.read()).payment_global_lock).toEqual({ purpose: 'monthly-invoices', token: 'operation' });
    await store.update(s => { delete s.payment_global_lock; });
    expect((await store.read()).payment_global_lock).toBeUndefined();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('preserves the write lock when PaaShup may have accepted an update', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'customer-context-uncertain-'));
  class Client { async list() { return []; } async request() { throw new Error('connection lost'); } }
  try {
    const store = createCustomerStore({ dataPath: dir, selectedProfileConfig: () => ({ netbox: 'http://example.test', token: 'token' }), PaaShupClient: Client });
    await expect(store.update(state => { state.users.buyer = {}; })).rejects.toThrow('connection lost');
    expect(fs.existsSync(path.join(dir, 'customer-context-write.lock'))).toBe(true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('rejects duplicate and malformed customer contexts before updating', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'customer-context-invalid-'));
  let contexts = [];
  class Client { async list() { return contexts; } }
  try {
    const store = createCustomerStore({ dataPath: dir, selectedProfileConfig: () => ({ netbox: 'http://example.test', token: 'token' }), PaaShupClient: Client });
    contexts = [{ name: 'saashup-customer-data', id: 1 }, { name: 'saashup-customer-data', id: 2 }];
    await expect(store.update(() => {})).rejects.toThrow('Duplicate customer');
    expect(fs.existsSync(path.join(dir, 'customer-context-write.lock'))).toBe(false);
    contexts = [{ name: 'saashup-customer-data', id: 1, data: {} }];
    await expect(store.read()).rejects.toThrow('Invalid customer context');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a retained customer-data lock prevents a second writer until recovery', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'customer-context-busy-'));
  try {
    fs.mkdirSync(path.join(dir, 'customer-context-write.lock'));
    const store = createCustomerStore({ dataPath: dir, selectedProfileConfig: () => ({ netbox: 'http://paashup', token: 'token' }), PaaShupClient: class {} });
    vi.useFakeTimers();
    const outcome = store.update(() => {}).catch(error => error);
    await vi.runAllTimersAsync();
    expect(await outcome).toMatchObject({ status: 503, message: expect.stringContaining('busy or requires recovery') });
    expect(fs.existsSync(path.join(dir, 'customer-context-write.lock'))).toBe(true);
  } finally { vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a filesystem permission error does not masquerade as a busy lock', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'customer-context-permissions-'));
  const original = fs.mkdirSync;
  try {
    vi.spyOn(fs, 'mkdirSync').mockImplementation((name, ...args) => {
      if (String(name).endsWith('customer-context-write.lock')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return original(name, ...args);
    });
    const store = createCustomerStore({ dataPath: dir, selectedProfileConfig: () => ({}), PaaShupClient: class {} });
    await expect(store.update(() => {})).rejects.toMatchObject({ code: 'EACCES' });
  } finally { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('customer storage ignores contexts for other profiles and rejects an unconfigured default profile', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'customer-context-scope-'));
  let config = { profile: 'prod', netbox: 'http://paashup', token: 'token' };
  class Client {
    async list() { return [{ id: 2, name: 'saashup-customer-data-other-deadbeef0000', data: { saashup_customer_data_version: 1, users: { other: {} } } }]; }
  }
  try {
    const store = createCustomerStore({ dataPath: dir, selectedProfileConfig: () => config, PaaShupClient: Client });
    expect(await store.read()).toEqual({ users: {}, stripe_customers: {} });
    config = { profile: 'prod', netbox: 'http://paashup' };
    await expect(store.update(() => {})).rejects.toMatchObject({ status: 503 });
    expect(fs.existsSync(path.join(dir, 'customer-context-write.lock'))).toBe(false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a rejected customer mutation releases its lock without writing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'customer-context-rejected-'));
  const write = vi.fn();
  class Client { async list() { return []; } async request(...args) { return write(...args); } }
  try {
    const store = createCustomerStore({ dataPath: dir, selectedProfileConfig: () => ({ netbox: 'http://paashup', token: 'token' }), PaaShupClient: Client });
    await expect(store.update(() => { throw new Error('invalid change'); })).rejects.toThrow('invalid change');
    expect(write).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(dir, 'customer-context-write.lock'))).toBe(false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
