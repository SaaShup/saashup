const { NetBoxClient, setNetBoxFetchForTests } = require('../../lib/netbox');

afterEach(() => setNetBoxFetchForTests());

test('NetBox pagination cannot send credentials to a different origin', async () => {
  const fetchMock = vi.fn().mockResolvedValue({ status: 200, text: async () => JSON.stringify({ results: [{ id: 1 }], next: 'https://attacker.example/api/next' }) });
  setNetBoxFetchForTests(fetchMock);
  const client = new NetBoxClient({ netbox: 'https://trusted.example', token: 'fixture-token' });
  await expect(client.list('/api/items/')).rejects.toThrow('configured origin');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0][1].redirect).toBe('error');
});
