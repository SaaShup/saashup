const { spawnSync } = require('node:child_process');

const images = [
  { variable: 'INTEGRATION_AGENT_IMAGE_TAG', registry: 'ghcr.io', repository: 'saashup/agent' },
  { variable: 'INTEGRATION_PAASHUP_IMAGE_TAG', registry: 'ghcr.io', repository: 'saashup/paashup' },
  { variable: 'INTEGRATION_TRAEFIK_IMAGE_TAG', registry: 'registry-1.docker.io', repository: 'saashup/traefik' },
  { variable: 'INTEGRATION_KEYCLOAK_IMAGE_TAG', registry: 'ghcr.io', repository: 'saashup/keycloak' },
  { variable: 'INTEGRATION_CADVISOR_IMAGE_TAG', registry: 'ghcr.io', repository: 'saashup/cadvisor' },
  { variable: 'INTEGRATION_PROMETHEUS_IMAGE_TAG', registry: 'ghcr.io', repository: 'saashup/prometheus' },
  { variable: 'INTEGRATION_GRAFANA_IMAGE_TAG', registry: 'ghcr.io', repository: 'saashup/grafana' },
  { variable: 'INTEGRATION_FORGE_IMAGE_TAG', registry: 'ghcr.io', repository: 'saashup/forge' },
];

function latestStable(tags) {
  const parsed = tags.map(tag => {
    const match = /^(v?)(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(tag);
    return match && { tag, version: match.slice(2).map(BigInt), prefixed: !!match[1] };
  }).filter(Boolean);
  parsed.sort((a, b) => {
    for (let i = 0; i < 3; i++) {
      if (a.version[i] !== b.version[i]) return a.version[i] > b.version[i] ? -1 : 1;
    }
    return Number(b.prefixed) - Number(a.prefixed);
  });
  if (!parsed.length) throw new Error('No stable semantic-version image tags were found.');
  return parsed[0].tag;
}

async function registryTags(image, fetchImpl = fetch) {
  const tokenUrl = image.registry === 'ghcr.io'
    ? `https://ghcr.io/token?scope=repository:${image.repository}:pull`
    : `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${image.repository}:pull`;
  async function get(url, options) {
    const response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`Registry request failed (${response.status}) for ${image.repository}.`);
    return response;
  }
  const auth = await (await get(tokenUrl)).json();
  if (!auth.token && !auth.access_token) throw new Error(`Registry authentication failed for ${image.repository}.`);
  const token = auth.token || auth.access_token;
  let url = `https://${image.registry}/v2/${image.repository}/tags/list?n=100`;
  const tags = [];
  const visited = new Set();
  while (url) {
    if (visited.has(url)) throw new Error(`Registry pagination loop for ${image.repository}.`);
    visited.add(url);
    const response = await get(url, { headers: { Authorization: `Bearer ${token}` } });
    const body = await response.json();
    if (!Array.isArray(body.tags)) throw new Error(`Invalid tag listing for ${image.repository}.`);
    tags.push(...body.tags);
    const next = response.headers.get('link')?.match(/<([^>]+)>\s*;\s*rel="?next"?/i)?.[1];
    if (!next) break;
    const parsed = new URL(next, url);
    if (parsed.origin !== `https://${image.registry}` || parsed.pathname !== `/v2/${image.repository}/tags/list`) throw new Error('Invalid registry pagination URL.');
    url = parsed.href;
  }
  return tags;
}

async function main() {
  const selected = {};
  for (const image of images) {
    selected[image.variable] = process.env[image.variable] || latestStable(await registryTags(image));
    console.log(`${image.repository}: ${selected[image.variable]}`);
  }
  const preserve = ['DOCKER_SOCK_GID', ...images.map(image => image.variable)].join(',');
  const result = spawnSync('sudo', [`--preserve-env=${preserve}`, 'docker', 'compose', '-f', 'tests/integration/docker-compose.yml', 'up', '-d', '--build'], {
    env: { ...process.env, ...selected }, stdio: 'inherit',
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

if (require.main === module) main().catch(error => { console.error(`Cannot start integration stack: ${error.message}`); process.exitCode = 1; });
module.exports = { images, latestStable, registryTags };
