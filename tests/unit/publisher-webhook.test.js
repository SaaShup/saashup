const { ensureProjectWebhook } = require('../../scripts/publisher-webhook.cjs');

const options = { name: 'demo', version: 'v1.0.0', username: 'publisher', token: 'secret', baseUrl: 'https://forge.example/forge', url: 'https://app.example/registry-webhook/prod/demo/secret?delay=5s' };

test('links the package and creates a five-second package webhook', async () => {
  const fetchImpl = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({}) }).mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: true, json: async () => [] }).mockResolvedValueOnce({ ok: true });
  await expect(ensureProjectWebhook({ ...options, fetchImpl })).resolves.toEqual({ configured: true });
  expect(fetchImpl.mock.calls[1][0]).toBe('https://forge.example/forge/api/v1/packages/publisher/container/demo/-/link/demo');
  const [url, request] = fetchImpl.mock.calls[3];
  expect(url).toBe('https://forge.example/forge/api/v1/repos/publisher/demo/hooks');
  expect(JSON.parse(request.body)).toEqual({ type: 'forgejo', config: { url: options.url, content_type: 'json' }, events: ['package'], active: true });
});

test('updates the existing matching hook and refuses failures', async () => {
  const fetchImpl = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ repository: { full_name: 'publisher/demo' } }) }).mockResolvedValueOnce({ ok: true, json: async () => [{ id: 8, config: { url: 'https://app.example/registry-webhook/prod/demo/old?delay=3s' } }] }).mockResolvedValueOnce({ ok: true });
  await ensureProjectWebhook({ ...options, fetchImpl });
  expect(fetchImpl.mock.calls[2][0]).toMatch(/hooks\/8$/);
  expect(fetchImpl.mock.calls[2][1].method).toBe('PATCH');
  await expect(ensureProjectWebhook({ ...options, fetchImpl: vi.fn().mockResolvedValue({ ok: false }) })).rejects.toThrow('package');
});
