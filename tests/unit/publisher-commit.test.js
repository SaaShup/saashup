const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { commitProject, validateSource } = require('../../scripts/publisher-commit.cjs');

const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
test('commits binary files, retries without duplicates, and keeps files absent from an update', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-git-test-'));
  try {
    const remote = path.join(dir, 'remote.git'), source = path.join(dir, 'source');
    fs.mkdirSync(source); git(['init', '--bare', remote], dir);
    fs.writeFileSync(path.join(source, '.gitignore'), 'secret.txt\n');
    fs.writeFileSync(path.join(source, 'secret.txt'), 'included');
    fs.writeFileSync(path.join(source, 'picture.bin'), Buffer.from([0, 255, 1]));
    const fetchFor = empty => async () => ({ ok: true, json: async () => ({ private: true, has_actions: false, permissions: { push: true }, empty }) });
    const first = await commitProject({ source, name: 'my-app', token: 'test', remoteUrl: remote, fetchImpl: fetchFor(true) });
    expect(first.changed).toBe(true);
    expect(git(['--git-dir', remote, 'show', 'main:secret.txt'], dir)).toBe('included');
    expect(execFileSync('git', ['--git-dir', remote, 'show', 'main:picture.bin'])).toEqual(Buffer.from([0, 255, 1]));
    const repeat = await commitProject({ source, name: 'my-app', token: 'test', remoteUrl: remote, fetchImpl: fetchFor(false) });
    expect(repeat).toMatchObject({ commit: first.commit, changed: false });
    fs.unlinkSync(path.join(source, 'secret.txt'));
    fs.writeFileSync(path.join(source, 'new.txt'), 'update');
    const updated = await commitProject({ source, name: 'my-app', token: 'test', remoteUrl: remote, fetchImpl: fetchFor(false) });
    expect(updated.changed).toBe(true);
    expect(git(['--git-dir', remote, 'show', 'main:secret.txt'], dir)).toBe('included');
    expect(git(['--git-dir', remote, 'show', 'main:new.txt'], dir)).toBe('update');
    expect(git(['--git-dir', remote, 'rev-list', '--count', 'main'], dir)).toBe('2');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('rejects Git metadata, symlinks and unsafe repository settings', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-git-test-'));
  try {
    fs.mkdirSync(path.join(dir, '.git'));
    expect(() => validateSource(dir)).toThrow();
    fs.rmSync(path.join(dir, '.git'), { recursive: true });
    fs.symlinkSync('/etc/passwd', path.join(dir, 'link'));
    expect(() => validateSource(dir)).toThrow();
    fs.unlinkSync(path.join(dir, 'link'));
    fs.writeFileSync(path.join(dir, 'index.html'), 'hello');
    await expect(commitProject({ source: dir, name: 'my-app', token: 'test', fetchImpl: async () => ({ ok: true, json: async () => ({ private: false, has_actions: false }) }) })).rejects.toThrow('private');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
