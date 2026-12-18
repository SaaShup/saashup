const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const repositoryName = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', data => { output = (output + data).slice(-20000); });
    child.stderr.resume();
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(output.trim()) : reject(new Error(`${command} failed`)));
  });
}
function validateSource(root) {
  let files = 0, bytes = 0;
  function walk(dir, depth) {
    if (depth > 100) throw Error('Project nesting is too deep.');
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.toLowerCase() === '.git' || entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) throw Error('Project contains a Git directory, link or unsupported file.');
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(target, depth + 1);
      else { files++; bytes += fs.statSync(target).size; }
      if (files > 5000 || bytes > 200 * 1024 * 1024) throw Error('Project exceeds the file or size limit.');
    }
  }
  walk(root, 0);
  if (!files) throw Error('Project has no files.');
}
function validateCheckout(root) {
  function walk(dir, depth) {
    if (depth > 100) throw Error('Repository nesting is too deep.');
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (dir === root && entry.name === '.git') continue;
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) throw Error('Repository contains links or unsupported files.');
      if (entry.isDirectory()) walk(path.join(dir, entry.name), depth + 1);
    }
  }
  walk(root, 0);
}
async function commitProject({ source, name, token, fetchImpl = fetch, baseUrl = 'http://127.0.0.1:3003', username = 'integration-publisher', remoteUrl }) {
  if (typeof name !== 'string' || name.length > 100 || !repositoryName.test(name)) throw Error('Invalid repository name.');
  validateSource(source);
  const response = await fetchImpl(`${baseUrl}/api/v1/repos/${encodeURIComponent(username)}/${encodeURIComponent(name)}`, { headers: { authorization: `token ${token}` }, signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw Error('Repository is unavailable.');
  const repo = await response.json();
  if (repo.private !== true || repo.has_actions !== false || repo.permissions?.push === false) throw Error('Repository must be private, writable and have Actions disabled.');
  const remote = remoteUrl || `${baseUrl}/${encodeURIComponent(username)}/${encodeURIComponent(name)}.git`;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-commit-'));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`${username}:${token}`).toString('base64')}` };
  try {
    if (repo.empty === true) {
      await run('git', ['init', '-b', 'main'], { cwd: work, env });
      await run('git', ['remote', 'add', 'origin', remote], { cwd: work, env });
    } else await run('git', ['clone', '--branch', 'main', remote, work], { env });
    validateCheckout(work);
    for (const entry of fs.readdirSync(source)) fs.cpSync(path.join(source, entry), path.join(work, entry), { recursive: true, force: true, errorOnExist: false });
    await run('git', ['-c', 'core.hooksPath=/dev/null', 'add', '-f', '--all'], { cwd: work, env });
    const changes = await run('git', ['status', '--porcelain'], { cwd: work, env });
    if (!changes && repo.empty !== true) return { name, commit: await run('git', ['rev-parse', 'HEAD'], { cwd: work, env }), changed: false };
    await run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=SaaShup Publisher', '-c', 'user.email=publisher@local.test', 'commit', '-m', 'Update project from SaaShup'], { cwd: work, env });
    const commit = await run('git', ['rev-parse', 'HEAD'], { cwd: work, env });
    await run('git', ['push', 'origin', 'HEAD:refs/heads/main'], { cwd: work, env });
    return { name, commit, changed: true };
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}
module.exports = { commitProject, validateSource };
