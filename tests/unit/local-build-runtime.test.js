const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { startLocalBuildRuntime } = require('../../lib/local-build-runtime');

test('starts the build helper locally with Forge credentials and reports readiness', async () => {
  const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-local-build-'));
  const runtime = {};
  const child = new EventEmitter(); child.kill = vi.fn();
  const spawn = vi.fn(() => child);
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ status: 'ready' }) }));
  const env = { FORGEJO_URL: 'https://forge.example/forge', FORGEJO_REGISTRY: 'forge.example', FORGEJO_PUBLISHER_USERNAME: 'builder', FORGEJO_API_TOKEN: 'token' };
  const service = startLocalBuildRuntime({ dataPath, runtime, env, spawnImpl: spawn, fetchImpl: fetch });
  await vi.waitFor(() => expect(runtime.status?.status).toBe('ready'));
  expect(runtime.publisherImagePrefix).toBe('forge.example/builder');
  expect(spawn.mock.calls[0][2].env).toMatchObject({ ...env, PUBLISHER_BIND_ADDRESS: '127.0.0.1' });
  expect(fetch.mock.calls[0][0]).toBe('http://127.0.0.1:18888/health');
  service.stop();
  expect(child.kill).toHaveBeenCalled();
  fs.rmSync(dataPath, { recursive: true, force: true });
});

test('waits without starting when local Forge credentials are missing', () => {
  const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-local-build-'));
  const runtime = {}; const spawn = vi.fn();
  const service = startLocalBuildRuntime({ dataPath, runtime, env: {}, spawnImpl: spawn });
  expect(runtime.status.status).toBe('waiting');
  expect(spawn).not.toHaveBeenCalled();
  service.stop();
  fs.rmSync(dataPath, { recursive: true, force: true });
});

test('reports waiting on failed or unready health checks and recovers', async () => {
  const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-local-build-'));
  const runtime = {};
  const child = new EventEmitter(); child.kill = vi.fn();
  const spawn = vi.fn(() => child);
  const fetch = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'starting' }) }).mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'ready' }) });
  const env = { FORGEJO_URL: 'https://forge.example', FORGEJO_REGISTRY: 'forge.example', FORGEJO_PUBLISHER_USERNAME: 'builder', FORGEJO_PUBLISHER_PASSWORD: 'password' };
  const service = startLocalBuildRuntime({ dataPath, runtime, env, spawnImpl: spawn, fetchImpl: fetch });
  try {
    await vi.waitFor(() => expect(runtime.status).toEqual({ status: 'waiting', reason: 'Waiting for local Forge or the build service.' }));
    expect(runtime.publisherSecret).toBe('');
    await service.check();
    expect(runtime.status.status).toBe('waiting');
    await service.check();
    expect(runtime.status.status).toBe('ready');
    expect(spawn).toHaveBeenCalledOnce();
  } finally { service.stop(); fs.rmSync(dataPath, { recursive: true, force: true }); }
});

test('restarts an exited or failed child and stops checking after shutdown', async () => {
  const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-local-build-'));
  const runtime = {};
  const children = [];
  const spawn = vi.fn(() => { const child = new EventEmitter(); child.kill = vi.fn(); children.push(child); return child; });
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ status: 'ready' }) }));
  const env = { FORGEJO_URL: 'https://forge.example', FORGEJO_REGISTRY: 'forge.example', FORGEJO_PUBLISHER_USERNAME: 'builder', FORGEJO_API_TOKEN: 'token' };
  const service = startLocalBuildRuntime({ dataPath, runtime, env, spawnImpl: spawn, fetchImpl: fetch });
  try {
    await vi.waitFor(() => expect(runtime.status?.status).toBe('ready'));
    children[0].emit('exit', 1);
    expect(runtime.publisherSecret).toBe('');
    await service.check();
    expect(spawn).toHaveBeenCalledTimes(2);
    children[1].emit('error', new Error('spawn failed'));
    await service.check();
    expect(spawn).toHaveBeenCalledTimes(3);
    service.stop();
    await service.check();
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(children[2].kill).toHaveBeenCalledOnce();
  } finally { service.stop(); fs.rmSync(dataPath, { recursive: true, force: true }); }
});

test('does not overlap health checks', async () => {
  const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-local-build-'));
  const child = new EventEmitter(); child.kill = vi.fn();
  let finish;
  const fetch = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  const env = { FORGEJO_URL: 'https://forge.example', FORGEJO_REGISTRY: 'forge.example', FORGEJO_PUBLISHER_USERNAME: 'builder', FORGEJO_API_TOKEN: 'token' };
  const runtime = {};
  const service = startLocalBuildRuntime({ dataPath, runtime, env, spawnImpl: () => child, fetchImpl: fetch });
  try {
    await service.check();
    expect(fetch).toHaveBeenCalledOnce();
    finish({ ok: true, json: async () => ({ status: 'ready' }) });
    await vi.waitFor(() => expect(runtime.status?.status).toBe('ready'));
  } finally { service.stop(); fs.rmSync(dataPath, { recursive: true, force: true }); }
});
