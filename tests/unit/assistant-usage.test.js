const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAssistantUsage } = require('../../lib/assistant-usage');

test('daily limits persist across store instances and reset on a new UTC day', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-usage-'));
  let date = new Date('2026-01-02T23:59:00Z');
  const a = createAssistantUsage({ dataPath: dir, now: () => date });
  const b = createAssistantUsage({ dataPath: dir, now: () => date });
  try {
    expect(a.status('Alice@example.com', 2)).toMatchObject({ used: 0, limit: 2, remaining: 2 });
    expect(a.consume('Alice@example.com', 2).allowed).toBe(true);
    expect(b.status('alice@example.com', 2)).toMatchObject({ used: 1, remaining: 1 });
    expect(b.consume('alice@example.com', 2).allowed).toBe(true);
    expect(a.consume('alice@example.com', 2).allowed).toBe(false);
    expect(a.consume('other@example.com', 2).allowed).toBe(true);
    date = new Date('2026-01-03T00:00:00Z');
    expect(b.status('alice@example.com', 2)).toMatchObject({ used: 0, remaining: 2 });
    expect(b.consume('alice@example.com', 2).allowed).toBe(true);
    expect(fs.statSync(path.join(dir, 'assistant-usage.sqlite')).mode & 0o777).toBe(0o600);
  } finally { a.close(); b.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
