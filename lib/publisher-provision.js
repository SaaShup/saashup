const { discoverPublisherFromPaaShup } = require('./publisher-discovery');
const { isContainerRunning } = require('./docker');

const DEFAULT_NAME = 'saashup-publisher';
const MARKER = 'saashup.managed-publisher';
function marked(container) {
  return Array.isArray(container.labels) && container.labels.some(label => label.key === MARKER && label.value === 'true');
}

// Every operation is repeated safely after a temporary PaaShup failure. Never
// take over another container merely because it has the desired name.
function createPublisherProvisioner({ selectedProfileConfig, PaaShupClient, ensureImageOnHost, requestContainerOperation, waitForContainerConfigured = async () => {}, delay = async () => {}, configureDelayMs = 0, recreateDelayMs = 0, imageVersion, secret, hostname, containerName = DEFAULT_NAME, networkName = '', forgeUrl = '', fetchImpl = fetch, discover = discoverPublisherFromPaaShup }) {
  if (!/^[a-z0-9][a-z0-9_.-]*$/.test(containerName)) throw new Error('Invalid publisher container name.');
  const NAME = containerName;
  let running;
  let status = { status: 'waiting', reason: 'Publisher setup has not started.' };
  async function reconcile() {
    const config = selectedProfileConfig({});
    const found = await discover({ config, PaaShupClient, hostname });
    if (found.status !== 'ready') return found;
    const client = new PaaShupClient(config);
    const host = found.host.id;
    const existing = (await client.list('/api/plugins/docker/containers/', { host_id: host, name: NAME, limit: 1000 }))
      .filter(container => String(container.name || '') === NAME);
    if (existing.length > 1 || (existing.length && !marked(existing[0]))) return { status: 'waiting', reason: 'The publisher container name is already in use.' };
    if (existing.length) {
      const versionLabel = existing[0].labels.find(label => label.key === 'saashup.publisher-version');
      if (!isContainerRunning(existing[0])) {
        const started = await requestContainerOperation(client, existing[0], 'start', 'PUBLISHER');
        if (!started) return { status: 'waiting', reason: 'The publisher container could not be started.' };
        return { status: 'waiting', reason: 'Publisher container starting.' };
      }
      const response = await fetchImpl(`http://${NAME}:18888/health`, { headers: { authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(5000) });
      if (!response.ok) return { status: 'waiting', reason: 'Waiting for the publisher to become ready.' };
      const health = await response.json();
      if (health.status !== 'ready') return { status: 'waiting', reason: 'Waiting for the publisher to become ready.' };
      if (versionLabel?.value !== imageVersion || health.version !== imageVersion) {
        if (health.busy) return { status: 'waiting', reason: 'Waiting for the active build to finish before updating the publisher.' };
        const headers = { authorization: `Bearer ${secret}` };
        const drained = await fetchImpl(`http://${NAME}:18888/drain`, { method: 'POST', headers, signal: AbortSignal.timeout(5000) });
        if (!drained.ok) return { status: 'waiting', reason: 'Waiting for the active build to finish before updating the publisher.' };
        try {
          const image = await ensureImageOnHost(client, found.host, 'ghcr.io/saashup/publisher', `v${imageVersion}`, 'PUBLISHER');
          if (!image?.id) throw new Error('Publisher image unavailable.');
          const labels = existing[0].labels.filter(label => label.key !== 'saashup.publisher-version').concat({ key: 'saashup.publisher-version', value: imageVersion });
          await client.request('PATCH', '/api/plugins/docker/containers/', { body: [{ id: existing[0].id, image: image.id, labels }] });
          if (!await requestContainerOperation(client, existing[0], 'recreate', 'PUBLISHER')) throw new Error('Publisher update failed.');
        } catch (error) {
          await fetchImpl(`http://${NAME}:18888/resume`, { method: 'POST', headers, signal: AbortSignal.timeout(5000) }).catch(() => {});
          throw error;
        }
        return { status: 'waiting', reason: 'Publisher update requested.' };
      }
      if (health.draining) return { status: 'waiting', reason: 'Publisher is updating.' };
      return { status: 'ready', url: `http://${NAME}:18888`, imagePrefix: `${found.registry}/${found.username}` };
    }
    const networks = found.saashupContainer?.network_settings || [];
    const network = networkName ? { name: networkName } : networks.map(item => item.network).find(item => item?.name && !['bridge', 'host', 'none'].includes(item.name));
    if (!network) return { status: 'waiting', reason: 'Waiting for a private network shared with SaaShup.' };
    const image = await ensureImageOnHost(client, found.host, 'ghcr.io/saashup/publisher', `v${imageVersion}`, 'PUBLISHER');
    if (!image?.id) return { status: 'waiting', reason: 'The publisher image is not available.' };
    const volumes = await client.list('/api/plugins/docker/volumes/', { host_id: host, name: `${NAME}-data`, limit: 1000 });
    if (!volumes.some(volume => volume.name === `${NAME}-data`)) await client.request('POST', '/api/plugins/docker/volumes/', { body: { host, name: `${NAME}-data` }, expected: [200, 201, 202] });
    const body = {
      host, name: NAME, image: image.id, restart_policy: 'unless-stopped',
      network_settings: [{ network: { host, name: network.name } }],
      labels: [{ key: MARKER, value: 'true' }, { key: 'saashup.publisher-version', value: imageVersion }],
      env: [
        { var_name: 'PUBLISHER_SHARED_SECRET', value: secret },
        { var_name: 'PUBLISHER_BIND_ADDRESS', value: '0.0.0.0' },
        { var_name: 'FORGEJO_URL', value: forgeUrl || found.forgeUrl },
        { var_name: 'FORGEJO_REGISTRY', value: found.registry },
        { var_name: 'FORGEJO_PUBLISHER_USERNAME', value: found.username },
        { var_name: 'FORGEJO_API_TOKEN', value: found.token },
      ],
      binds: [{ host_path: '/var/run/docker.sock', container_path: '/var/run/docker.sock', read_only: false }],
      mounts: [{ source: '/publisher-data', volume: { host, name: `${NAME}-data` }, read_only: false }],
    };
    const response = await client.request('POST', '/api/plugins/docker/containers/', { body, expected: [200, 201, 202] });
    const container = Array.isArray(response.payload) ? response.payload[0] : response.payload;
    if (!container?.id) return { status: 'waiting', reason: 'PaaShup did not return the publisher container.' };
    if (configureDelayMs) await delay(configureDelayMs);
    await waitForContainerConfigured(client, container.id, NAME);
    await client.request('PATCH', '/api/plugins/docker/containers/', { body: [{ ...body, id: container.id }] });
    if (recreateDelayMs) await delay(recreateDelayMs);
    if (!await requestContainerOperation(client, container, 'recreate', 'PUBLISHER')) return { status: 'waiting', reason: 'Publisher container could not be started.' };
    return { status: 'waiting', reason: 'Publisher container creation requested.' };
  }
  function run() {
    if (!running) running = reconcile().catch(error => ({ status: 'waiting', reason: Number.isInteger(error?.statusCode) ? `PaaShup request failed (HTTP ${error.statusCode}).` : 'Waiting for PaaShup or Forgejo.' })).then(result => (status = result)).finally(() => { running = undefined; });
    return running;
  }
  return { run, status: () => ({ ...status }) };
}

module.exports = { createPublisherProvisioner };
