const { migrateCustomerContext } = require('../../addto/001-customer-context');

test('copies customer records once and refuses to overwrite a changed context', async () => {
  const contexts = [];
  const client = {
    list: async () => structuredClone(contexts),
    request: async (_method, _url, { body }) => { contexts.push({ id: 1, ...structuredClone(body) }); },
  };
  const state = { users: { 'buyer@example.test': { templates: { app: 2 } } }, stripe_customers: { hash: { customer_id: 'cus_123' } } };
  expect(await migrateCustomerContext({ client, state })).toEqual({ status: 'copied' });
  expect(contexts[0].is_active).toBe(false);
  expect(await migrateCustomerContext({ client, state })).toEqual({ status: 'already-present' });
  await expect(migrateCustomerContext({ client, state: { ...state, users: {} } })).rejects.toThrow('refusing to overwrite');
  expect(contexts).toHaveLength(1);
});

test('rejects duplicate contexts and unverifiable writes', async () => {
  const duplicate = { list: async () => [{ name: 'saashup-customer-data' }, { name: 'saashup-customer-data' }] };
  await expect(migrateCustomerContext({ client: duplicate, state: {} })).rejects.toThrow('Duplicate');
  const missing = { list: async () => [], request: async () => {} };
  await expect(migrateCustomerContext({ client: missing, state: {} })).rejects.toThrow('Could not verify');
});

test('startup runs once after success and retries failures', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { runStartupMigrations } = require('../../lib/startup-migrations');
  const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-migration-'));
  try {
    const contexts = [];
    let fail = true;
    class Client {
      async list() { if (fail) throw new Error('offline'); return structuredClone(contexts); }
      async request(method, _url, { body }) { if (method === 'PATCH') Object.assign(contexts[0], structuredClone(body)); else contexts.push({ id: 1, ...structuredClone(body) }); }
    }
    const deps = { appPath: path.resolve(__dirname, '../..'), dataPath, readState: () => ({ users: { buyer: {} } }), selectedProfileConfig: () => ({ netbox: 'http://example.test', token: 'test' }), PaaShupClient: Client, log: {} };
    await expect(runStartupMigrations(deps)).rejects.toThrow('offline');
    expect(fs.existsSync(path.join(dataPath, 'migrations/001-customer-context.done'))).toBe(false);
    fail = false;
    expect(await runStartupMigrations(deps)).toBe('applied');
    fail = true;
    expect(await runStartupMigrations(deps)).toBe('already-applied');
  } finally { fs.rmSync(dataPath, { recursive: true, force: true }); }
});

test('cutover removes local records only when the context matches', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const { runStartupMigrations } = require('../../lib/startup-migrations');
  const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'customer-cutover-'));
  try {
    fs.mkdirSync(path.join(dataPath, 'migrations'));
    fs.writeFileSync(path.join(dataPath, 'migrations/001-customer-context.done'), 'done');
    let state = { users: { buyer: {} }, stripe_customers: { abc: { customer_id: 'cus_1' } }, config: { profile: 'default' } };
    let context = { users: {}, stripe_customers: {} };
    const deps = { appPath: path.resolve(__dirname, '../..'), dataPath, readState: () => state, writeState: fn => { state = fn(state); }, customerStore: { read: async () => context }, log: {} };
    await expect(runStartupMigrations(deps)).rejects.toThrow('differ');
    expect(state.stripe_customers.abc.customer_id).toBe('cus_1');
    context = { users: structuredClone(state.users), stripe_customers: structuredClone(state.stripe_customers) };
    await expect(runStartupMigrations(deps)).resolves.toBe('already-applied');
    expect(state).toEqual({ config: { profile: 'default' } });
  } finally { fs.rmSync(dataPath, { recursive: true, force: true }); }
});

test('startup migrates legacy branding once and retains it when migration fails', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const { runStartupMigrations } = require('../../lib/startup-migrations');
  const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'branding-startup-'));
  try {
    fs.mkdirSync(path.join(dataPath, 'migrations'));
    fs.writeFileSync(path.join(dataPath, 'migrations/001-customer-context.done'), 'done');
    let state = { brandings: { Demo: { brand_footer: 'Demo' } }, error_page_branding: 'Demo' };
    let remote = { brandings: {}, assets: {}, error_page_branding: '' }; let fail = true; let writes = 0;
    const brandingStore = { read: async () => remote, update: async fn => { if (fail) throw new Error('offline'); remote = fn(remote); writes++; } };
    const deps = { appPath: path.resolve(__dirname, '../..'), dataPath, readState: () => state, writeState: fn => { state = fn(state); }, brandingStore, log: {} };
    await expect(runStartupMigrations(deps)).rejects.toThrow('offline');
    expect(state.brandings.Demo).toBeDefined();
    expect(fs.existsSync(path.join(dataPath, 'migrations/003-branding-context.done'))).toBe(false);
    fail = false;
    await expect(runStartupMigrations(deps)).resolves.toBe('already-applied');
    expect(remote.brandings.Demo.brand_footer).toBe('Demo');
    expect(state.brandings).toBeUndefined();
    expect(fs.existsSync(path.join(dataPath, 'migrations/003-branding-context.done'))).toBe(true);
    await runStartupMigrations(deps);
    expect(writes).toBe(1);
  } finally { fs.rmSync(dataPath, { recursive: true, force: true }); }
});

test('startup migrates the selected error-page branding even without saved branding definitions', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const { runStartupMigrations } = require('../../lib/startup-migrations');
  const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'branding-selection-'));
  try {
    let state = { error_page_branding: 'Missing' };
    let remote = { brandings: {}, assets: {}, error_page_branding: '' };
    const brandingStore = { read: async () => remote, update: async fn => { remote = fn(remote); } };
    await runStartupMigrations({ appPath: path.resolve(__dirname, '../..'), dataPath, readState: () => state, writeState: fn => { state = fn(state); }, brandingStore, log: {} });
    expect(remote.error_page_branding).toBe('Missing');
    expect(state.error_page_branding).toBeUndefined();
    expect(fs.existsSync(path.join(dataPath, 'migrations/003-branding-context.done'))).toBe(true);
  } finally { fs.rmSync(dataPath, { recursive: true, force: true }); }
});

test('startup marks empty branding migration complete without changing remote data', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const { runStartupMigrations } = require('../../lib/startup-migrations');
  const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'branding-empty-'));
  try {
    const brandingStore = { read: vi.fn(), update: vi.fn() };
    await runStartupMigrations({ appPath: path.resolve(__dirname, '../..'), dataPath, readState: () => ({ brandings: {}, error_page_branding: '' }), brandingStore, log: {} });
    expect(brandingStore.read).not.toHaveBeenCalled();
    expect(brandingStore.update).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(dataPath, 'migrations/003-branding-context.done'))).toBe(true);
  } finally { fs.rmSync(dataPath, { recursive: true, force: true }); }
});

test('startup migration requires a configured default profile before moving customer data', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const { runStartupMigrations } = require('../../lib/startup-migrations');
  const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-profile-'));
  try {
    const deps = { appPath: path.resolve(__dirname, '../..'), dataPath, readState: () => ({ users: { buyer: {} } }), selectedProfileConfig: () => ({}), PaaShupClient: class {}, log: {} };
    await expect(runStartupMigrations(deps)).rejects.toThrow('default profile needs a PaaShup URL');
    expect(fs.existsSync(path.join(dataPath, 'migrations/001-customer-context.done'))).toBe(false);
    await expect(runStartupMigrations({ ...deps, appPath: dataPath })).resolves.toBe('not-installed');
  } finally { fs.rmSync(dataPath, { recursive: true, force: true }); }
});

test('customer context ID migration waits until a default profile is configured', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const { runStartupMigrations } = require('../../lib/startup-migrations');
  const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-deferred-'));
  let config = {};
  class Client { async list() { return []; } }
  try {
    const deps = { appPath: path.resolve(__dirname, '../..'), dataPath, readState: () => ({}), selectedProfileConfig: () => config, PaaShupClient: Client, log: {} };
    await runStartupMigrations(deps);
    const marker = path.join(dataPath, 'migrations/002-customer-context-id.done');
    expect(fs.existsSync(marker)).toBe(false);
    config = { profile: 'prod', netbox: 'http://paashup', token: 'token' };
    await runStartupMigrations(deps);
    expect(fs.existsSync(marker)).toBe(true);
  } finally { fs.rmSync(dataPath, { recursive: true, force: true }); }
});

test('customer context ID migration retries after a failed rename without marking it complete', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const { runStartupMigrations } = require('../../lib/startup-migrations');
  const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-rename-retry-'));
  let context = { id: 8, name: 'saashup-customer-data', data: { saashup_customer_data_version: 1, users: { buyer: {} } } };
  let fail = true;
  class Client {
    async list() { return [structuredClone(context)]; }
    async request(_method, _url, { body }) {
      if (fail) throw new Error('PaaShup offline');
      context = { ...context, ...body };
    }
  }
  try {
    fs.mkdirSync(path.join(dataPath, 'migrations'));
    fs.writeFileSync(path.join(dataPath, 'migrations/001-customer-context.done'), 'done');
    const deps = { appPath: path.resolve(__dirname, '../..'), dataPath, readState: () => ({}), selectedProfileConfig: () => ({ profile: 'prod', netbox: 'http://paashup', token: 'token' }), PaaShupClient: Client, log: {} };
    const marker = path.join(dataPath, 'migrations/002-customer-context-id.done');
    await expect(runStartupMigrations(deps)).rejects.toThrow('PaaShup offline');
    expect(fs.existsSync(marker)).toBe(false);
    expect(context.name).toBe('saashup-customer-data');
    fail = false;
    await runStartupMigrations(deps);
    expect(fs.existsSync(marker)).toBe(true);
    expect(context.name).toMatch(/^saashup-customer-data-prod-/);
    expect(context.data.users).toEqual({ buyer: {} });
  } finally { fs.rmSync(dataPath, { recursive: true, force: true }); }
});
