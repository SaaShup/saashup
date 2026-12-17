const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { parseEnv } = require('node:util');

const images = [
  { variable: 'INTEGRATION_AGENT_IMAGE_TAG', registry: 'ghcr.io', repository: 'saashup/agent' },
  { variable: 'INTEGRATION_PAASHUP_IMAGE_TAG', registry: 'ghcr.io', repository: 'saashup/paashup' },
  { variable: 'INTEGRATION_TRAEFIK_IMAGE_TAG', registry: 'registry-1.docker.io', repository: 'saashup/traefik' },
  { variable: 'INTEGRATION_KEYCLOAK_IMAGE_TAG', registry: 'ghcr.io', repository: 'saashup/keycloak' },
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

function assistantEnvironment(environment = process.env, fileValues = {}) {
  const pick = (...names) => names.map(name => environment[name] ?? fileValues[name]).find(value => value !== undefined);
  // The integration file is the source of truth for test credentials, even
  // when the shell contains a stale key under one of the supported aliases.
  const key = (...names) => [...names.map(name => fileValues[name]), ...names.map(name => environment[name])].find(value => value !== undefined);
  return {
    INTEGRATION_ASSISTANT_AI_PROVIDER: pick('INTEGRATION_ASSISTANT_AI_PROVIDER', 'ASSISTANT_AI_PROVIDER') || 'openai',
    INTEGRATION_ASSISTANT_AI_MODEL: pick('INTEGRATION_ASSISTANT_AI_MODEL', 'ASSISTANT_AI_MODEL') || 'gpt-4.1-mini',
    INTEGRATION_OPENAI_API_KEY: key('INTEGRATION_OPENAI_API_KEY', 'OPENAI_API_KEY') || '',
    INTEGRATION_ANTHROPIC_API_KEY: key('INTEGRATION_ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY', 'ANTROPIC_API_KEY') || '',
    INTEGRATION_OPENAI_BASE_URL: pick('INTEGRATION_OPENAI_BASE_URL', 'ASSISTANT_OPENAI_BASE_URL') || '',
  };
}
async function main() {
  const localEnvFile = path.join(__dirname, '.env.integration');
  const localValues = fs.existsSync(localEnvFile) ? parseEnv(fs.readFileSync(localEnvFile, 'utf8')) : {};
  const assistantEnv = assistantEnvironment(process.env, localValues);
  const version = require('../../package.json').version;
  const publisherBuild = spawnSync('sudo', ['docker', 'build', '-f', 'scripts/integration-publisher.Dockerfile', '-t', `ghcr.io/saashup/publisher:v${version}`, '.'], { stdio: 'inherit' });
  if (publisherBuild.error) throw publisherBuild.error;
  if (publisherBuild.status !== 0) throw new Error('Cannot build the integration publisher image.');
  const selected = {};
  for (const image of images) {
    selected[image.variable] = process.env[image.variable] || latestStable(await registryTags(image));
    console.log(`${image.repository}: ${selected[image.variable]}`);
  }
  const preserve = ['DOCKER_SOCK_GID', 'INTEGRATION_ASSISTANT_AI_PROVIDER', 'INTEGRATION_ASSISTANT_AI_MODEL', 'INTEGRATION_OPENAI_API_KEY', 'INTEGRATION_ANTHROPIC_API_KEY', 'INTEGRATION_OPENAI_BASE_URL', 'INTEGRATION_ASSISTANT_DAILY_REQUEST_LIMIT', ...images.map(image => image.variable)].join(',');
  const result = spawnSync('sudo', [`--preserve-env=${preserve}`, 'docker', 'compose', '-f', 'tests/integration/docker-compose.yml', 'up', '-d', '--build', '--remove-orphans'], {
    env: { ...process.env, ...assistantEnv, ...selected }, stdio: 'inherit',
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

if (require.main === module) main().catch(error => { console.error(`Cannot start integration stack: ${error.message}`); process.exitCode = 1; });
module.exports = { images, latestStable, registryTags, assistantEnvironment };
