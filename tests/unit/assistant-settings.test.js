const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAssistantSettings } = require('../../api/assistant-settings');

describe('assistant settings', () => {
  test('invalid settings do not replace saved credentials or configuration', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-settings-'));
    try {
      const store = createAssistantSettings({ dataPath: dir, env: {} });
      store.save({ ASSISTANT_AI_PROVIDER: 'openai', OPENAI_API_KEY: 'saved-secret' });
      for (const changes of [
        { ASSISTANT_AI_PROVIDER: 'unknown', OPENAI_API_KEY: 'replacement' },
        { ASSISTANT_OPENAI_BASE_URL: 'https://user:password@example.test' },
        { ASSISTANT_OPENAI_BASE_URL: 'file:///etc/passwd' },
        { ASSISTANT_DAILY_REQUEST_LIMIT: '0' },
        { ASSISTANT_MAX_OUTPUT_TOKENS: '8193' },
      ]) expect(() => store.save(changes)).toThrow();
      expect(store.effective()).toMatchObject({ ASSISTANT_AI_PROVIDER: 'openai', OPENAI_API_KEY: 'saved-secret' });
      expect(JSON.stringify(store.status())).not.toContain('saved-secret');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test('persist overrides without returning keys, preserving environment defaults and existing keys', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-settings-'));
    try {
      const store = createAssistantSettings({ dataPath: dir, env: { OPENAI_API_KEY: 'env-secret', ASSISTANT_AI_PROVIDER: 'openai', ASSISTANT_AI_MODEL: 'old' } });
      expect(store.status().OPENAI_API_KEY).toBe(true);
      store.save({ ASSISTANT_AI_MODEL: 'new', OPENAI_API_KEY: 'new-secret', ASSISTANT_DAILY_REQUEST_LIMIT: '5' });
      store.save({ OPENAI_API_KEY: '' });
      const reloaded = createAssistantSettings({ dataPath: dir, env: { ASSISTANT_AI_PROVIDER: 'openai' } });
      expect(reloaded.effective().OPENAI_API_KEY).toBe('new-secret');
      expect(reloaded.status()).toMatchObject({ ASSISTANT_AI_MODEL: 'new', OPENAI_API_KEY: true, ASSISTANT_DAILY_REQUEST_LIMIT: '5' });
      expect(JSON.stringify(reloaded.status())).not.toContain('secret');
      expect(fs.statSync(path.join(dir, 'assistant-settings.json')).mode & 0o777).toBe(0o600);
      expect(() => store.save({ ASSISTANT_MAX_OUTPUT_TOKENS: '9000' })).toThrow();
      expect(() => store.save({ BAD_SETTING: 'x' })).toThrow();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test('validates input types and URLs while allowing valid provider settings', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-settings-'));
    try {
      const store = createAssistantSettings({ dataPath: dir, env: {} });
      for (const invalid of [null, [], 'invalid', { ASSISTANT_AI_MODEL: 12 }, { ASSISTANT_AI_MODEL: 'x'.repeat(2049) }, { ASSISTANT_OPENAI_BASE_URL: 'not a URL' }, { ASSISTANT_DAILY_REQUEST_LIMIT: '100001' }]) expect(() => store.save(invalid)).toThrow();
      store.save({ ASSISTANT_AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'key', ASSISTANT_OPENAI_BASE_URL: 'https://proxy.example/v1', ASSISTANT_MAX_OUTPUT_TOKENS: '8192' });
      expect(store.status()).toMatchObject({ ASSISTANT_AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: true, ASSISTANT_OPENAI_BASE_URL: 'https://proxy.example/v1' });
      store.save({ ASSISTANT_AI_PROVIDER: '', ASSISTANT_OPENAI_BASE_URL: '' });
      expect(store.status()).toMatchObject({ ASSISTANT_AI_PROVIDER: '', ASSISTANT_OPENAI_BASE_URL: '' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test('reports corrupt stored settings instead of silently resetting them', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-settings-'));
    try {
      fs.writeFileSync(path.join(dir, 'assistant-settings.json'), '{invalid');
      const store = createAssistantSettings({ dataPath: dir, env: {} });
      expect(() => store.status()).toThrow();
      expect(() => store.save({ ASSISTANT_AI_PROVIDER: 'openai' })).toThrow();
      expect(fs.readFileSync(path.join(dir, 'assistant-settings.json'), 'utf8')).toBe('{invalid');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test('does not silently ignore unexpected temporary-file cleanup failures', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-settings-'));
    const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation(() => { throw Object.assign(new Error('cleanup denied'), { code: 'EACCES' }); });
    try {
      const store = createAssistantSettings({ dataPath: dir, env: {} });
      expect(() => store.save({ ASSISTANT_AI_PROVIDER: 'openai' })).toThrow('cleanup denied');
      expect(store.status().ASSISTANT_AI_PROVIDER).toBe('openai');
    } finally { unlink.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

test('settings routes require an admin and a same-origin JSON request', async () => {
  const express = require('express');
  const request = require('supertest');
  const { registerAssistantSettingsRoutes } = require('../../api/assistant-settings');
  const app = express();
  app.use(express.json());
  const settings = { status: () => ({ OPENAI_API_KEY: true }), save: () => ({ OPENAI_API_KEY: true }) };
  registerAssistantSettingsRoutes(app, { authorization: { requireProtectedAdmin: (req, res, next) => req.get('x-admin') === 'yes' ? next() : res.sendStatus(403) }, settings, publicBaseUrl: 'https://saashup.example' });
  await request(app).get('/admin/assistant-settings').expect(403);
  await request(app).get('/admin/assistant-settings').set('x-admin', 'yes').expect(200, { OPENAI_API_KEY: true });
  await request(app).post('/admin/assistant-settings').set('x-admin', 'yes').type('text').send('invalid').expect(415);
  await request(app).post('/admin/assistant-settings').set('x-admin', 'yes').set('Origin', 'https://evil.example').send({}).expect(403);
  await request(app).post('/admin/assistant-settings').set('x-admin', 'yes').set('Origin', 'https://saashup.example').set('Sec-Fetch-Site', 'same-origin').send({}).expect(200);
});

test('settings routes report storage and validation failures', async () => {
  const express = require('express'); const request = require('supertest');
  const { registerAssistantSettingsRoutes } = require('../../api/assistant-settings');
  const app = express(); app.use(express.json());
  registerAssistantSettingsRoutes(app, { authorization: { requireProtectedAdmin: (_req, _res, next) => next() }, publicBaseUrl: 'https://saashup.example', settings: { status: () => { throw new Error('private storage error'); }, save: () => { throw new Error('Invalid setting value.'); } } });
  const get = await request(app).get('/admin/assistant-settings').expect(500);
  expect(get.body.detail).toBe('Unable to read settings.');
  await request(app).post('/admin/assistant-settings').set('Origin', 'https://saashup.example').set('Sec-Fetch-Site', 'same-origin').send({}).expect(400, { detail: 'Invalid setting value.' });
});
