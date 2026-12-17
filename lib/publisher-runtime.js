const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function publisherSecret(dataPath) {
  fs.mkdirSync(dataPath, { recursive: true, mode: 0o700 });
  const file = path.join(dataPath, 'publisher-secret');
  try { fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const secret = fs.readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error('Invalid publisher secret.');
  return secret;
}

function startPublisherRuntime({ provisioner, runtime, secret, intervalMs = 30000 }) {
  let running = false;
  async function check() {
    if (running) return;
    running = true;
    try {
      const state = await provisioner.run();
      if (state.status === 'ready') Object.assign(runtime, { publisherSecret: secret, publisherUrl: state.url, publisherImagePrefix: state.imagePrefix });
      else runtime.publisherSecret = '';
      runtime.status = { status: state.status, reason: state.reason || '' };
    } catch {
      runtime.publisherSecret = '';
      runtime.status = { status: 'waiting', reason: 'Waiting for PaaShup or Forgejo.' };
    } finally { running = false; }
  }
  void check();
  const timer = setInterval(check, intervalMs);
  timer.unref();
  return { check, stop: () => clearInterval(timer) };
}
module.exports = { publisherSecret, startPublisherRuntime };
