const { createBillingSnapshotJob } = require('../../lib/billing-snapshot-job');

test('does not access billing storage when no profile has payments enabled', async () => {
  const read = vi.fn(() => { throw new Error('Storage unavailable'); });
  const job = createBillingSnapshotJob({ readState: () => ({ config: { profiles: {} } }), parseProfiles: value => value || {}, store: { read } });
  expect(await job.run()).toBe(false);
  expect(read).not.toHaveBeenCalled();
});

test('captures running and stopped paid instances and never resamples a recorded day', async () => {
  const days = {}; let calls = 0;
  class Client {
    async request(_method, path) {
      calls++;
      if (path.includes('config-contexts')) return { payload: [{ id: 1, is_active: true }] };
      if (path.includes('containers')) return { payload: [{ id: 10, state: 'running', labels: { name: 'Tile', owner: 'A@EXAMPLE.TEST' } }, { id: 11, state: 'exited', labels: { name: 'Tile', owner: 'a@example.test' } }] };
      throw new Error('unexpected path');
    }
  }
  const job = createBillingSnapshotJob({ readState: () => ({ config: { profiles: { prod: { payment_required: true } } } }), parseProfiles: x => x, selectedProfileConfig: () => ({ netbox: 'http://paashup', token: 'token' }), PaaShupClient: Client, hostMatchesTag: () => true, labelMapFromContainer: c => c.labels, templateLabelValue: (l, k) => l[k], containerEnvValue: () => '', ownerEnvVarName: () => 'OWNER', templateEntriesFromConfigContext: () => [{ name: 'Tile', template: { config_profile: 'prod', monthly_price_cents: 1000 } }], templateCatalogScope: () => ({}), store: { read: async () => days, save: async snapshot => { days[snapshot.date] = snapshot; return true; } }, now: () => new Date('2026-12-11T00:01:00Z') });
  expect(await job.run()).toBe(true);
  expect(days['2026-12-11'].records).toHaveLength(2);
  for (const record of days['2026-12-11'].records) expect(record).toMatchObject({ profile: 'prod', template: 'Tile', owner: 'a@example.test', monthly_price_cents: 1000 });
  const previous = calls;
  expect(await job.run()).toBe(false);
  expect(calls).toBe(previous);
});

function fixture(options = {}) {
  const days = {};
  const saveEvent = vi.fn();
  const containers = options.containers || [{ id: 1, state: 'running', labels: { name: 'Tile', owner: 'buyer@example.test' } }];
  const requests = [];
  class Client {
    async request(_method, path, { query } = {}) {
      requests.push({ path, query });
      if (options.respond) return options.respond(path, query);
      if (path.includes('config-contexts')) return { payload: [{ id: 1, is_active: true }] };
      if (path.includes('hosts')) return { payload: options.hosts || [{ id: 7 }] };
      if (path.includes('containers')) return { payload: containers };
      throw new Error('unexpected path');
    }
  }
  const job = createBillingSnapshotJob({
    readState: () => ({ config: { profiles: options.profiles || { prod: { payment_required: true } } } }), parseProfiles: x => x,
    selectedProfileConfig: () => options.config || { netbox: 'http://paashup', token: 'token' }, PaaShupClient: Client,
    hostMatchesTag: h => h.id === 7, labelMapFromContainer: c => c.labels || {}, templateLabelValue: (l, k) => l[k],
    containerEnvValue: () => options.envOwner || '', ownerEnvVarName: () => 'OWNER',
    templateEntriesFromConfigContext: () => options.templates || [{ name: 'Tile', template: { config_profile: 'prod', monthly_price_cents: 1000 } }],
    templateCatalogScope: () => ({}), store: { read: async () => days, save: async snapshot => { days[snapshot.date] = snapshot; return true; }, saveEvent },
    now: options.useDefaultClock ? undefined : options.now || (() => new Date('2026-12-11T00:01:00Z')),
  });
  return { job, days, requests, saveEvent };
}

test('snapshot filters paid profiles, tagged hosts and infrastructure; owner can come from the environment', async () => {
  const f = fixture({ config: { netbox: 'http://paashup/', token: 'token', tag: 'prod' }, envOwner: 'BUYER@example.test', containers: [
    { id: 1, state: { value: 'running' }, labels: { template: 'Tile' } },
    { id: 2, state: 'running', labels: {} },
    { id: 3, state: 'stopped', labels: { name: 'Tile' } },
  ] });
  expect(await f.job.run()).toBe(true);
  expect(f.days['2026-12-11'].records).toHaveLength(2);
  for (const record of f.days['2026-12-11'].records) expect(record).toMatchObject({ owner: 'buyer@example.test', template: 'Tile' });
  expect(f.requests.find(r => r.path.includes('containers')).query.host_id).toEqual([7]);
  expect(await fixture({ profiles: { prod: { payment_required: false } } }).job.run()).toBe(false);
  expect(await fixture({ config: { netbox: 'http://paashup', token: 'token', tag: 'prod' }, hosts: [{ id: 8 }] }).job.collect()).toEqual([]);
});

test('default clock records the UTC date of the successful snapshot', async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2027-01-01T00:01:00Z'));
    const f = fixture({ useDefaultClock: true });
    expect(await f.job.run()).toBe(true);
    expect(f.days['2027-01-01'].sampled_at).toBe('2027-01-01T00:01:00.000Z');
  } finally { vi.useRealTimers(); }
});

test('snapshot fails closed for missing credentials, ownership, price, instance identity and template', async () => {
  await expect(fixture({ config: {} }).job.collect()).rejects.toThrow('inventory is unavailable');
  await expect(fixture({ containers: [{ state: 'running', labels: { name: 'Tile', owner: 'x' } }] }).job.collect()).rejects.toThrow('stable ID');
  await expect(fixture({ containers: [{ id: 1, state: 'running', labels: { name: 'Tile' } }] }).job.collect()).rejects.toThrow('owner or price');
  await expect(fixture({ templates: [{ name: 'Tile', template: {} }] }).job.collect()).rejects.toThrow('owner or price');
  await expect(fixture({ templates: [{ name: 'Other', template: { monthly_price_cents: 100 } }] }).job.collect()).rejects.toThrow('ambiguous');
  await expect(fixture({ profiles: { prod: { payment_required: true }, other: { payment_required: true } }, templates: [{ name: 'Tile', template: { monthly_price_cents: 100 } }] }).job.collect()).rejects.toThrow('ambiguous');
});

test('snapshot validates paginated inventory and retries a scan crossing UTC midnight', async () => {
  const paged = fixture({ respond: path => {
    if (path.includes('config-contexts')) return { payload: { results: [{ id: 1 }], next: '/page-2' } };
    if (path === '/page-2') return { payload: { results: [], next: null } };
    return { payload: { results: [{ id: 1, state: 'running', labels: { name: 'Tile', owner: 'buyer@example.test' } }], next: null } };
  } });
  expect(await paged.job.collect()).toHaveLength(1);
  await expect(fixture({ respond: () => ({ payload: { results: [], next: '/loop' } }) }).job.collect()).rejects.toThrow('pagination loop');
  await expect(fixture({ respond: () => ({ payload: {} }) }).job.collect()).rejects.toThrow('Incomplete billing inventory');
  let count = 0;
  const crossed = fixture({ now: () => new Date(count++ ? '2026-12-12T00:00:00Z' : '2026-12-11T23:59:59Z') });
  await expect(crossed.job.run()).rejects.toThrow('crossed a UTC day');
  expect(crossed.days).toEqual({});
});

test('snapshot refuses to record a day when one paid profile is unavailable', async () => {
  const saved = vi.fn();
  const job = createBillingSnapshotJob({
    readState: () => ({ config: { profiles: { good: { payment_required: true }, bad: { payment_required: true } } } }),
    parseProfiles: value => value,
    selectedProfileConfig: ({ profile }) => profile === 'good' ? { netbox: 'http://paashup', token: 'token' } : {},
    PaaShupClient: class { async request(_method, path) { return { payload: path.includes('config-contexts') ? [] : [] }; } },
    hostMatchesTag: () => true, labelMapFromContainer: () => ({}), templateLabelValue: () => '', containerEnvValue: () => '', ownerEnvVarName: () => 'OWNER', templateEntriesFromConfigContext: () => [], templateCatalogScope: () => ({}),
    store: { read: async () => ({}), save: saved }, now: () => new Date('2026-12-11T00:01:00Z'),
  });
  await expect(job.run()).rejects.toThrow('profile bad');
  expect(saved).not.toHaveBeenCalled();
});

test('identical container IDs on different PaaShup servers are billed separately', async () => {
  class Client {
    constructor(config) { this.config = config; }
    async request(_method, path) {
      if (path.includes('config-contexts')) return { payload: [{ profile: this.config.profile }] };
      return { payload: [{ id: 42, state: 'running', labels: { name: 'Tile', owner: 'buyer@example.test' } }] };
    }
  }
  const job = createBillingSnapshotJob({
    readState: () => ({ config: { profiles: { alpha: { payment_required: true }, beta: { payment_required: true } } } }),
    parseProfiles: value => value,
    selectedProfileConfig: ({ profile }) => ({ profile, netbox: `https://${profile}.example.test`, token: 'token' }),
    PaaShupClient: Client, hostMatchesTag: () => true, labelMapFromContainer: container => container.labels,
    templateLabelValue: (labels, key) => labels[key], containerEnvValue: () => '', ownerEnvVarName: () => 'OWNER',
    templateEntriesFromConfigContext: context => [{ name: 'Tile', template: { config_profile: context.profile, monthly_price_cents: 1000 } }],
    templateCatalogScope: () => ({}), store: {},
  });
  const records = await job.collect();
  expect(records).toHaveLength(2);
  expect(records.map(record => record.profile).sort()).toEqual(['alpha', 'beta']);
  expect(new Set(records.map(record => record.instance_id)).size).toBe(2);
});

test('a zero-price paid template is valid but negative and fractional prices fail closed', async () => {
  const template = price => [{ name: 'Tile', template: { config_profile: 'prod', monthly_price_cents: price } }];
  expect(await fixture({ templates: template(0) }).job.collect()).toMatchObject([{ monthly_price_cents: 0 }]);
  for (const price of [-1, 10.5, '1000']) {
    await expect(fixture({ templates: template(price) }).job.collect()).rejects.toThrow('owner or price');
  }
});

test('creation records only its owner and requires the new instance in inventory', async () => {
  const saved = vi.fn();
  class Client { async request(_method, path) { return { payload: path.includes('config-contexts') ? [{ id: 1 }] : [
    { id: 1, state: 'running', labels: { name: 'Tile', owner: 'buyer@example.test' } },
    { id: 2, state: 'running', labels: { name: 'Tile', owner: 'other@example.test' } },
  ] }; } }
  const job = createBillingSnapshotJob({ readState: () => ({ config: { profiles: { prod: { payment_required: true } } } }), parseProfiles: x => x, selectedProfileConfig: () => ({ netbox: 'http://paashup', token: 'token' }), PaaShupClient: Client, hostMatchesTag: () => true, labelMapFromContainer: c => c.labels, templateLabelValue: (l, k) => l[k], containerEnvValue: () => '', ownerEnvVarName: () => 'OWNER', templateEntriesFromConfigContext: () => [{ name: 'Tile', template: { config_profile: 'prod', monthly_price_cents: 1000 } }], templateCatalogScope: () => ({}), store: { saveEvent: saved }, now: () => new Date('2026-12-11T12:00:00Z') });
  await job.recordCreation('buyer@example.test', 1, { netbox: 'http://paashup' });
  expect(saved).toHaveBeenCalledOnce();
  expect(saved.mock.calls[0][0].records).toMatchObject([{ owner: 'buyer@example.test' }]);
});

test('creation retries missing inventory and fails closed without saving an event', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    await expect(f.job.recordCreation('', 1, { netbox: 'http://paashup' })).rejects.toThrow('identity is missing');
    const attempt = f.job.recordCreation('buyer@example.test', 99, { netbox: 'http://paashup' });
    const result = expect(attempt).rejects.toThrow('not visible in billing inventory');
    await vi.advanceTimersByTimeAsync(5000);
    await result;
    expect(f.saveEvent).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

test('does not save a snapshot if paid profiles disappear while the scan starts', async () => {
  let reads = 0;
  const store = { read: vi.fn().mockResolvedValue({}), save: vi.fn() };
  const job = createBillingSnapshotJob({
    readState: () => ({ config: { profiles: reads++ === 0 ? { prod: { payment_required: true } } : {} } }),
    parseProfiles: value => value || {}, store, now: () => new Date('2026-12-11T00:01:00Z'),
  });
  expect(await job.run()).toBe(false);
  expect(store.read).toHaveBeenCalledOnce();
  expect(store.save).not.toHaveBeenCalled();
  expect(await job.collect()).toBeNull();
});
