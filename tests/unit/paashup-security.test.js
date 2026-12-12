const { PaaShupClient, setPaaShupFetchForTests } = require('../../lib/paashup');

afterEach(() => setPaaShupFetchForTests());

test('PaaShup pagination cannot send credentials to a different origin', async () => {
  const fetchMock = vi.fn().mockResolvedValue({ status: 200, text: async () => JSON.stringify({ results: [{ id: 1 }], next: 'https://attacker.example/api/next' }) });
  setPaaShupFetchForTests(fetchMock);
  const client = new PaaShupClient({ netbox: 'https://trusted.example', token: 'fixture-token' });
  await expect(client.list('/api/items/')).rejects.toThrow('configured origin');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0][1].redirect).toBe('error');
});

test('PaaShup rejects protocol downgrades and foreign ports before sending credentials', async () => {
  const fetchMock = vi.fn();
  setPaaShupFetchForTests(fetchMock);
  const client = new PaaShupClient({ netbox: 'https://trusted.example', token: 'fixture-token' });
  for (const url of ['http://trusted.example/api/items/', 'https://trusted.example:8443/api/items/', 'https://attacker.example/api/items/']) {
    await expect(client.request('GET', url)).rejects.toMatchObject({ statusCode: 502 });
  }
  expect(fetchMock).not.toHaveBeenCalled();
});

test('PaaShup same-origin pagination preserves credentials without duplicating the first query', async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce({ status: 200, text: async () => JSON.stringify({ results: [{ id: 1 }], next: 'https://trusted.example/api/items/?page=2' }) })
    .mockResolvedValueOnce({ status: 200, text: async () => JSON.stringify({ results: [{ id: 2 }], next: null }) });
  setPaaShupFetchForTests(fetchMock);
  const client = new PaaShupClient({ netbox: 'https://trusted.example', token: 'fixture-token' });
  expect(await client.list('/api/items/', { name: 'first page' })).toEqual([{ id: 1 }, { id: 2 }]);
  expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get('name')).toBe('first page');
  expect(new URL(String(fetchMock.mock.calls[1][0])).searchParams.toString()).toBe('page=2');
  expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe('Token fixture-token');
});
