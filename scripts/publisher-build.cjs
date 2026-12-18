const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { nextVersion } = require('./publisher-version.cjs');
const repoName = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
function execute(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const { input, ...spawnOptions } = options;
    const child = spawn(command, args, { ...spawnOptions, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', overflow = false;
    child.stdout.on('data', chunk => { output += chunk; if (output.length > 200000) { overflow = true; output = output.slice(-200000); } });
    child.stderr.resume();
    child.on('error', reject);
    child.on('close', code => code === 0 && !(overflow && command === 'git' && args[0] === 'ls-remote') ? resolve(output.trim()) : reject(new Error(`${command === 'docker' && args[0] === 'build' ? 'Image build' : command === 'docker' && args[0] === 'push' ? 'Image push' : command === 'docker' && args[0] === 'login' ? 'Registry authentication' : 'Repository access'} failed.`)));
    child.stdin.on('error', () => {});
    child.stdin.end(input || '');
  });
}
function imageSettings(output) {
  let config;
  try { config = JSON.parse(output); } catch { throw new Error('Could not inspect the built image.'); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Could not inspect the built image.');
  const exposed = Object.keys(config.ExposedPorts || {});
  const ports = exposed.filter(value => /^\d+\/tcp$/.test(value)).map(value => Number(value.split('/')[0]));
  if (exposed.length > 32 || ports.some(port => port < 1 || port > 65535)) throw new Error('The image declares unsupported ports.');
  const volumes = Object.keys(config.Volumes || {});
  if (volumes.length > 20 || volumes.some(value => typeof value !== 'string' || value.length > 512 || !value.startsWith('/') || value === '/' || path.posix.normalize(value) !== value || value.includes('\0'))) throw new Error('The image declares unsupported volumes.');
  return { ports: [...new Set(ports)].sort((a, b) => a - b), volumes: volumes.sort() };
}
async function buildProject({ name, commit, token, fetchImpl = fetch, run = execute, baseUrl = 'http://127.0.0.1:3003', username = 'integration-publisher', registry = '127.0.0.1:3003', wait = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  if (typeof name !== 'string' || name.length > 100 || !repoName.test(name) || !/^[0-9a-f]{40,64}$/.test(String(commit || ''))) throw new Error('Invalid project or commit.');
  const headers = { authorization: `token ${token}` };
  let repo;
  for (let attempt = 0; attempt < 20; attempt++) {
    const repoResponse = await fetchImpl(`${baseUrl}/api/v1/repos/${encodeURIComponent(username)}/${encodeURIComponent(name)}`, { headers, signal: AbortSignal.timeout(15000) });
    if (!repoResponse.ok) throw new Error('Repository is unavailable.');
    repo = await repoResponse.json();
    if (repo.private !== true || repo.has_actions !== false || repo.permissions?.push === false) throw new Error('Repository must be private, writable and have Actions disabled.');
    if (repo.empty !== true) break;
    if (attempt === 19) throw new Error('The project commit is not yet available in Forgejo.');
    await wait(500);
  }
  const remote = `${baseUrl}/${encodeURIComponent(username)}/${encodeURIComponent(name)}.git`;
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`${username}:${token}`).toString('base64')}` };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-build-'));
  const dockerConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-docker-'));
  try {
    const refs = await run('git', ['ls-remote', '--tags', '--refs', remote], { env });
    const version = nextVersion(refs);
    const pkg = await fetchImpl(`${baseUrl}/api/v1/packages/${encodeURIComponent(username)}/container/${encodeURIComponent(name)}/${encodeURIComponent(version)}`, { headers, signal: AbortSignal.timeout(15000) });
    if (pkg.status === 200) throw new Error(`Image version ${version} already exists. It will not be overwritten.`);
    if (pkg.status !== 404) throw new Error('Could not check the existing image version.');
    await run('git', ['clone', '--branch', 'main', remote, work], { env });
    await run('git', ['merge-base', '--is-ancestor', commit, 'origin/main'], { cwd: work, env });
    await run('git', ['-c', 'core.hooksPath=/dev/null', 'checkout', '--detach', commit], { cwd: work, env });
    if (!fs.existsSync(path.join(work, 'Dockerfile')) || !fs.existsSync(path.join(work, '.dockerignore'))) throw new Error('The project needs more information before it can be built.');
    fs.rmSync(path.join(work, '.git'), { recursive: true, force: true });
    const image = `${registry}/${username}/${name}:${version}`;
    const dockerEnv = { ...process.env, DOCKER_CONFIG: dockerConfig };
    await run('docker', ['build', '--label', `org.opencontainers.image.revision=${commit}`, '--label', `org.opencontainers.image.source=${baseUrl}/${encodeURIComponent(username)}/${encodeURIComponent(name)}`, '-t', image, '.'], { cwd: work, env: dockerEnv });
    const settings = imageSettings(await run('docker', ['image', 'inspect', '--format', '{{json .Config}}', image], { env: dockerEnv }));
    await run('docker', ['login', registry, '--username', username, '--password-stdin'], { env: dockerEnv, input: `${token}\n` });
    await run('docker', ['push', image], { env: dockerEnv });
    // Publishing succeeded; cleanup must not turn a published version into a
    // failed build, since retrying would collide with the existing registry tag.
    try { await run('docker', ['image', 'rm', image], { env: dockerEnv }); }
    catch { console.warn(`Published image ${image}, but could not remove its local build copy.`); }
    return { name, version, image, commit, settings };
  } finally { fs.rmSync(work, { recursive: true, force: true }); fs.rmSync(dockerConfig, { recursive: true, force: true }); }
}
module.exports = { buildProject, imageSettings };
