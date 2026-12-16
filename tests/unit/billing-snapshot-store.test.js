const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBillingSnapshotStore } = require('../../lib/billing-snapshot-store');

test('saves immutable daily snapshots in a monthly PaaShup context', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-snapshot-'));
  let context; let writes = 0; const methods = [];
  class Client {
    async list() { return context ? [structuredClone(context)] : []; }
    async request(method, _url, { body }) { writes++; methods.push(method); context = { id: 1, ...structuredClone(body) }; }
  }
  try {
    const store = createBillingSnapshotStore({ dataPath: dir, selectedProfileConfig: () => ({ profile: 'demo', netbox: 'http://paashup', token: 'token' }), PaaShupClient: Client });
    const snapshot = { date: '2026-12-11', sampled_at: '2026-12-11T00:01:00.000Z', records: [{ instance_id: 'a', monthly_price_cents: 1000 }] };
    expect(await store.save(snapshot)).toBe(true);
    expect(await store.save(snapshot)).toBe(false);
    await expect(store.save({ ...snapshot, records: [] })).rejects.toThrow('different billing snapshot');
    await expect(store.save({ ...snapshot, date: '2026-12-10' })).rejects.toThrow('Invalid billing snapshot');
    expect(await store.read('2026-12')).toEqual({ '2026-12-11': snapshot });
    expect(await store.months()).toEqual(['2026-12']);
    const nextDay = { date: '2026-12-12', sampled_at: '2026-12-12T00:01:00.000Z', records: [] };
    expect(await store.save(nextDay)).toBe(true);
    expect(await store.read('2026-12')).toEqual({ '2026-12-11': snapshot, '2026-12-12': nextDay });
    expect(methods).toEqual(['POST', 'PATCH']);
    expect(context.is_active).toBe(false);
    expect(writes).toBe(2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('rejects duplicate or malformed contexts and unavailable default profiles', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-context-errors-'));
  try {
    let contexts = [];
    let config = { profile: 'demo', netbox: 'http://paashup', token: 'token' };
    class Client { async list(_path, query) { return contexts.map(context => ({ ...context, name: query.q })); } }
    const store = createBillingSnapshotStore({ dataPath: dir, selectedProfileConfig: () => config, PaaShupClient: Client });
    await expect(store.read('2026-13')).rejects.toThrow('Invalid billing month');
    config = {}; await expect(store.read('2026-12')).rejects.toThrow('not configured');
    config = { profile: 'demo', netbox: 'http://paashup', token: 'token' };
    contexts = [{ id: 1 }, { id: 2 }]; await expect(store.read('2026-12')).rejects.toThrow('Duplicate');
    contexts = [{ id: 1, data: { saashup_billing_version: 1, days: [] } }]; await expect(store.read('2026-12')).rejects.toThrow('Invalid billing context');
    await expect(store.save({ date: '2026-02-30', sampled_at: '2026-03-02T00:00:00Z', records: [] })).rejects.toThrow('Invalid billing snapshot');
    await expect(store.save({ date: '2026-02-30', sampled_at: '2026-02-30T00:00:00Z', records: [] })).rejects.toThrow('Invalid billing snapshot');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('returns no usage before the first snapshot and rejects an absent snapshot', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-empty-'));
  try {
    class Client { async list() { return []; } }
    const store = createBillingSnapshotStore({ dataPath: dir, selectedProfileConfig: () => ({ netbox: 'http://paashup', token: 'token' }), PaaShupClient: Client });
    expect(await store.read('2026-12')).toEqual({});
    await expect(store.save()).rejects.toThrow('Invalid billing snapshot');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('keeps the snapshot lock when a PaaShup write outcome is uncertain', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-uncertain-'));
  class Client { async list() { return []; } async request() { throw new Error('timeout'); } }
  try {
    const store = createBillingSnapshotStore({ dataPath: dir, selectedProfileConfig: () => ({ netbox: 'http://paashup', token: 'token' }), PaaShupClient: Client });
    await expect(store.save({ date: '2026-12-11', sampled_at: '2026-12-11T00:01:00Z', records: [] })).rejects.toThrow('timeout');
    expect(fs.existsSync(path.join(dir, 'billing-snapshot-write.lock'))).toBe(true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a retained snapshot lock blocks later writes until recovery', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-busy-'));
  try {
    fs.mkdirSync(path.join(dir, 'billing-snapshot-write.lock'));
    const store = createBillingSnapshotStore({ dataPath: dir, selectedProfileConfig: () => ({ netbox: 'http://paashup', token: 'token' }), PaaShupClient: class {} });
    vi.useFakeTimers();
    const outcome = store.save({ date: '2026-12-11', sampled_at: '2026-12-11T00:01:00Z', records: [] }).catch(error => error);
    await vi.runAllTimersAsync();
    expect((await outcome).message).toContain('busy or requires recovery');
    expect(fs.existsSync(path.join(dir, 'billing-snapshot-write.lock'))).toBe(true);
  } finally { vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('snapshot storage refuses oversized contexts and ignores unrelated context names', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-size-'));
  let name = '';
  class Client {
    async list(_path, query) {
      name = query.q;
      return [{ name: `${query.q}2026-03` }, { name: `${query.q}2026-13` }, { name: `other-${query.q}2026-04` }, {}];
    }
    async request() { throw new Error('must not write oversized context'); }
  }
  try {
    const store = createBillingSnapshotStore({ dataPath: dir, selectedProfileConfig: () => ({ netbox: 'http://paashup', token: 'token' }), PaaShupClient: Client });
    expect(await store.months()).toEqual(['2026-03']);
    expect(name).toMatch(/^saashup-billing-/);
    await expect(store.save({ date: '2026-12-11', sampled_at: '2026-12-11T00:01:00Z', records: [{ large: 'x'.repeat(10 * 1024 * 1024) }] })).rejects.toThrow('size limit');
    expect(fs.existsSync(path.join(dir, 'billing-snapshot-write.lock'))).toBe(false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('snapshot storage propagates filesystem permission failures', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-permissions-')); const original = fs.mkdirSync;
  try {
    vi.spyOn(fs, 'mkdirSync').mockImplementation((name, ...args) => {
      if (String(name).endsWith('billing-snapshot-write.lock')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return original(name, ...args);
    });
    const store = createBillingSnapshotStore({ dataPath: dir, selectedProfileConfig: () => ({}), PaaShupClient: class {} });
    await expect(store.save({ date: '2026-12-11', sampled_at: '2026-12-11T00:01:00Z', records: [] })).rejects.toMatchObject({ code: 'EACCES' });
  } finally { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('concurrent snapshots for different days are both retained in the monthly context', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-concurrent-'));
  let context;
  class Client {
    async list() { return context ? [structuredClone(context)] : []; }
    async request(_method, _url, { body }) {
      await new Promise(resolve => setTimeout(resolve, 20));
      context = { id: 1, ...structuredClone(body) };
    }
  }
  try {
    const store = createBillingSnapshotStore({ dataPath: dir, selectedProfileConfig: () => ({ netbox: 'http://paashup', token: 'token' }), PaaShupClient: Client });
    const first = { date: '2026-12-10', sampled_at: '2026-12-10T12:00:00Z', records: [] };
    const second = { date: '2026-12-11', sampled_at: '2026-12-11T12:00:00Z', records: [] };
    expect(await Promise.all([store.save(first), store.save(second)])).toEqual([true, true]);
    expect(await store.read('2026-12')).toEqual({ '2026-12-10': first, '2026-12-11': second });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('creation samples persist alongside the daily snapshot', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-event-'));
  let context;
  class Client {
    async list() { return context ? [structuredClone(context)] : []; }
    async request(_method, _url, { body }) { context = { id: 1, ...structuredClone(body) }; }
  }
  try {
    const store = createBillingSnapshotStore({ dataPath: dir, selectedProfileConfig: () => ({ netbox: 'http://paashup', token: 'token' }), PaaShupClient: Client });
    const records = [{ instance_id: 'a', owner: 'a@example.test', profile: 'prod', template: 'app', monthly_price_cents: 500 }];
    await store.saveEvent({ sampled_at: '2026-12-11T12:00:00Z', records });
    await store.save({ date: '2026-12-11', sampled_at: '2026-12-11T13:00:00Z', records: [] });
    const days = await store.read('2026-12');
    const { calculateMonthlyPeak } = require('../../lib/billing-peak');
    expect(calculateMonthlyPeak({ month: '2026-12', snapshots: days, owner: 'a@example.test' }).total_cents).toBe(500);
    expect(calculateMonthlyPeak({ month: '2026-12', snapshots: days, owner: 'b@example.test' }).total_cents).toBe(0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
