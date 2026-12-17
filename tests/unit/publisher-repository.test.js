const { ensureRepository } = require('../../scripts/publisher-repository.cjs');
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
