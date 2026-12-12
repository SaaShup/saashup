const waitForAuth = require('../integration/wait-for-auth');

test('integration setup waits until SaaShup can redirect to Keycloak', async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn()
    .mockRejectedValueOnce(new Error('connection refused'))
    .mockResolvedValueOnce({ status: 500, headers: new Headers() })
    .mockResolvedValueOnce({ status: 302, headers: new Headers({ location: 'http://localhost:8083/realms/integration-realm/protocol/openid-connect/auth' }) });
  vi.stubGlobal('fetch', fetchMock);
  try {
    const ready = waitForAuth({ projects: [{ use: { baseURL: 'http://127.0.0.1:3000' } }] });
    await vi.runAllTimersAsync();
    await expect(ready).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[0][0])).toBe('http://127.0.0.1:3000/login');
    expect(fetchMock.mock.calls[0][1].redirect).toBe('manual');
  } finally { vi.unstubAllGlobals(); vi.useRealTimers(); }
});
