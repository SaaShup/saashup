const { test, expect } = require('@playwright/test');
const { fork } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPaymentGuard } = require('../../lib/payment-guard');

const identity = { issuer: 'https://identity.test', subject: 'buyer', email: 'buyer@example.test' };

test('card removal and instance creation cannot hold the same buyer lock in separate processes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-payment-integration-'));
  const child = fork(path.join(__dirname, 'payment-lock-helper.cjs'), [dir], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  try {
    await new Promise((resolve, reject) => {
      child.once('message', message => message === 'locked' ? resolve() : reject(new Error('Child could not acquire payment lock')));
      child.once('error', reject);
      child.once('exit', code => reject(new Error(`Payment lock helper exited early: ${code}`)));
    });
    const guard = createPaymentGuard(dir);
    expect(() => guard.acquire(identity, 'create-instance')).toThrow('in progress');
    const exited = new Promise((resolve, reject) => { child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Payment lock helper failed: ${code}`))); });
    child.send('release');
    await exited;
    const release = guard.acquire(identity, 'create-instance');
    expect(() => guard.acquire(identity, 'remove-card')).toThrow('in progress');
    release();
  } finally {
    if (child.exitCode === null) child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
