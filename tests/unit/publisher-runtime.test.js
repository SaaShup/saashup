const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { publisherSecret } = require('../../lib/publisher-runtime');

test('persists a private publisher secret across restarts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-runtime-'));
  try {
    const secret = publisherSecret(dir);
    expect(secret).toMatch(/^[a-f0-9]{64}$/);
    expect(publisherSecret(dir)).toBe(secret);
    expect(fs.statSync(path.join(dir, 'publisher-secret')).mode & 0o777).toBe(0o600);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('rejects invalid persisted secrets instead of silently replacing them', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-invalid-'));
  try {
    fs.writeFileSync(path.join(dir, 'publisher-secret'), 'not-a-valid-secret');
    expect(() => publisherSecret(dir)).toThrow('Invalid publisher secret.');
    expect(fs.readFileSync(path.join(dir, 'publisher-secret'), 'utf8')).toBe('not-a-valid-secret');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('propagates filesystem errors when creating the secret', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-error-'));
  const error = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw error; });
  try { expect(() => publisherSecret(dir)).toThrow(error); }
  finally { write.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }); }
});
