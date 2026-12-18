const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { prepareProject } = require('../../lib/project-inspection');

async function project(files, check) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'inspect-project-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await fs.writeFile(path.join(dir, name), content);
    }
    return await check(dir);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

test('rejects invalid or oversized Node configuration without generating a Dockerfile', async () => {
  for (const contents of ['{broken', '[]', 'null', 'x'.repeat(1024 * 1024 + 1)]) {
    await project({ 'package.json': contents }, async dir => {
      const result = await prepareProject(dir);
      expect(result).toMatchObject({ status: 'needs_information', generatedDockerfile: false });
      expect(result.notes[0]).toMatch(/could not be read|too large/i);
    });
  }
});

test('generates the Node image using the lockfile and build script', async () => {
  await project({ 'package.json': JSON.stringify({ scripts: { start: 'node app.js', build: 'build' } }), 'package-lock.json': '{}' }, async dir => {
    expect(await prepareProject(dir)).toMatchObject({ status: 'needs_review', generatedDockerfile: true });
    const dockerfile = await fs.readFile(path.join(dir, 'Dockerfile'), 'utf8');
    expect(dockerfile).toContain('RUN npm ci');
    expect(dockerfile).toContain('RUN npm run build');
  });
});

test('unsupported package managers and missing Node start commands need review', async () => {
  for (const [filename, value] of [['yarn.lock', ''], ['pnpm-lock.yaml', ''], ['bun.lock', '']]) {
    await project({ 'package.json': '{"scripts":{"start":"node app.js"}}', [filename]: value }, async dir => {
      expect((await prepareProject(dir)).notes[0]).toContain('package manager');
    });
  }
  await project({ 'package.json': '{"scripts":{"start":" "}}' }, async dir => {
    expect((await prepareProject(dir)).notes[0]).toContain('Could not determine');
  });
});

test('Go inspection rejects large or external database projects and defaults its version', async () => {
  for (const [files, message] of [
    [{ 'go.mod': 'x'.repeat(1024 * 1024 + 1) }, 'too large'],
    [{ 'go.mod': 'module app\nrequire github.com/lib/pq v1.0.0' }, 'external database'],
    [Object.fromEntries([['go.mod', 'module app'], ...Array.from({ length: 101 }, (_, i) => [`file${i}.go`, 'package main'])]), 'Could not determine'],
    [{ 'go.mod': 'module app', 'main.go': 'x'.repeat(1024 * 1024 + 1) }, 'Could not determine'],
  ]) await project(files, async dir => expect((await prepareProject(dir)).notes[0]).toContain(message));
  await project({ 'go.mod': 'module app', 'main.go': 'package main\nfunc main() {}' }, async dir => {
    await prepareProject(dir);
    expect(await fs.readFile(path.join(dir, 'Dockerfile'), 'utf8')).toContain('golang:1.24-alpine');
  });
});

test('Python inspection handles oversized configuration and ambiguous application entry points', async () => {
  for (const [files, message] of [
    [{ 'requirements.txt': 'x'.repeat(1024 * 1024 + 1) }, 'too large'],
    [{ 'requirements.txt': 'Flask', 'app.py': 'x'.repeat(1024 * 1024 + 1) }, 'Could not determine'],
    [{ 'requirements.txt': 'Flask', 'main.py': 'print("hello")' }, 'Could not determine'],
  ]) await project(files, async dir => expect((await prepareProject(dir)).notes[0]).toContain(message));
});

test('propagates unexpected filesystem errors when inspecting a project', async () => {
  await project({ 'index.html': '<h1>Hello</h1>' }, async dir => {
    const stat = vi.spyOn(fs, 'stat').mockRejectedValueOnce(Object.assign(new Error('access denied'), { code: 'EACCES' }));
    try { await expect(prepareProject(dir)).rejects.toThrow('access denied'); }
    finally { stat.mockRestore(); }
  });
});

test('restores a wrapped project if moving its contents fails', async () => {
  await project({ 'download/index.html': 'hello' }, async dir => {
    const renameOriginal = fs.rename;
    const rename = vi.spyOn(fs, 'rename').mockImplementationOnce((...args) => renameOriginal(...args)).mockRejectedValueOnce(new Error('move failed'));
    try {
      await expect(prepareProject(dir)).rejects.toThrow('move failed');
      expect(await fs.readFile(path.join(dir, 'download/index.html'), 'utf8')).toBe('hello');
    } finally { rename.mockRestore(); }
  });
});

test('preserves the original error when both unwrapping and rollback fail', async () => {
  await project({ 'download/index.html': 'hello' }, async dir => {
    const renameOriginal = fs.rename;
    const rename = vi.spyOn(fs, 'rename').mockImplementationOnce((...args) => renameOriginal(...args)).mockRejectedValueOnce(new Error('move failed')).mockRejectedValueOnce(new Error('rollback failed'));
    try {
      await expect(prepareProject(dir)).rejects.toThrow('move failed');
      expect(await fs.readFile(path.join(`${dir}-wrapper`, 'download/index.html'), 'utf8')).toBe('hello');
    } finally {
      rename.mockRestore();
      await fs.rename(`${dir}-wrapper`, dir);
    }
  });
});
