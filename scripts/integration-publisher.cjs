const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { nextVersion } = require('./publisher-version.cjs');
const { ensureRepository, archiveRepository } = require('./publisher-repository.cjs');
const { commitProject } = require('./publisher-commit.cjs');
const { receiveProject } = require('./publisher-tar.cjs');
const { buildProject } = require('./publisher-build.cjs');
const { releaseProject } = require('./publisher-release.cjs');
const { ensureProjectWebhook } = require('./publisher-webhook.cjs');
const key = process.env.PUBLISHER_SHARED_SECRET || '';
const password = process.env.FORGEJO_PUBLISHER_PASSWORD || '';
const configuredToken = process.env.FORGEJO_API_TOKEN || '';
const username = process.env.FORGEJO_PUBLISHER_USERNAME || 'integration-publisher';
const baseUrl = (process.env.FORGEJO_URL || 'http://127.0.0.1:3003').replace(/\/+$/, '');
const registry = process.env.FORGEJO_REGISTRY || '127.0.0.1:3003';
if (!/^[a-z0-9][a-z0-9._-]*$/i.test(username) || !/^[a-z0-9][a-z0-9.:-]*$/i.test(registry)) throw Error('Invalid publisher configuration');
if (!key || (!password && !configuredToken)) throw Error('Publisher credentials are required');
const tokenFile = path.join(process.env.DATAPATH || '/publisher-data', 'forge-token-v2');
let busy = false;
let draining = false;
async function forgeToken() {
  if (configuredToken) return configuredToken;
  try { const token = fs.readFileSync(tokenFile, 'utf8').trim(); if (token) return token; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const response = await fetch(`${baseUrl}/api/v1/users/${encodeURIComponent(username)}/tokens`, {
    method: 'POST', headers: { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: `saashup-publisher-${crypto.randomUUID()}`, scopes: ['write:user', 'write:repository', 'write:package'] }), signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw Error(`Forgejo token creation failed (HTTP ${response.status})`);
  const { sha1 } = await response.json();
  if (!sha1) throw Error('Forgejo did not return a token');
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  fs.writeFileSync(tokenFile, sha1, { mode: 0o600 });
  return sha1;
}
function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const { strictOutput, ...spawnOptions } = options;
    const child = spawn(command, args, { ...spawnOptions, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', overflow = false;
    child.stdout.on('data', b => { out += b; if (out.length > 200000) { overflow = true; out = out.slice(-200000); } });
    child.stderr.on('data', b => { err = (err + b).slice(-20000); });
    child.on('error', reject);
    child.on('close', code => code !== 0 ? reject(Error(`${command} failed (${code}): ${err.slice(-2000)}`)) : strictOutput && overflow ? reject(Error('Too many Git tags to select a version safely')) : resolve(out));
  });
}
function safeFiles(files) {
  if (!Array.isArray(files) || !files.length || files.length > 200) throw Error('Provide between 1 and 200 files');
  let size = 0; const paths = new Set();
  for (const f of files) {
    if (!f || typeof f.path !== 'string' || typeof f.content !== 'string' || f.path.length > 240 || !/^[a-zA-Z0-9._/-]+$/.test(f.path) || f.path.startsWith('/') || f.path.split('/').some(s => !s || s === '.' || s === '..' || s.toLowerCase() === '.git')) throw Error('Invalid project file path or content');
    if (paths.has(f.path)) throw Error('Duplicate project path');
    paths.add(f.path); size += Buffer.byteLength(f.content);
  }
  if (size > 500000) throw Error('Project exceeds the 500 KB source limit');
  if (!paths.has('Dockerfile') || !paths.has('.dockerignore')) throw Error('Project must contain Dockerfile and .dockerignore');
  return files;
}
http.createServer(async (req, res) => {
  const reply = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/health' && req.headers.authorization === `Bearer ${key}`) {
    try {
      const response = await fetch(`${baseUrl}/api/v1/user`, { headers: { authorization: `token ${await forgeToken()}` }, signal: AbortSignal.timeout(5000) });
      if (!response.ok || String((await response.json()).login || '').toLowerCase() !== username.toLowerCase()) return reply(503, { status: 'waiting' });
      return reply(200, { status: 'ready', busy, draining, version: require('../package.json').version });
    } catch { return reply(503, { status: 'waiting' }); }
  }
  if (req.method === 'POST' && ['/drain', '/resume'].includes(url.pathname) && req.headers.authorization === `Bearer ${key}`) {
    if (url.pathname === '/resume') { draining = false; return reply(200, { status: 'ready' }); }
    if (busy) return reply(409, { detail: 'A project operation is already in progress.' });
    draining = true;
    return reply(200, { status: 'draining' });
  }
  if (req.method !== 'POST' || !['/publish', '/repository', '/commit', '/build', '/release', '/archive', '/webhook'].includes(url.pathname) || req.headers.authorization !== `Bearer ${key}`) return reply(403, { detail: 'Forbidden' });
  if (draining) return reply(503, { detail: 'Publisher is updating. Please retry.' });
  if (url.pathname === '/webhook') {
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 4096) return reply(413, { detail: 'Request too large.' }); }
      const input = JSON.parse(body);
      if (!input || Object.keys(input).some(field => !['name', 'version', 'url'].includes(field))) return reply(400, { detail: 'Invalid request.' });
      return reply(200, await ensureProjectWebhook({ ...input, token: await forgeToken(), baseUrl, username }));
    } catch { return reply(502, { detail: 'Could not configure the Forgejo webhook.' }); }
  }
  if (url.pathname === '/archive') {
    if (busy) return reply(409, { detail: 'A project operation is already in progress.' });
    busy = true;
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 1024) return reply(413, { detail: 'Request too large.' }); }
      const input = JSON.parse(body);
      if (!input || Object.keys(input).some(field => field !== 'name')) return reply(400, { detail: 'Invalid request.' });
      return reply(200, await archiveRepository({ name: input.name, token: await forgeToken(), baseUrl, username }));
    } catch (error) { return reply(error.status || 502, { detail: error.status ? error.message : 'Could not archive the Forgejo repository.' }); }
    finally { busy = false; }
  }
  if (req.url === '/repository') {
    if (busy) return reply(409, { detail: 'A project operation is already in progress.' });
    busy = true;
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 1024) return reply(413, { detail: 'Request too large' }); }
      const input = JSON.parse(body);
      if (!input || Object.keys(input).some(field => field !== 'name')) return reply(400, { detail: 'Invalid request.' });
      const result = await ensureRepository({ name: input.name, token: await forgeToken(), baseUrl, username });
      return reply(200, result);
    } catch (error) { return reply(error.status || 502, { detail: error.status ? error.message : 'Forgejo repository service unavailable.' }); }
    finally { busy = false; }
  }
  if (url.pathname === '/release') {
    if (busy) return reply(409, { detail: 'A project operation is already in progress.' });
    busy = true;
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 1024) return reply(413, { detail: 'Request too large.' }); }
      const input = JSON.parse(body);
      if (!input || Object.keys(input).some(field => !['name', 'commit', 'version', 'image'].includes(field))) return reply(400, { detail: 'Invalid request.' });
      return reply(200, await releaseProject({ ...input, token: await forgeToken(), baseUrl, username, registry }));
    } catch (error) { return reply(error.status || 502, { detail: String(error.message || 'Release failed.').slice(0, 250) }); }
    finally { busy = false; }
  }
  if (url.pathname === '/build') {
    if (busy) return reply(409, { detail: 'A project operation is already in progress.' });
    busy = true;
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 1024) return reply(413, { detail: 'Request too large.' }); }
      const input = JSON.parse(body);
      if (!input || Object.keys(input).some(field => !['name', 'commit'].includes(field))) return reply(400, { detail: 'Invalid request.' });
      return reply(200, await buildProject({ name: input.name, commit: input.commit, token: await forgeToken(), baseUrl, username, registry }));
    } catch (error) { console.error('Image build failed:', String(error.message || 'unknown error').slice(0, 250)); return reply(502, { detail: String(error.message || 'Image build failed.').slice(0, 250) }); }
    finally { busy = false; }
  }
  if (url.pathname === '/commit') {
    if (busy) return reply(409, { detail: 'A project operation is already in progress.' });
    const name = url.searchParams.get('name');
    if (!name || name.length > 100 || !/^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/.test(name)) return reply(400, { detail: 'Invalid repository name.' });
    busy = true;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-source-'));
    try {
      await receiveProject(req, dir);
      return reply(200, await commitProject({ source: dir, name, token: await forgeToken(), baseUrl, username }));
    } catch { return reply(502, { detail: 'Could not commit the project. Please retry.' }); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); busy = false; }
  }
  if (busy) return reply(409, { detail: 'A publish is already in progress' });
  let data = '', dir, ownsLock = false;
  try {
    for await (const chunk of req) { data += chunk; if (Buffer.byteLength(data) > 800000) return reply(413, { detail: 'Project too large' }); }
    const input = JSON.parse(data); const files = safeFiles(input.files);
    if (!/^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/.test(input.repository || '') || (input.version !== undefined && (typeof input.version !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(input.version)))) return reply(400, { detail: 'Invalid repository or version' });
    if (draining) return reply(503, { detail: 'Publisher is updating. Please retry.' });
    if (busy) return reply(409, { detail: 'A publish is already in progress' });
    busy = true; ownsLock = true;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-project-'));
    const token = await forgeToken();
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`${username}:${token}`).toString('base64')}` };
    const repository = await fetch(`${baseUrl}/api/v1/repos/${encodeURIComponent(username)}/${encodeURIComponent(input.repository)}`, { headers: { authorization: `token ${token}` }, signal: AbortSignal.timeout(15000) });
    let version = input.version;
    if (repository.status === 200) {
      const repoInfo = await repository.json();
      if (repoInfo.private !== true || repoInfo.has_actions !== false || repoInfo.permissions?.push === false) throw Error('The existing Forgejo repository must be private, writable and have Actions disabled.');
      const remote = `${baseUrl}/${encodeURIComponent(username)}/${input.repository}.git`;
      if (repoInfo.empty === true) {
        if (version === undefined) version = nextVersion('');
        await run('git', ['init', '-b', 'main'], { cwd: dir, env });
      } else {
        if (version === undefined) version = nextVersion(await run('git', ['ls-remote', '--tags', '--refs', remote], { env, strictOutput: true }));
        await run('git', ['clone', '--branch', 'main', remote, dir], { env });
        for (const name of fs.readdirSync(dir)) if (name !== '.git') fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      }
    } else if (repository.status === 404) {
      if (version === undefined) version = nextVersion('');
      await run('git', ['init', '-b', 'main'], { cwd: dir, env });
    } else throw Error(`Forgejo repository lookup failed (HTTP ${repository.status})`);
    for (const file of files) { const dest = path.join(dir, file.path); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, file.content); }
    await run('git', ['add', '-f', '--all'], { cwd: dir, env });
    await run('git', ['-c', 'user.name=SaaShup Publisher', '-c', 'user.email=publisher@local.test', 'commit', '--allow-empty', '-m', `Publish ${version}`], { cwd: dir, env });
    const output = await run('node', [path.join(__dirname, 'local-forge-publish.cjs'), input.repository, version], { cwd: dir, env: { ...env, FORGEJO_TOKEN: token, FORGEJO_URL: baseUrl, FORGEJO_REGISTRY: registry, FORGEJO_ALLOW_REMOTE: '1' } });
    const result = JSON.parse(output.trim().split('\n').at(-1));
    reply(200, result);
  } catch (e) { reply(500, { detail: String(e.message || 'Publishing failed').slice(0, 1000) }); }
  finally { if (dir) fs.rmSync(dir, { recursive: true, force: true }); if (ownsLock) busy = false; }
}).listen(18888, process.env.PUBLISHER_BIND_ADDRESS || '127.0.0.1');
