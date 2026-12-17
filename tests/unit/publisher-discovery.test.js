const { discoverPublisher, discoverPublisherFromPaaShup } = require('../../lib/publisher-discovery');

const inventory = () => ({ hosts: [{ id: 1 }], containers: [{ name: 'saashup', host: { id: 1 }, ContainerID: 'abcdef1234567890' }], registries: [{ name: 'forge', host: { id: 1 }, serveraddress: 'https://forge.example', username: 'builder', password: 'token' }], hostname: 'abcdef123456' });

test('discovers the SaaShup host and its Forgejo credentials', () => {
  expect(discoverPublisher(inventory())).toMatchObject({ status: 'ready', host: { id: 1 }, registry: 'forge.example', forgeUrl: 'https://forge.example', username: 'builder', token: 'token' });
});

test('discovers a Forgejo API under /forge while keeping the registry at the domain root', () => {
  const input = inventory();
  input.containers.push({ host: { id: 1 }, labels: [
    { key: 'traefik.http.routers.forge-registry.rule', value: 'Host(`forge.example`) && PathPrefix(`/v2/`)' },
    { key: 'traefik.http.routers.forge.rule', value: 'Host(`forge.example`) && PathPrefix(`/forge/`)' },
  ] });
  expect(discoverPublisher(input)).toMatchObject({ status: 'ready', forgeUrl: 'https://forge.example/forge', registry: 'forge.example' });
});

test('discovers again when PaaShup is configured after startup', async () => {
  const input = inventory();
  const list = vi.fn(async path => path.includes('/hosts/') ? input.hosts : path.includes('/containers/') ? input.containers : input.registries);
  const PaaShupClient = vi.fn(function () { this.list = list; });
  await expect(discoverPublisherFromPaaShup({ config: {}, PaaShupClient })).resolves.toMatchObject({ status: 'waiting' });
  expect(PaaShupClient).not.toHaveBeenCalled();
  await expect(discoverPublisherFromPaaShup({ config: { netbox: 'http://paashup', token: 'secret' }, PaaShupClient, hostname: input.hostname })).resolves.toMatchObject({ status: 'ready', registry: 'forge.example' });
  expect(list).toHaveBeenCalledTimes(3);
});

test('waits instead of guessing when host or registry discovery is ambiguous', () => {
  const input = inventory();
  input.hostname = '';
  input.containers.push({ name: 'saashup', host: { id: 2 } });
  expect(discoverPublisher(input)).toMatchObject({ status: 'waiting', reason: expect.stringMatching(/multiple hosts/) });
  input.containers.pop();
  input.registries.push({ ...input.registries[0] });
  expect(discoverPublisher(input)).toMatchObject({ status: 'waiting', reason: expect.stringMatching(/Multiple/) });
});

test('waits for missing or invalid Forgejo credentials without exposing secrets', () => {
  const input = inventory();
  input.registries[0].serveraddress = 'https://user:token@forge.example';
  expect(discoverPublisher(input)).toEqual({ status: 'waiting', reason: 'The Forgejo registry address is invalid.' });
  input.registries = [];
  expect(discoverPublisher(input)).toMatchObject({ status: 'waiting', reason: expect.stringMatching(/credentials/) });
});
