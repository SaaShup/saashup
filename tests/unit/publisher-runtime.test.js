const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { publisherSecret, startPublisherRuntime } = require('../../lib/publisher-runtime');

test('persists a private publisher secret across restarts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-runtime-'));
  try {
    const secret = publisherSecret(dir);
    expect(secret).toMatch(/^[a-f0-9]{64}$/);
    expect(publisherSecret(dir)).toBe(secret);
    expect(fs.statSync(path.join(dir, 'publisher-secret')).mode & 0o777).toBe(0o600);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('retries and only publishes connection settings when the service is ready', async () => {
  vi.useFakeTimers();
  const runtime = {};
  const provisioner = { run: vi.fn().mockResolvedValueOnce({ status: 'waiting', reason: 'Waiting for PaaShup.' }).mockResolvedValueOnce({ status: 'ready', url: 'http://publisher:18888', imagePrefix: 'forge/builder' }).mockRejectedValueOnce(new Error('offline')) };
  const job = startPublisherRuntime({ provisioner, runtime, secret: 'private', intervalMs: 100 });
  try {
    await Promise.resolve();
    await Promise.resolve();
    expect(runtime.status).toMatchObject({ status: 'waiting' });
    await vi.advanceTimersByTimeAsync(100);
    expect(runtime).toMatchObject({ publisherSecret: 'private', publisherUrl: 'http://publisher:18888', publisherImagePrefix: 'forge/builder', status: { status: 'ready' } });
    await vi.advanceTimersByTimeAsync(100);
    expect(runtime).toMatchObject({ publisherSecret: '', status: { status: 'waiting' } });
  } finally { job.stop(); vi.useRealTimers(); }
});
