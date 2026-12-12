const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBrandingStore } = require('../../lib/branding-store');
const { migrateBranding } = require('../../addto/003-branding-context');

test('migrates branding and images, verifies them, and preserves references', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'branding-context-'));
  let context; let writes = 0;
  class Client {
    async list() { return context ? [structuredClone(context)] : []; }
    async request(_method, _url, { body }) { writes++; context = { id: 4, ...structuredClone(body) }; }
  }
  try {
    const store = createBrandingStore({ dataPath: dir, selectedProfileConfig: () => ({ profile: 'demo', netbox: 'http://paashup', token: 'token' }), PaaShupClient: Client });
    const file = 'abc123abc123-logo.webp';
    fs.mkdirSync(path.join(dir, 'branding'));
    fs.writeFileSync(path.join(dir, 'branding', file), 'image');
    let state = { brandings: { Demo: { id: 'abc123abc123', brand_logo: `/branding-assets/${file}?v=1` } }, error_page_branding: 'Demo', config: {} };
    await migrateBranding({ store, dataPath: dir, state, writeState: fn => { state = fn(state); } });
    const saved = await store.read();
    expect(saved.brandings.Demo.brand_logo).toContain(file);
    expect(Buffer.from(saved.assets[file], 'base64').toString()).toBe('image');
    expect(saved.error_page_branding).toBe('Demo');
    expect(state.brandings).toBeUndefined();
    expect(fs.existsSync(path.join(dir, 'branding', file))).toBe(false);
    expect(context.is_active).toBe(false);
    await expect(store.update(s => { s.assets.large = 'x'.repeat(10 * 1024 * 1024); })).rejects.toThrow('10 MB');
    expect(writes).toBe(1);
    expect((await store.read()).assets[file]).toBe(saved.assets[file]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('branding migration refuses conflicting remote data and leaves local data intact', async () => {
  let writes = 0;
  const store = { read: async () => ({ brandings: { Other: {} }, assets: {}, error_page_branding: '' }), update: async () => { writes++; } };
  const state = { brandings: { Local: {} } };
  await expect(migrateBranding({ store, state, dataPath: '/unused', writeState: () => { writes++; } })).rejects.toThrow('refusing to overwrite');
  expect(writes).toBe(0);
  expect(state.brandings.Local).toEqual({});
});

test('branding context retains its lock after an uncertain PaaShup write', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'branding-uncertain-'));
  class Client { async list() { return []; } async request() { throw new Error('timeout'); } }
  try {
    const store = createBrandingStore({ dataPath: dir, selectedProfileConfig: () => ({ netbox: 'http://paashup', token: 'token' }), PaaShupClient: Client });
    await expect(store.update(s => { s.brandings.Demo = {}; })).rejects.toThrow('timeout');
    expect(fs.existsSync(path.join(dir, 'branding-context-write.lock'))).toBe(true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a retained branding lock blocks later changes until recovery', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'branding-busy-'));
  try {
    fs.mkdirSync(path.join(dir, 'branding-context-write.lock'));
    const store = createBrandingStore({ dataPath: dir, selectedProfileConfig: () => ({ netbox: 'http://paashup', token: 'token' }), PaaShupClient: class {} });
    vi.useFakeTimers();
    const outcome = store.update(() => {}).catch(error => error);
    await vi.runAllTimersAsync();
    expect((await outcome).message).toContain('busy or requires recovery');
    expect(fs.existsSync(path.join(dir, 'branding-context-write.lock'))).toBe(true);
  } finally { vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('branding storage validates contexts and updates an existing context', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'branding-validation-'));
  let contexts = []; let request;
  class Client {
    async list(_path, query) { return contexts.map(context => ({ ...context, name: query.q })); }
    async request(method, url, { body }) { request = { method, url, body }; contexts = [{ id: 8, ...body }]; }
  }
  try {
    let config = {};
    const store = createBrandingStore({ dataPath: dir, selectedProfileConfig: () => config, PaaShupClient: Client });
    await expect(store.read()).rejects.toThrow('not configured');
    config = { profile: 'demo', netbox: 'http://paashup', token: 'token' };
    contexts = [{ id: 1 }, { id: 2 }]; await expect(store.read()).rejects.toThrow('Duplicate branding');
    contexts = [{ id: 8, data: {} }]; await expect(store.read()).rejects.toThrow('Invalid branding context');
    contexts = [{ id: 8, data: { saashup_branding_version: 1, brandings: {}, assets: {} } }];
    await store.update(state => { state.brandings.Demo = { brand_footer: 'Demo' }; });
    expect(request).toMatchObject({ method: 'PATCH', url: '/api/extras/config-contexts/8/' });
    expect((await store.read()).brandings.Demo.brand_footer).toBe('Demo');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('branding storage propagates filesystem permission failures', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'branding-permissions-')); const original = fs.mkdirSync;
  try {
    vi.spyOn(fs, 'mkdirSync').mockImplementation((name, ...args) => {
      if (String(name).endsWith('branding-context-write.lock')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return original(name, ...args);
    });
    const store = createBrandingStore({ dataPath: dir, selectedProfileConfig: () => ({}), PaaShupClient: class {} });
    await expect(store.update(() => {})).rejects.toMatchObject({ code: 'EACCES' });
  } finally { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('branding validation failure releases the lock and a corrected update can proceed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'branding-retry-'));
  let context; let writes = 0;
  class Client {
    async list() { return context ? [context] : []; }
    async request(_method, _url, { body }) { writes++; context = { id: 1, ...structuredClone(body) }; }
  }
  try {
    const store = createBrandingStore({ dataPath: dir, selectedProfileConfig: () => ({ profile: 'prod', netbox: 'http://paashup', token: 'token' }), PaaShupClient: Client });
    await expect(store.update(() => { throw new Error('invalid change'); })).rejects.toThrow('invalid change');
    expect(fs.existsSync(path.join(dir, 'branding-context-write.lock'))).toBe(false);
    expect(writes).toBe(0);
    await store.update(state => { state.brandings.Demo = { brand_footer: 'Saved' }; });
    expect((await store.read()).brandings.Demo.brand_footer).toBe('Saved');
    expect(writes).toBe(1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('branding updates preserve both changes when writes overlap', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'branding-concurrent-'));
  let context;
  class Client {
    async list() { return context ? [structuredClone(context)] : []; }
    async request(_method, _url, { body }) {
      await new Promise(resolve => setTimeout(resolve, 20));
      context = { id: 1, ...structuredClone(body) };
    }
  }
  try {
    const store = createBrandingStore({ dataPath: dir, selectedProfileConfig: () => ({ netbox: 'http://paashup', token: 'token' }), PaaShupClient: Client });
    await Promise.all([
      store.update(state => { state.brandings.First = { brand_footer: 'First' }; }),
      store.update(state => { state.brandings.Second = { brand_footer: 'Second' }; }),
    ]);
    expect(Object.keys((await store.read()).brandings).sort()).toEqual(['First', 'Second']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
