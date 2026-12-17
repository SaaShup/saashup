const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

function execute(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('error', () => reject(new Error('Repository access failed.')));
    child.on('close', code => code === 0 ? resolve(output.trim()) : reject(new Error('Repository access failed.')));
  });
}
async function releaseProject({ name, commit, version, image, token, fetchImpl = fetch, run = execute, baseUrl = 'http://127.0.0.1:3003', username = 'integration-publisher', registry = '127.0.0.1:3003', remoteUrl }) {
  if (typeof name !== 'string' || name.length > 100 || !/^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/.test(name) || !/^[0-9a-f]{40,64}$/.test(commit || '') || !/^v\d+\.\d+\.\d+$/.test(version || '') || image !== `${registry}/${username}/${name}:${version}`) throw new Error('Invalid release details.');
  const headers = { authorization: `token ${token}` };
  const api = `${baseUrl}/api/v1/repos/${encodeURIComponent(username)}/${encodeURIComponent(name)}`;
  const request = (url, options = {}) => fetchImpl(url, { ...options, headers: { ...headers, ...options.headers }, signal: AbortSignal.timeout(15000) });
  const repoResponse = await request(api);
  if (!repoResponse.ok) throw new Error('Repository is unavailable.');
  const repo = await repoResponse.json();
  if (repo.private !== true || repo.has_actions !== false || repo.permissions?.push === false) throw new Error('Repository must be private, writable and have Actions disabled.');
  const pkg = await request(`${baseUrl}/api/v1/packages/${encodeURIComponent(username)}/container/${encodeURIComponent(name)}/${encodeURIComponent(version)}`);
  if (!pkg.ok) throw new Error('The built image is unavailable in the registry.');
  const remote = remoteUrl || `${baseUrl}/${encodeURIComponent(username)}/${encodeURIComponent(name)}.git`;
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`${username}:${token}`).toString('base64')}` };
  const ref = `refs/tags/${version}`;
  async function tagCommit() {
    const output = await run('git', ['ls-remote', '--tags', remote, ref, `${ref}^{}`], { env });
    const refs = new Map(output.split('\n').filter(Boolean).map(line => { const [sha, key] = line.split(/\s+/); return [key, sha]; }));
    return refs.get(`${ref}^{}`) || refs.get(ref) || null;
  }
  let existing = await tagCommit();
  if (existing && existing !== commit) throw Object.assign(new Error('The version tag points to a different commit.'), { status: 409 });
  const releaseUrl = `${api}/releases/tags/${encodeURIComponent(version)}`;
  let releaseResponse = await request(releaseUrl);
  if (releaseResponse.ok) {
    const release = await releaseResponse.json();
    if (!existing || release.tag_name !== version || release.draft === true || !Number.isInteger(release.id)) throw new Error('The existing release could not be verified.');
    return { name, commit, version, image, releaseId: release.id };
  }
  if (releaseResponse.status !== 404) throw new Error('Could not check the existing release.');
  if (!existing) {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-release-'));
    try {
      await run('git', ['clone', '--branch', 'main', remote, work], { env });
      await run('git', ['merge-base', '--is-ancestor', commit, 'origin/main'], { cwd: work, env });
      await run('git', ['tag', version, commit], { cwd: work, env });
      try { await run('git', ['push', 'origin', `${ref}:${ref}`], { cwd: work, env }); }
      catch (error) {
        existing = await tagCommit();
        if (existing !== commit) throw Object.assign(new Error(existing ? 'The version tag points to a different commit.' : 'Could not push the version tag.'), { status: 409 });
      }
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
  }
  releaseResponse = await request(`${api}/releases`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tag_name: version, target_commitish: commit, name: version }) });
  if (!releaseResponse.ok && [409, 422].includes(releaseResponse.status)) releaseResponse = await request(releaseUrl);
  if (!releaseResponse.ok) throw new Error('Could not create the Forgejo release. Retry to check its status.');
  const release = await releaseResponse.json();
  if (release.tag_name !== version || release.draft === true || !Number.isInteger(release.id) || await tagCommit() !== commit) throw new Error('The release could not be verified.');
  return { name, commit, version, image, releaseId: release.id };
}
module.exports = { releaseProject };
