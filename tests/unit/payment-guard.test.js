const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPaymentGuard } = require('../../lib/payment-guard');
const identity = { issuer: 'https://id.test', subject: 'buyer', email: 'buyer@example.test' };
test('guard blocks a second process and survives recreation until released', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payment-guard-'));
  try {
    const first = createPaymentGuard(dir);
    const release = first.acquire(identity, 'create-instance');
    const afterRestart = createPaymentGuard(dir);
    expect(() => afterRestart.acquire({ ...identity, email: 'changed@example.test' }, 'remove-card')).toThrow('in progress');
    release();
    const releaseRemoval = afterRestart.acquire(identity, 'remove-card');
    expect(() => first.acquire(identity, 'create-instance')).toThrow('in progress');
    releaseRemoval();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('requires a stable identity and makes release idempotent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payment-guard-'));
  try {
    const guard = createPaymentGuard(dir);
    expect(guard.identityKey(null)).toBe('');
    expect(() => guard.acquire({ issuer: 'issuer' }, 'remove-card')).toThrow('verified sign-in');
    const release = guard.acquire(identity, 'remove-card');
    const key = guard.identityKey(identity);
    const operation = JSON.parse(fs.readFileSync(path.join(dir, 'payment-locks', key, 'operation.json'), 'utf8'));
    expect(operation).toMatchObject({ purpose: 'remove-card' });
    release(); release();
    expect(fs.existsSync(path.join(dir, 'payment-locks', key))).toBe(false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a failed lock metadata write leaves the guard in place', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payment-guard-write-'));
  const original = fs.writeFileSync;
  try {
    const guard = createPaymentGuard(dir);
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation((filename, ...args) => {
      if (String(filename).endsWith('operation.json')) throw new Error('disk error');
      return original(filename, ...args);
    });
    expect(() => guard.acquire(identity, 'remove-card')).toThrow('disk error');
    spy.mockRestore();
    expect(() => guard.acquire(identity, 'create-instance')).toThrow('in progress');
  } finally { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('payment coordination reports unexpected filesystem errors', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payment-guard-permissions-')); const original = fs.mkdirSync;
  try {
    const guard = createPaymentGuard(dir);
    vi.spyOn(fs, 'mkdirSync').mockImplementation((name, ...args) => {
      if (String(name).endsWith(guard.identityKey(identity))) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return original(name, ...args);
    });
    expect(() => guard.acquire(identity, 'create-instance')).toThrow('permission denied');
  } finally { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('different issuer and subject pairs do not block unrelated buyers', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payment-guard-isolation-'));
  try {
    const guard = createPaymentGuard(dir);
    const differentIssuer = { ...identity, issuer: 'https://other-id.test' };
    const differentSubject = { ...identity, subject: 'another-buyer' };
    const releases = [identity, differentIssuer, differentSubject].map(user => guard.acquire(user, 'remove-card'));
    expect(new Set([identity, differentIssuer, differentSubject].map(guard.identityKey)).size).toBe(3);
    releases.forEach(release => release());
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
