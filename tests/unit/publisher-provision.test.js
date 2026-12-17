const { createPublisherProvisioner } = require('../../lib/publisher-provision');

function fixture() {
  const found = { status: 'ready', host: { id: 1 }, saashupContainer: { network_settings: [{ network: { name: 'internal' } }] }, registry: 'forge.example', forgeUrl: 'https://forge.example', username: 'builder', token: 'forge-token' };
  const client = { list: vi.fn(async path => path.includes('/volumes/') ? [] : []), request: vi.fn(async () => ({ payload: { id: 4 } })) };
  const options = { selectedProfileConfig: () => ({ netbox: 'http://paashup', token: 'paashup-token' }), PaaShupClient: vi.fn(function () { return client; }), ensureImageOnHost: vi.fn(async () => ({ id: 2 })), requestContainerOperation: vi.fn(async () => true), imageVersion: '5.2.0', secret: 'private-secret', hostname: 'hostname', fetchImpl: vi.fn(async () => ({ ok: true, json: async () => ({ status: 'ready', version: '5.2.0' }) })), discover: vi.fn(async () => found) };
  return { found, client, options };
}

test('creates a publisher on the SaaShup host with a private network and Docker access', async () => {
  const { client, options } = fixture();
  const provisioner = createPublisherProvisioner(options);
  expect(await provisioner.run()).toMatchObject({ status: 'waiting' });
  const body = client.request.mock.calls.find(([method, path]) => method === 'POST' && path.includes('/containers/'))[2].body;
  expect(body).toMatchObject({ host: 1, name: 'saashup-publisher', image: 2, network_settings: [{ network: { host: 1, name: 'internal' } }], binds: [{ host_path: '/var/run/docker.sock', container_path: '/var/run/docker.sock', read_only: false }] });
  expect(body.env).toContainEqual({ var_name: 'FORGEJO_API_TOKEN', value: 'forge-token' });
  expect(body.env).toContainEqual({ var_name: 'FORGEJO_URL', value: 'https://forge.example' });
  expect(body.env).toContainEqual({ var_name: 'FORGEJO_REGISTRY', value: 'forge.example' });
  expect(body.env).toContainEqual({ var_name: 'FORGEJO_PUBLISHER_USERNAME', value: 'builder' });
  expect(body.env).toContainEqual({ var_name: 'PUBLISHER_SHARED_SECRET', value: 'private-secret' });
});

test('never takes over an unrelated container and reuses a managed one', async () => {
  const { client, options } = fixture();
  client.list.mockImplementation(async path => path.includes('/containers/') ? [{ id: 4, name: 'saashup-publisher', state: 'running' }] : []);
  const provisioner = createPublisherProvisioner(options);
  expect(await provisioner.run()).toMatchObject({ status: 'waiting', reason: expect.stringMatching(/already in use/) });
  expect(client.request).not.toHaveBeenCalled();
  client.list.mockImplementation(async path => path.includes('/containers/') ? [{ id: 4, name: 'saashup-publisher', state: 'running', labels: [{ key: 'saashup.managed-publisher', value: 'true' }, { key: 'saashup.publisher-version', value: '5.2.0' }] }] : []);
  expect(await provisioner.run()).toEqual({ status: 'ready', url: 'http://saashup-publisher:18888', imagePrefix: 'forge.example/builder' });
});

test('retries discovery after a temporary failure and starts an existing stopped publisher', async () => {
  const { client, options } = fixture();
  options.discover.mockRejectedValueOnce(new Error('offline'));
  client.list.mockImplementation(async path => path.includes('/containers/') ? [{ id: 4, name: 'saashup-publisher', state: 'exited', labels: [{ key: 'saashup.managed-publisher', value: 'true' }, { key: 'saashup.publisher-version', value: '5.2.0' }] }] : []);
  const provisioner = createPublisherProvisioner(options);
  expect(await provisioner.run()).toMatchObject({ status: 'waiting' });
  expect(await provisioner.run()).toMatchObject({ status: 'waiting', reason: 'Publisher container starting.' });
  expect(options.requestContainerOperation).toHaveBeenCalledWith(client, expect.objectContaining({ id: 4 }), 'start', 'PUBLISHER');
});

test('waits for a build before draining and updating the publisher', async () => {
  const { client, options } = fixture();
  client.list.mockImplementation(async path => path.includes('/containers/') ? [{ id: 4, name: 'saashup-publisher', state: 'running', labels: [{ key: 'saashup.managed-publisher', value: 'true' }, { key: 'saashup.publisher-version', value: '5.1.0' }] }] : []);
  options.fetchImpl.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'ready', version: '5.1.0', busy: true }) });
  const provisioner = createPublisherProvisioner(options);
  expect(await provisioner.run()).toMatchObject({ status: 'waiting', reason: expect.stringMatching(/active build/) });
  expect(options.ensureImageOnHost).not.toHaveBeenCalled();
  options.fetchImpl.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'ready', version: '5.1.0', busy: false }) }).mockResolvedValueOnce({ ok: true });
  expect(await provisioner.run()).toMatchObject({ status: 'waiting', reason: 'Publisher update requested.' });
  expect(options.fetchImpl.mock.calls.at(-1)[0]).toBe('http://saashup-publisher:18888/drain');
  expect(options.requestContainerOperation).toHaveBeenCalledWith(client, expect.objectContaining({ id: 4 }), 'recreate', 'PUBLISHER');
});
