const { latestStable, registryTags, assistantEnvironment } = require('../integration/start-stack.cjs');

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


test('loads the configured real AI settings without substituting a mock provider', () => {
  expect(assistantEnvironment({}, { OPENAI_API_KEY: 'test-key' })).toMatchObject({ INTEGRATION_OPENAI_API_KEY: 'test-key', INTEGRATION_ASSISTANT_AI_PROVIDER: 'openai', INTEGRATION_ASSISTANT_AI_MODEL: 'gpt-4.1-mini', INTEGRATION_OPENAI_BASE_URL: '' });
  expect(assistantEnvironment({ INTEGRATION_OPENAI_API_KEY: 'stale-key', INTEGRATION_ASSISTANT_AI_MODEL: 'model-choice' }, { OPENAI_API_KEY: 'test-key' })).toMatchObject({ INTEGRATION_OPENAI_API_KEY: 'test-key', INTEGRATION_ASSISTANT_AI_MODEL: 'model-choice' });
  expect(assistantEnvironment({ INTEGRATION_OPENAI_API_KEY: 'shell-key' }, {}).INTEGRATION_OPENAI_API_KEY).toBe('shell-key');
});


test('accepts the existing Anthropic integration key name', () => {
  expect(assistantEnvironment({}, { ANTROPIC_API_KEY: 'anthropic-test' }).INTEGRATION_ANTHROPIC_API_KEY).toBe('anthropic-test');
  expect(assistantEnvironment({}, { ANTHROPIC_API_KEY: 'preferred', ANTROPIC_API_KEY: 'old' }).INTEGRATION_ANTHROPIC_API_KEY).toBe('preferred');
});
