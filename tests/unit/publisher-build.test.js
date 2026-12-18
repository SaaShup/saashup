const fs = require('node:fs');
const path = require('node:path');
const { buildProject, imageSettings } = require('../../scripts/publisher-build.cjs');

test('builds the exact committed revision and publishes a versioned image', async () => {
  const sha = 'a'.repeat(40), calls = [];
  const fetchImpl = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ private: true, has_actions: false, empty: false }) }).mockResolvedValueOnce({ status: 404 });
  const run = vi.fn(async (command, args, options) => {
    calls.push({ command, args, options });
    if (args[0] === 'image' && args[1] === 'inspect') return JSON.stringify({ ExposedPorts: { '8080/tcp': {} }, Volumes: { '/app/data': {} } });
    if (args[0] === 'ls-remote') return 'abc refs/tags/v1.2.0';
    if (args[0] === 'clone') { const work = args.at(-1); fs.writeFileSync(path.join(work, 'Dockerfile'), 'FROM scratch'); fs.writeFileSync(path.join(work, '.dockerignore'), '.git'); }
    return '';
  });
  const result = await buildProject({ name: 'my-app', commit: sha, token: 'secret', fetchImpl, run });
  expect(result).toEqual({ name: 'my-app', commit: sha, version: 'v1.3.0', image: '127.0.0.1:3003/integration-publisher/my-app:v1.3.0', settings: { ports: [8080], volumes: ['/app/data'] } });
  expect(calls.find(call => call.args[0] === 'merge-base').args).toContain(sha);
  expect(calls.find(call => call.args.includes('checkout')).args).toContain(sha);
  expect(calls.find(call => call.command === 'docker' && call.args[0] === 'build').args).toContain(`org.opencontainers.image.revision=${sha}`);
  expect(calls.find(call => call.args[0] === 'login').options.input).toBe('secret\n');
  expect(calls.at(-2).args).toEqual(['push', result.image]);
  expect(calls.at(-1).args).toEqual(['image', 'rm', result.image]);
});
test('keeps build success when local cleanup fails and skips cleanup when push fails', async () => {
  const sha = 'a'.repeat(40);
  const fetchImpl = () => vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ private: true, has_actions: false }) }).mockResolvedValueOnce({ status: 404 });
  const runner = failing => vi.fn(async (_command, args) => {
    if (args[0] === 'clone') { fs.writeFileSync(path.join(args.at(-1), 'Dockerfile'), 'FROM scratch'); fs.writeFileSync(path.join(args.at(-1), '.dockerignore'), '.git'); }
    if (args[0] === 'image' && args[1] === 'inspect') return '{}';
    if (args[0] === failing || (failing === 'rm' && args[0] === 'image' && args[1] === 'rm')) throw new Error('docker failure');
    return '';
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const cleanupFailure = runner('rm');
    await expect(buildProject({ name: 'my-app', commit: sha, token: 'secret', fetchImpl: fetchImpl(), run: cleanupFailure })).resolves.toMatchObject({ version: 'v1.0.0' });
    expect(warn).toHaveBeenCalledOnce();
    const pushFailure = runner('push');
    await expect(buildProject({ name: 'my-app', commit: sha, token: 'secret', fetchImpl: fetchImpl(), run: pushFailure })).rejects.toThrow('docker failure');
    expect(pushFailure.mock.calls.some(([, args]) => args[0] === 'image' && args[1] === 'rm')).toBe(false);
  } finally { warn.mockRestore(); }
});
test('does not overwrite an existing version or build from an unsafe repository', async () => {
  const sha = 'a'.repeat(40), run = vi.fn().mockResolvedValue('');
  const existing = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ private: true, has_actions: false }) }).mockResolvedValueOnce({ status: 200 });
  await expect(buildProject({ name: 'my-app', commit: sha, token: 'secret', fetchImpl: existing, run })).rejects.toThrow('already exists');
  expect(run.mock.calls.some(call => call[0] === 'docker')).toBe(false);
  const publicRepo = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ private: false, has_actions: false }) });
  await expect(buildProject({ name: 'my-app', commit: sha, token: 'secret', fetchImpl: publicRepo, run })).rejects.toThrow('private');
});
test('builds and pushes to a configured Forgejo registry and account', async () => {
  const sha = 'a'.repeat(40);
  const fetchImpl = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ private: true, has_actions: false }) }).mockResolvedValueOnce({ status: 404 });
  const run = vi.fn(async (_command, args) => {
    if (args[0] === 'clone') { fs.writeFileSync(path.join(args.at(-1), 'Dockerfile'), 'FROM scratch'); fs.writeFileSync(path.join(args.at(-1), '.dockerignore'), '.git'); }
    if (args[0] === 'image') return '{}';
    return '';
  });
  const result = await buildProject({ name: 'my-app', commit: sha, token: 'secret', baseUrl: 'https://forge.example/forge', registry: 'forge.example', username: 'builder', fetchImpl, run });
  expect(result.image).toBe('forge.example/builder/my-app:v1.0.0');
  expect(fetchImpl.mock.calls[0][0]).toBe('https://forge.example/forge/api/v1/repos/builder/my-app');
  expect(fetchImpl.mock.calls[1][0]).toBe('https://forge.example/forge/api/v1/packages/builder/container/my-app/v1.0.0');
  expect(run.mock.calls.find(([command, args]) => command === 'docker' && args[0] === 'login')[1]).toEqual(['login', 'forge.example', '--username', 'builder', '--password-stdin']);
});
test('waits for Forgejo to finish recognizing a newly pushed commit', async () => {
  const sha = 'a'.repeat(40);
  const fetchImpl = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ private: true, has_actions: false, empty: true }) }).mockResolvedValueOnce({ ok: true, json: async () => ({ private: true, has_actions: false, empty: false }) }).mockResolvedValueOnce({ status: 404 });
  const wait = vi.fn().mockResolvedValue();
  const run = vi.fn(async (_command, args) => { if (args[0] === 'image' && args[1] === 'inspect') return '{}'; if (args[0] === 'clone') { fs.writeFileSync(path.join(args.at(-1), 'Dockerfile'), 'FROM scratch'); fs.writeFileSync(path.join(args.at(-1), '.dockerignore'), '.git'); } return ''; });
  await expect(buildProject({ name: 'my-app', commit: sha, token: 'secret', fetchImpl, run, wait })).resolves.toMatchObject({ version: 'v1.0.0' });
  expect(wait).toHaveBeenCalledOnce();
});

test('reads effective image settings and rejects unsafe volume destinations', () => {
  expect(imageSettings(JSON.stringify({ ExposedPorts: { '80/tcp': {}, '53/udp': {} }, Volumes: { '/srv/data': {} }, Env: ['SECRET=hidden'] }))).toEqual({ ports: [80], volumes: ['/srv/data'] });
  expect(() => imageSettings(JSON.stringify({ Volumes: { '/': {} } }))).toThrow('unsupported volumes');
  expect(() => imageSettings('bad')).toThrow('inspect');
});
