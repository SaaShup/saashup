const { latestStable, registryTags } = require('../integration/start-stack.cjs');

test('selects the highest stable semantic version instead of latest or prereleases', () => {
  expect(latestStable(['latest', 'v3.9.0', 'v3.10.0', 'v4.0.0-rc.1', 'v3.9', '3.10.0'])).toBe('v3.10.0');
  expect(latestStable(['2.9.0', '2.10.0', '2.99.0-rc.1'])).toBe('2.10.0');
  expect(() => latestStable(['latest', 'v1.0.0-beta'])).toThrow('No stable');
});

test('collects paginated tags from the requested registry', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url.includes('/token?')) return { ok: true, json: async () => ({ token: 'test-token' }) };
    const second = url.includes('last=first');
    return { ok: true, json: async () => ({ tags: second ? ['v2.0.0'] : ['v1.0.0'] }), headers: { get: () => second ? null : '</v2/saashup/agent/tags/list?n=100&last=first>; rel="next"' } };
  };
  const tags = await registryTags({ registry: 'ghcr.io', repository: 'saashup/agent' }, fetchImpl);
  expect(tags).toEqual(['v1.0.0', 'v2.0.0']);
  expect(calls[1].options.headers.Authorization).toBe('Bearer test-token');
});
