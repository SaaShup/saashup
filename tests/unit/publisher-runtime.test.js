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
