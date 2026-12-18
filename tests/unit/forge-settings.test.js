const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const { createForgeSettings, registerForgeSettingsRoutes } = require('../../api/forge-settings');

test('persists Forge settings securely without returning the token', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-settings-'));
  try {
    const settings = createForgeSettings({ dataPath: dir, env: { FORGEJO_API_TOKEN: 'env-token', FORGEJO_URL: 'https://old.example/forge' } });
    const saved = settings.save({ FORGEJO_URL: 'https://example.test/forge/', FORGEJO_REGISTRY: 'example.test', FORGEJO_PUBLISHER_USERNAME: 'builder', FORGEJO_API_TOKEN: 'private-token' });
    expect(saved).toMatchObject({ FORGEJO_URL: 'https://example.test/forge/', FORGEJO_API_TOKEN: true });
    expect(JSON.stringify(saved)).not.toContain('private-token');
    expect(fs.statSync(path.join(dir, 'forge-settings.json')).mode & 0o777).toBe(0o600);
    expect(createForgeSettings({ dataPath: dir, env: {} }).effective().FORGEJO_API_TOKEN).toBe('private-token');
    settings.save({ FORGEJO_API_TOKEN: '' });
    expect(settings.effective().FORGEJO_API_TOKEN).toBe('private-token');
    for (const input of [{ FORGEJO_URL: 'https://user:secret@example.test' }, { FORGEJO_REGISTRY: 'example.test/path' }, { FORGEJO_PUBLISHER_USERNAME: 'bad/name' }, { UNKNOWN: 'x' }]) expect(() => settings.save(input)).toThrow();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('only administrators can read or change Forge settings and writes require same origin', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-settings-'));
  try {
    const app = express(); app.use(express.json());
    const settings = createForgeSettings({ dataPath: dir, env: {} });
    const authorization = { requireProtectedAdmin: (req, res, next) => req.get('x-admin') === 'yes' ? next() : res.sendStatus(403) };
    registerForgeSettingsRoutes(app, { authorization, settings, publicBaseUrl: 'https://app.example' });
    await request(app).get('/admin/forge-settings').expect(403);
    await request(app).post('/admin/forge-settings').send({ FORGEJO_API_TOKEN: 'private' }).expect(403);
    await request(app).post('/admin/forge-settings').set('x-admin', 'yes').send({ FORGEJO_API_TOKEN: 'private' }).expect(403);
    const response = await request(app).post('/admin/forge-settings').set('x-admin', 'yes').set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').send({ FORGEJO_API_TOKEN: 'private' }).expect(200);
    expect(response.body.FORGEJO_API_TOKEN).toBe(true);
    expect(JSON.stringify(response.body)).not.toContain('private');
    expect(response.headers['cache-control']).toBe('no-store');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
