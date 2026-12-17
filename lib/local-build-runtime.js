const { spawn } = require('node:child_process');
const path = require('node:path');
const { publisherSecret } = require('./publisher-runtime');

// The build helper runs on loopback in the SaaShup container, not as a Docker container.
function startLocalBuildRuntime({ dataPath, runtime, env = process.env, spawnImpl = spawn, fetchImpl = fetch, intervalMs = 10000 }) {
  const secret = publisherSecret(dataPath);
  const registry = String(env.FORGEJO_REGISTRY || '').trim();
  const username = String(env.FORGEJO_PUBLISHER_USERNAME || '').trim();
  if (!registry || !username || !env.FORGEJO_URL || !(env.FORGEJO_API_TOKEN || env.FORGEJO_PUBLISHER_PASSWORD)) {
    runtime.status = { status: 'waiting', reason: 'Waiting for local Forge credentials.' };
    return { stop() {} };
  }
  let child, stopped = false, checking = false;
  function launch() {
    if (stopped || child) return;
    child = spawnImpl(process.execPath, [path.join(__dirname, '../scripts/integration-publisher.cjs')], {
      env: { ...env, DATAPATH: dataPath, PUBLISHER_SHARED_SECRET: secret, PUBLISHER_BIND_ADDRESS: '127.0.0.1' }, stdio: 'ignore',
    });
    child.on('error', () => { child = null; });
    child.on('exit', () => { child = null; runtime.publisherSecret = ''; });
  }
  async function check() {
    if (checking || stopped) return;
    checking = true;
    try {
      launch();
      const response = await fetchImpl('http://127.0.0.1:18888/health', { headers: { authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(5000) });
      if (!response.ok || (await response.json()).status !== 'ready') throw new Error('not ready');
      Object.assign(runtime, { publisherSecret: secret, publisherUrl: 'http://127.0.0.1:18888', publisherImagePrefix: `${registry}/${username}`, status: { status: 'ready', reason: '' } });
    } catch { runtime.publisherSecret = ''; runtime.status = { status: 'waiting', reason: 'Waiting for local Forge or the build service.' }; }
    finally { checking = false; }
  }
  launch();
  void check();
  const timer = setInterval(check, intervalMs);
  timer.unref();
  return { check, stop() { stopped = true; clearInterval(timer); child?.kill(); } };
}
module.exports = { startLocalBuildRuntime };
