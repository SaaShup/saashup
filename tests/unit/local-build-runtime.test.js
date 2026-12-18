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
