// Resolve the publisher's host and Forgejo registry without guessing when
// several servers or credentials could match.
function hostId(value) {
  return String(value && typeof value === 'object' ? value.id ?? '' : value ?? '');
}

function discoverPublisher({ hosts = [], containers = [], registries = [], hostname = '' }) {
  const id = String(hostname || '').trim().toLowerCase();
  const self = containers.filter(container => {
    const containerId = String(container.ContainerID || '').toLowerCase();
    return id.length >= 12 && containerId.startsWith(id);
  });
  let candidates = self;
  if (!candidates.length) candidates = containers.filter(container => ['saashup', 'integration-saashup'].includes(String(container.name || '').toLowerCase()));
  const hostIds = [...new Set(candidates.map(container => hostId(container.host)).filter(Boolean))];
  if (hostIds.length !== 1) return { status: 'waiting', reason: hostIds.length ? 'SaaShup is present on multiple hosts.' : 'Waiting for PaaShup to discover the SaaShup container.' };
  const host = hosts.find(item => hostId(item.id) === hostIds[0]);
  if (!host) return { status: 'waiting', reason: 'Waiting for the SaaShup host in PaaShup.' };
  const matching = registries.filter(item => hostId(item.host) === hostIds[0] && /forge/i.test(String(item.name || '')) && item.serveraddress && item.username && item.password);
  if (matching.length !== 1) return { status: 'waiting', reason: matching.length ? 'Multiple Forgejo registry credentials are configured on the SaaShup host.' : 'Waiting for Forgejo registry credentials on the SaaShup host.' };
  const server = String(matching[0].serveraddress).trim();
  let url;
  try { url = new URL(/^[a-z]+:\/\//i.test(server) ? server : `https://${server}`); }
  catch { return { status: 'waiting', reason: 'The Forgejo registry address is invalid.' }; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return { status: 'waiting', reason: 'The Forgejo registry address is invalid.' };
  const account = String(matching[0].username).trim();
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(account)) return { status: 'waiting', reason: 'The Forgejo registry account is invalid.' };
  const forgePaths = containers.filter(item => hostId(item.host) === hostIds[0]).flatMap(item => {
    const labels = Array.isArray(item.labels) ? item.labels : [];
    const registryRule = labels.find(label => label.key === 'traefik.http.routers.forge-registry.rule')?.value || '';
    const forgeRule = labels.find(label => label.key === 'traefik.http.routers.forge.rule')?.value || '';
    if (!registryRule.includes(`Host(\`${url.hostname}\`)`) || !forgeRule.includes(`Host(\`${url.hostname}\`)`)) return [];
    const path = forgeRule.match(/PathPrefix\(`(\/[a-zA-Z0-9._/-]+)`\)/)?.[1];
    return path && !path.includes('..') ? [path.replace(/\/+$/, '')] : [];
  });
  const uniquePaths = [...new Set(forgePaths)];
  if (uniquePaths.length > 1) return { status: 'waiting', reason: 'Multiple Forgejo API paths are configured on the SaaShup host.' };
  return { status: 'ready', host, saashupContainer: candidates.find(item => hostId(item.host) === hostIds[0]), registry: url.host, forgeUrl: url.origin + (uniquePaths[0] || ''), username: account, token: String(matching[0].password) };
}

async function discoverPublisherFromPaaShup({ config, PaaShupClient, hostname }) {
  if (!config?.netbox || !config?.token) return { status: 'waiting', reason: 'Waiting for the PaaShup connection.' };
  const client = new PaaShupClient(config);
  const [hosts, containers, registries] = await Promise.all([
    client.list('/api/plugins/docker/hosts/', { limit: 1000 }),
    client.list('/api/plugins/docker/containers/', { limit: 1000 }),
    client.list('/api/plugins/docker/registries/', { limit: 1000 }),
  ]);
  return discoverPublisher({ hosts, containers, registries, hostname });
}

module.exports = { discoverPublisher, discoverPublisherFromPaaShup };
