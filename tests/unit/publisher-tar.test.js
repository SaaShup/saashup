const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tar = require('tar-stream');
const { receiveProject } = require('../../scripts/publisher-tar.cjs');
function archive(entries) {
  const pack = tar.pack();
  for (const [header, data = ''] of entries) pack.entry(header, data);
  pack.finalize();
  return pack;
}
test('receives regular files without following archive paths or links', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-tar-test-'));
  try {
    await receiveProject(archive([[{ name: './', type: 'directory' }], [{ name: './asset.bin' }, Buffer.from([0, 255, 1])]]), root);
    expect(fs.readFileSync(path.join(root, 'asset.bin'))).toEqual(Buffer.from([0, 255, 1]));
    for (const header of [{ name: '../escape' }, { name: './.git/config' }, { name: 'link', type: 'symlink', linkname: '/etc' }]) {
      await expect(receiveProject(archive([[header]]), root)).rejects.toThrow();
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('retains executable status while stripping unsafe archive permissions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-tar-mode-'));
  try {
    await receiveProject(archive([
      [{ name: 'entrypoint.sh', mode: 0o6755 }, '#!/bin/sh\n'],
      [{ name: 'group-executable', mode: 0o0010 }, 'x'],
      [{ name: 'regular.txt', mode: 0o6666 }, 'text'],
    ]), root);
    expect(fs.statSync(path.join(root, 'entrypoint.sh')).mode & 0o7777).toBe(0o700);
    expect(fs.statSync(path.join(root, 'group-executable')).mode & 0o7777).toBe(0o700);
    expect(fs.statSync(path.join(root, 'regular.txt')).mode & 0o7777).toBe(0o600);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
