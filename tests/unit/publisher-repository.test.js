const { ensureRepository, archiveRepository } = require('../../scripts/publisher-repository.cjs');
const json = (status, data) => ({ status, json: async () => data });

test('creates a private repository and disables Actions before reporting success', async () => {
  const fetchImpl = vi.fn().mockResolvedValueOnce(json(404, {})).mockResolvedValueOnce(json(201, { private: true, has_actions: true })).mockResolvedValueOnce(json(200, { private: true, has_actions: false }));
  await expect(ensureRepository({ name: 'my-app', token: 'secret', fetchImpl })).resolves.toEqual({ name: 'my-app', created: true });
  expect(JSON.parse(fetchImpl.mock.calls[1][1].body)).toMatchObject({ name: 'my-app', private: true, auto_init: false });
  expect(JSON.parse(fetchImpl.mock.calls[2][1].body)).toEqual({ has_actions: false });
});
test('reuses only writable private repositories with Actions disabled', async () => {
  const fetchImpl = vi.fn().mockResolvedValue(json(200, { private: true, has_actions: false, permissions: { push: true } }));
  await expect(ensureRepository({ name: 'my-app', token: 'secret', fetchImpl })).resolves.toEqual({ name: 'my-app', created: false });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  for (const repo of [{ private: false, has_actions: false }, { private: true, has_actions: true }, { private: true, has_actions: false, permissions: { push: false } }]) {
    await expect(ensureRepository({ name: 'my-app', token: 'secret', fetchImpl: vi.fn().mockResolvedValue(json(200, repo)) })).rejects.toMatchObject({ status: 409 });
  }
  await expect(ensureRepository({ name: '../bad', token: 'secret', fetchImpl })).rejects.toMatchObject({ status: 400 });
});
test('handles a concurrent create by checking the existing repository', async () => {
  const fetchImpl = vi.fn().mockResolvedValueOnce(json(404, {})).mockResolvedValueOnce(json(409, {})).mockResolvedValueOnce(json(200, { private: true, has_actions: false }));
  await expect(ensureRepository({ name: 'my-app', token: 'secret', fetchImpl })).resolves.toEqual({ name: 'my-app', created: false });
});
test('renames and archives the matching private repository', async () => {
  const fetchImpl = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ private: true, permissions: { admin: true } }) }).mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: true });
  await expect(archiveRepository({ name: 'my-app', token: 'secret', fetchImpl, now: new Date('2026-12-17T14:30:00Z') })).resolves.toEqual({ status: 'archived', name: 'my-app_20261217T143000Z' });
  expect(JSON.parse(fetchImpl.mock.calls[1][1].body)).toEqual({ name: 'my-app_20261217T143000Z' });
  expect(fetchImpl.mock.calls[2][0]).toContain('/integration-publisher/my-app_20261217T143000Z');
  expect(JSON.parse(fetchImpl.mock.calls[2][1].body)).toEqual({ archived: true });
});
test('reports missing and partially archived repositories without claiming success', async () => {
  await expect(archiveRepository({ name: 'my-app', token: 'secret', fetchImpl: vi.fn().mockResolvedValue({ status: 404 }) })).resolves.toEqual({ status: 'not_found' });
  const fetchImpl = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ private: true }) }).mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false });
  await expect(archiveRepository({ name: 'my-app', token: 'secret', fetchImpl, now: new Date('2026-12-17T14:30:00Z') })).resolves.toEqual({ status: 'rename_only', name: 'my-app_20261217T143000Z' });
  await expect(archiveRepository({ name: '../other', token: 'secret' })).rejects.toMatchObject({ status: 400 });
});
