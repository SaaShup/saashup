const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { releaseProject } = require('../../scripts/publisher-release.cjs');
const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('creates a tag and release, reuses them on retry, and refuses a conflicting tag', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-test-'));
  try {
    const remote = path.join(dir, 'remote.git'), work = path.join(dir, 'work');
    git(['init', '--bare', remote], dir); git(['init', '-b', 'main', work], dir);
    git(['config', 'user.email', 'test@example.com'], work); git(['config', 'user.name', 'Test'], work);
    fs.writeFileSync(path.join(work, 'file'), 'first'); git(['add', '.'], work); git(['commit', '-m', 'first'], work);
    git(['remote', 'add', 'origin', remote], work); git(['push', 'origin', 'main'], work);
    const commit = git(['rev-parse', 'HEAD'], work);
    let release, creates = 0;
    const fetchImpl = async (url, options) => {
      if (url.includes('/packages/')) return { ok: true, status: 200 };
      if (url.endsWith('/releases/tags/v1.0.0')) return release ? { ok: true, status: 200, json: async () => release } : { ok: false, status: 404 };
      if (url.endsWith('/releases')) { creates++; release = { id: 1, tag_name: 'v1.0.0', draft: false }; return { ok: true, status: 201, json: async () => release }; }
      return { ok: true, json: async () => ({ private: true, has_actions: false, permissions: { push: true } }) };
    };
    const args = { name: 'my-app', commit, version: 'v1.0.0', image: '127.0.0.1:3003/integration-publisher/my-app:v1.0.0', token: 'test', remoteUrl: remote, fetchImpl };
    expect(await releaseProject(args)).toMatchObject({ commit, version: 'v1.0.0', releaseId: 1 });
    expect(git(['--git-dir', remote, 'rev-parse', 'refs/tags/v1.0.0'], dir)).toBe(commit);
    await releaseProject(args); expect(creates).toBe(1);
    fs.writeFileSync(path.join(work, 'file'), 'second'); git(['commit', '-am', 'second'], work); git(['push', 'origin', 'main'], work);
    await expect(releaseProject({ ...args, commit: git(['rev-parse', 'HEAD'], work) })).rejects.toThrow('different commit');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('does not create a tag if the image is missing', async () => {
  const fetchImpl = async url => url.includes('/packages/') ? { ok: false, status: 404 } : { ok: true, json: async () => ({ private: true, has_actions: false }) };
  await expect(releaseProject({ name: 'my-app', commit: 'a'.repeat(40), version: 'v1.0.0', image: '127.0.0.1:3003/integration-publisher/my-app:v1.0.0', token: 'test', fetchImpl })).rejects.toThrow('image is unavailable');
});

test('looks up the package under the configured Forgejo account and API path', async () => {
  const fetchImpl = vi.fn(async url => url.includes('/packages/') ? { ok: false, status: 404 } : { ok: true, json: async () => ({ private: true, has_actions: false }) });
  await expect(releaseProject({ name: 'my-app', commit: 'a'.repeat(40), version: 'v1.0.0', image: 'forge.example/builder/my-app:v1.0.0', token: 'test', baseUrl: 'https://forge.example/forge', registry: 'forge.example', username: 'builder', fetchImpl })).rejects.toThrow('image is unavailable');
  expect(fetchImpl.mock.calls.map(([url]) => url)).toContain('https://forge.example/forge/api/v1/packages/builder/container/my-app/v1.0.0');
});
