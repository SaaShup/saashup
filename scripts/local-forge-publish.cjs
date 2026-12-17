#!/usr/bin/env node
// Publish the current, clean Git commit to the local integration Forgejo.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function main() {
  const [repo, version] = process.argv.slice(2);
  const imageComponent = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
  if (!repo || !version || process.argv.length !== 4 || !imageComponent.test(repo) || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(version)) {
    throw new Error('Usage: node local-forge-publish.cjs <lowercase-repository-name> <new-version-tag>');
  }
  const token = process.env.FORGEJO_TOKEN;
  if (!token) throw new Error('Set FORGEJO_TOKEN to a local Forgejo access token with repository, package and release permissions.');
  const forge = new URL(process.env.FORGEJO_URL || 'http://127.0.0.1:3003/forge');
  if (!['http:', 'https:'].includes(forge.protocol) || (process.env.FORGEJO_ALLOW_REMOTE !== '1' && !['127.0.0.1', 'localhost', '[::1]'].includes(forge.hostname)) || forge.username || forge.password || !/^\/(?:[A-Za-z0-9._~-]+\/?)*$/.test(forge.pathname) || forge.pathname.split('/').includes('..') || forge.search || forge.hash) {
    throw new Error('FORGEJO_URL must be a valid local Forgejo URL on a loopback address.');
  }
  const forgeBase = forge.origin + forge.pathname.replace(/\/+$/, '');
  const run = (command, args, options = {}) => {
    const result = spawnSync(command, args, { encoding: 'utf8', ...options });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${command} failed (${result.status}): ${(result.stderr || '').trim().slice(-2000)}`);
    return (result.stdout || '').trim();
  };
  const root = run('git', ['rev-parse', '--show-toplevel']);
  process.chdir(root);
  if (run('git', ['status', '--porcelain', '--untracked-files=normal'])) throw new Error('Commit or remove all untracked and modified files before publishing.');
  if (!fs.existsSync('Dockerfile') || !fs.existsSync('.dockerignore')) throw new Error('The project root must contain Dockerfile and .dockerignore.');
  const sha = run('git', ['rev-parse', 'HEAD']);
  const branch = run('git', ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  run('git', ['check-ref-format', `refs/tags/${version}`]);
  if (run('git', ['tag', '--list', version])) throw new Error(`Local tag ${version} already exists; choose a new version.`);
  const api = async (method, endpoint, body, allowPendingRelease = false) => {
    const response = await fetch(`${forgeBase}${endpoint}`, { method, headers: { Authorization: `token ${token}`, Accept: 'application/json', ...(body && { 'Content-Type': 'application/json' }) }, ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30000), redirect: 'error' });
    const text = await response.text();
    let data; try { data = JSON.parse(text); } catch { data = null; }
    if (!response.ok && response.status !== 404 && !(allowPendingRelease && response.status === 422 && /repo(?:sitory)? is empty/i.test(data?.message || ''))) throw new Error(`Forgejo ${method} ${endpoint} failed (${response.status}): ${String(data?.message || '').slice(0, 300)}`);
    return { status: response.status, data };
  };
  const userResponse = await api('GET', '/api/v1/user');
  const user = userResponse.data?.login;
  if (userResponse.status !== 200 || !imageComponent.test((user || '').toLowerCase())) throw new Error('The authenticated Forgejo username is missing or cannot be used in a Docker image name.');
  const owner = user.toLowerCase();
  const remote = `${forgeBase}/${encodeURIComponent(user)}/${encodeURIComponent(repo)}.git`;
  const registry = process.env.FORGEJO_REGISTRY || forge.host;
  if (!/^[a-z0-9][a-z0-9.:-]*$/i.test(registry)) throw new Error('Invalid registry address.');
  const image = `${registry}/${owner}/${repo}`;
  const packageVersion = await api('GET', `/api/v1/packages/${encodeURIComponent(user)}/container/${encodeURIComponent(repo)}/${encodeURIComponent(version)}`);
  if (packageVersion.status === 200) throw new Error(`Image version ${version} already exists in Forgejo; choose a new version.`);
  if (packageVersion.status !== 404) throw new Error('Could not check the existing image version.');
  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`${user}:${token}`).toString('base64')}` };
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-docker-'));
  try {
    const dockerEnv = { ...process.env, DOCKER_CONFIG: temp };
    console.error(`Building ${image}:${version} from ${sha} locally...`);
    run('docker', ['build', '-t', `${image}:${version}`, '.'], { env: dockerEnv, stdio: ['ignore', 'inherit', 'inherit'] });
    let existing = await api('GET', `/api/v1/repos/${encodeURIComponent(user)}/${encodeURIComponent(repo)}`);
    if (existing.status === 404) {
      existing = await api('POST', '/api/v1/user/repos', { name: repo, private: true, auto_init: false });
      if (existing.status !== 201) throw new Error('Unable to create the Forgejo repository.');
      if (existing.data?.has_actions !== false) {
        existing = await api('PATCH', `/api/v1/repos/${encodeURIComponent(user)}/${encodeURIComponent(repo)}`, { has_actions: false });
        if (existing.status !== 200) throw new Error('Unable to disable Forgejo Actions on the new repository.');
      }
    }
    if (existing.data?.private !== true) throw new Error('The Forgejo repository must be private.');
    if (existing.data?.has_actions !== false) throw new Error('Forgejo Actions must be disabled on the repository before publishing.');
    if (existing.data?.permissions?.push === false) throw new Error('The Forgejo account cannot push to this repository.');
    const remoteTags = run('git', ['ls-remote', '--tags', remote, `refs/tags/${version}`], { env: gitEnv });
    if (remoteTags) throw new Error(`Remote tag ${version} already exists; choose a new version.`);
    run('docker', ['login', registry, '--username', user, '--password-stdin'], { env: dockerEnv, input: `${token}\n` });
    console.error('Publishing source and image to local Forgejo...');
    run('git', ['push', remote, `HEAD:refs/heads/${branch}`], { env: gitEnv, stdio: ['ignore', 'inherit', 'inherit'] });
    run('docker', ['push', `${image}:${version}`], { env: dockerEnv, stdio: ['ignore', 'inherit', 'inherit'] });
    run('git', ['tag', version, sha]);
    run('git', ['push', remote, `refs/tags/${version}:refs/tags/${version}`], { env: gitEnv, stdio: ['ignore', 'inherit', 'inherit'] });
    let release;
    for (let attempt = 0; attempt < 10; attempt++) {
      release = await api('POST', `/api/v1/repos/${encodeURIComponent(user)}/${encodeURIComponent(repo)}/releases`, { tag_name: version, target_commitish: sha, name: version }, true);
      if (release.status !== 422) break;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    if (release.status !== 201) throw new Error('Forgejo did not create the release.');
    console.log(JSON.stringify({ repository: `${forgeBase}/${user}/${repo}`, commit: sha, branch, version, image, image_ref: `${image}:${version}`, release: release.data?.html_url || null }));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(`Local publish failed: ${error.message}`); process.exitCode = 1; });
