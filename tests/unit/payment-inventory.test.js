const { createPaymentInventory } = require('../../lib/payment-inventory');
function setup(pages, profiles = { prod: {} }, config = { netbox: 'http://paashup.test', token: 'token' }, envValue = () => '', readState = () => ({ config: { profiles } })) {
  let requests = 0;
  const inventory = createPaymentInventory({
    readState, parseProfiles: (value) => value || {},
    selectedProfileConfig: () => config,
    PaaShupClient: class { async request() { const page = pages[requests++]; if (page instanceof Error) throw page; return { payload: page }; } },
    labelMapFromContainer: (item) => item.labels || {}, templateLabelValue: (labels, key) => labels[key] || '',
    containerEnvValue: envValue, ownerEnvVarName: () => 'OWNER', isContainerStopped: (item) => item.status === 'stopped',
  });
  return inventory;
}
test('payment inventory checks ownership across paginated profiles', async () => {
  const inv = setup([{ results: [{ status: 'stopped', labels: { owner: 'other@example.test' } }], next: '/page2' }, { results: [{ status: 'running', labels: { owner: 'other@example.test' } }], next: null }, [{ status: 'stopped', labels: { owner: 'BUYER@example.test' } }]], { first: {}, second: {} });
  expect(await inv.hasInstances(['buyer@example.test'])).toBe(true);
});
test('payment inventory fails closed for missing owners, invalid responses and unavailable services', async () => {
  expect(await setup([[{ status: 'running' }]]).hasInstances(['buyer@example.test'])).toBe(true);
  await expect(setup([{}]).hasInstances(['buyer@example.test'])).rejects.toThrow('complete instance inventory');
  await expect(setup([new Error('offline')]).hasInstances(['buyer@example.test'])).rejects.toThrow('offline');
  await expect(setup([]).hasInstances([])).rejects.toThrow('ownership');
});

test('creation observation requires the matching owner and instance', async () => {
  const item = { status: 'running', name: 'my-app', labels: { owner: 'buyer@example.test' } };
  expect(await setup([[item]]).hasObservedInstance(['buyer@example.test'], 'my-app.example.test')).toBe(true);
  expect(await setup([[item]]).hasObservedInstance(['buyer@example.test'], 'other')).toBe(false);
  expect(await setup([[item]]).hasObservedInstance(['other@example.test'], 'my-app')).toBe(false);
});

test('creation observation checks the container name even when its DNS name differs', async () => {
  const instance = { status: 'running', name: 'container', display: 'website.example.test', labels: { dns_name: 'website.example.test', owner: 'buyer@example.test' } };
  expect(await setup([[instance]]).hasObservedInstance(['buyer@example.test'], 'container')).toBe(true);
  expect(await setup([[instance]]).hasObservedInstance(['buyer@example.test'], 'website.example.test')).toBe(true);
  expect(await setup([[instance]]).hasObservedInstance(['other@example.test'], 'container')).toBe(false);
  expect(await setup([[instance]]).hasObservedInstance(['buyer@example.test'], 'another-container')).toBe(false);
});

test('a transitional instance is treated as active even if a stale field says stopped', async () => {
  expect(await setup([[{ state: 'starting', status: 'stopped', labels: { owner: 'buyer@example.test' } }]]).hasInstances(['buyer@example.test'])).toBe(true);
});

test('inventory rejects unavailable profiles and pagination loops', async () => {
  await expect(setup([], { prod: {} }, {}).hasInstances(['buyer@example.test'])).rejects.toThrow('every profile');
  await expect(setup([{ results: [], next: '/loop' }, { results: [], next: '/loop' }]).hasInstances(['buyer@example.test'])).rejects.toThrow('complete instance inventory');
  expect(await setup([]).hasObservedInstance(['buyer@example.test'], '')).toBe(false);
});

test('observed instance matches recorded DNS names and historical owner emails', async () => {
  const instance = { status: { value: 'running' }, labels: { creator: 'old@example.test', dns_name: 'My-App.example.test' } };
  expect(await setup([[instance]]).hasObservedInstance(['new@example.test', 'OLD@example.test'], 'my-app')).toBe(true);
  expect(await setup([[{ state: 'exited', status: 'stopped', labels: { owner: 'old@example.test' } }]]).hasInstances(['old@example.test'])).toBe(true);
});

test('instance inventory handles supported status, owner and display representations', async () => {
  for (const [state, status] of [['', 'dead'], ['stopped', ''], ['dead', 'dead'], ['exited', 'exited']]) {
    expect(await setup([[{ state, status, labels: { creator: 'buyer@example.test' } }]]).hasInstances(['buyer@example.test'])).toBe(true);
  }
  const instance = { state: { value: 'running' }, display: { name: 'service.example.test' }, labels: { creator: 'buyer@example.test' } };
  expect(await setup([[instance]]).hasObservedInstance(['buyer@example.test'], 'service')).toBe(true);
  expect(await setup([[{ state: 'running', display: { display: 'service.example.test' }, labels: { owner: 'buyer@example.test' } }]]).hasObservedInstance(['buyer@example.test'], 'service')).toBe(true);
  expect(await setup([[{ state: 'running', labels: { owner: 'other@example.test' } }]]).hasInstances(['buyer@example.test'])).toBe(false);
});

test('unknown ownership blocks card removal but cannot confirm a newly created instance', async () => {
  const instance = { state: 'running', name: 'my-app.example.test' };
  expect(await setup([[instance]]).hasInstances(['buyer@example.test'])).toBe(true);
  expect(await setup([[instance]]).hasObservedInstance(['buyer@example.test'], 'my-app')).toBe(false);
});

test('payment inventory ignores SaaShup namespace infrastructure but not other images', async () => {
  for (const image of ['saashup/agent:latest', 'ghcr.io/saashup/paashup:2.9', { name: 'saashup/traefik', display: 'saashup/traefik:latest' }]) {
    expect(await setup([[{ state: 'running', image }]]).hasInstances(['buyer@example.test'])).toBe(false);
  }
  for (const image of ['nginx:1.27', 'quay.io/keycloak/keycloak', 'not-saashup/agent']) {
    expect(await setup([[{ state: 'running', image }]]).hasInstances(['buyer@example.test'])).toBe(true);
  }
  expect(await setup([[{ state: 'running', name: 'app', image: 'saashup/app', labels: { owner: 'buyer@example.test' } }]]).hasObservedInstance(['buyer@example.test'], 'app')).toBe(true);
});

test('a later inventory page can prevent removal even when earlier pages are clear', async () => {
  const pages = [
    { results: [{ state: 'running', labels: { owner: 'other@example.test' } }], next: '/page2' },
    { results: [{ state: 'running', labels: { owner: 'buyer@example.test' } }], next: null },
  ];
  expect(await setup(pages).hasInstances(['buyer@example.test'])).toBe(true);
});

test('inventory resolves an instance owner from its configured environment variable', async () => {
  const instance = { state: 'running', name: 'my-app', labels: { owner_env_var: 'CUSTOM_OWNER' }, env: { CUSTOM_OWNER: 'Buyer@Example.test' } };
  const env = (item, key) => item.env[key] || '';
  const config = { netbox: 'http://paashup.test', token: 'token' };
  expect(await setup([[instance]], { prod: {} }, config, env).hasInstances(['buyer@example.test'])).toBe(true);
  expect(await setup([[instance]], { prod: {} }, config, env).hasObservedInstance(['other@example.test'], 'my-app')).toBe(false);
  expect(await setup([[instance]], { prod: {} }, config, env).hasObservedInstance(['buyer@example.test'], 'my-app')).toBe(true);
});

test('inventory rejects empty or absent buyer identities without querying PaaShup', async () => {
  for (const identities of [undefined, [null, '', '  ']]) {
    await expect(setup([]).hasInstances(identities)).rejects.toThrow('ownership');
  }
});

test('creation observation ignores unnamed instances and empty display objects', async () => {
  const instance = { state: 'running', display: {}, labels: { owner: 'buyer@example.test' } };
  expect(await setup([[instance]]).hasObservedInstance(['buyer@example.test'], 'app.example.test')).toBe(false);
});

test('creation observation cannot confirm an owned instance with no usable name', async () => {
  const instance = { state: 'running', labels: { owner: 'buyer@example.test' } };
  expect(await setup([[instance]]).hasObservedInstance(['buyer@example.test'], 'app')).toBe(false);
});

test('creation observation ignores stopped instances but accepts transitional ones', async () => {
  for (const [state, status] of [['', 'dead'], ['stopped', ''], ['dead', 'dead'], ['exited', 'exited']]) {
    const item = { state, status, name: 'my-app', labels: { owner: 'buyer@example.test' } };
    expect(await setup([[item]]).hasObservedInstance(['buyer@example.test'], 'my-app')).toBe(false);
  }
  for (const [state, status] of [['starting', 'stopped'], ['stopped', 'running']]) {
    const item = { state, status, name: 'my-app', labels: { owner: 'buyer@example.test' } };
    expect(await setup([[item]]).hasObservedInstance(['buyer@example.test'], 'my-app')).toBe(true);
  }
});

test('empty configuration has no profiles to scan', async () => {
  expect(await setup([], {}, undefined, undefined, () => ({})).hasInstances(['buyer@example.test'])).toBe(false);
});
