const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { nextVersion } = require('./publisher-version.cjs');
const key = process.env.PUBLISHER_SHARED_SECRET || '';
const password = process.env.FORGEJO_PUBLISHER_PASSWORD || '';
if (!key || !password) throw Error('Publisher credentials are required');
const tokenFile = '/publisher-data/forge-token-v2';
let busy = false;
async function forgeToken() {
  try { const token = fs.readFileSync(tokenFile, 'utf8').trim(); if (token) return token; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const response = await fetch('http://127.0.0.1:3003/api/v1/users/integration-publisher/tokens', {
    method: 'POST', headers: { authorization: `Basic ${Buffer.from(`integration-publisher:${password}`).toString('base64')}`, 'content-type': 'application/json' },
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
  if (req.method !== 'POST' || req.url !== '/publish' || req.headers.authorization !== `Bearer ${key}`) return reply(403, { detail: 'Forbidden' });
  if (busy) return reply(409, { detail: 'A publish is already in progress' });
  let data = '', dir, ownsLock = false;
  try {
    for await (const chunk of req) { data += chunk; if (Buffer.byteLength(data) > 800000) return reply(413, { detail: 'Project too large' }); }
    const input = JSON.parse(data); const files = safeFiles(input.files);
    if (!/^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/.test(input.repository || '') || (input.version !== undefined && (typeof input.version !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(input.version)))) return reply(400, { detail: 'Invalid repository or version' });
    if (busy) return reply(409, { detail: 'A publish is already in progress' });
    busy = true; ownsLock = true;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-project-'));
    const token = await forgeToken();
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`integration-publisher:${token}`).toString('base64')}` };
    const repository = await fetch(`http://127.0.0.1:3003/api/v1/repos/integration-publisher/${encodeURIComponent(input.repository)}`, { headers: { authorization: `token ${token}` }, signal: AbortSignal.timeout(15000) });
    let version = input.version;
    if (repository.status === 200) {
      const remote = `http://127.0.0.1:3003/integration-publisher/${input.repository}.git`;
      if (version === undefined) version = nextVersion(await run('git', ['ls-remote', '--tags', '--refs', remote], { env, strictOutput: true }));
      await run('git', ['clone', '--branch', 'main', remote, dir], { env });
      for (const name of fs.readdirSync(dir)) if (name !== '.git') fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    } else if (repository.status === 404) {
      if (version === undefined) version = nextVersion('');
      await run('git', ['init', '-b', 'main'], { cwd: dir, env });
    } else throw Error(`Forgejo repository lookup failed (HTTP ${repository.status})`);
    for (const file of files) { const dest = path.join(dir, file.path); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, file.content); }
    await run('git', ['add', '-f', '--all'], { cwd: dir, env });
    await run('git', ['-c', 'user.name=SaaShup Publisher', '-c', 'user.email=publisher@local.test', 'commit', '--allow-empty', '-m', `Publish ${version}`], { cwd: dir, env });
    const output = await run('node', ['/app/publish.cjs', input.repository, version], { cwd: dir, env: { ...env, FORGEJO_TOKEN: token, FORGEJO_URL: 'http://127.0.0.1:3003' } });
    const result = JSON.parse(output.trim().split('\n').at(-1));
    reply(200, result);
  } catch (e) { reply(500, { detail: String(e.message || 'Publishing failed').slice(0, 1000) }); }
  finally { if (dir) fs.rmSync(dir, { recursive: true, force: true }); if (ownsLock) busy = false; }
}).listen(18888, '127.0.0.1');
