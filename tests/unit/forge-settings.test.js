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

test('validates Forge settings and rejects malformed persisted data', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-validation-'));
  try {
    const settings = createForgeSettings({ dataPath: dir });
    for (const input of [null, [], 'invalid', { FORGEJO_URL: 42 }, { FORGEJO_API_TOKEN: 'x'.repeat(2049) }, { FORGEJO_URL: 'not-a-url' }, { FORGEJO_URL: 'ftp://example.test' }, { FORGEJO_URL: 'https://example.test/?token=secret' }, { FORGEJO_URL: 'https://example.test/#fragment' }]) {
      expect(() => settings.save(input)).toThrow(expect.objectContaining({ status: 400 }));
    }
    fs.writeFileSync(path.join(dir, 'forge-settings.json'), '{invalid');
    expect(() => settings.status()).toThrow(SyntaxError);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('cleans up temporary files after write or rename failures and reports cleanup errors', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-storage-'));
  const settings = createForgeSettings({ dataPath: dir, env: {} });
  try {
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('rename failed'); });
    try { expect(() => settings.save({ FORGEJO_URL: 'https://example.test' })).toThrow('rename failed'); }
    finally { rename.mockRestore(); }
    expect(fs.readdirSync(dir)).toEqual([]);
    const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation(() => { throw Object.assign(new Error('cleanup failed'), { code: 'EACCES' }); });
    try { expect(() => settings.save({ FORGEJO_URL: 'https://example.test' })).toThrow('cleanup failed'); }
    finally { unlink.mockRestore(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Forge API validates content type and origin and hides storage error details', async () => {
  const app = express(); app.use(express.json());
  const settings = { status: vi.fn(), save: vi.fn() };
  registerForgeSettingsRoutes(app, { authorization: { requireProtectedAdmin: (_req, _res, next) => next() }, settings, publicBaseUrl: 'https://app.example' });
  settings.status.mockImplementationOnce(() => { throw new Error('private read error'); });
  const read = await request(app).get('/admin/forge-settings').expect(500);
  expect(read.body).toEqual({ detail: 'Unable to read Forge settings.' });
  expect(read.headers['cache-control']).toBe('no-store');
  await request(app).post('/admin/forge-settings').type('text').send('invalid').expect(415);
  await request(app).post('/admin/forge-settings').set('Origin', 'https://app.example').send({}).expect(403);
  await request(app).post('/admin/forge-settings').set('Origin', 'https://wrong.example').set('Sec-Fetch-Site', 'same-origin').send({}).expect(403);
  settings.save.mockImplementationOnce(() => { throw Object.assign(new Error('invalid field'), { status: 400 }); });
  const invalid = await request(app).post('/admin/forge-settings').set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').send({}).expect(400);
  expect(invalid.body.detail).toBe('invalid field');
  settings.save.mockImplementationOnce(() => { throw new Error('private write error'); });
  const failed = await request(app).post('/admin/forge-settings').set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').send({}).expect(500);
  expect(failed.body.detail).toBe('Unable to save Forge settings.');
});

test('Forge writes are rejected if the public origin is not configured', async () => {
  const app = express(); app.use(express.json());
  registerForgeSettingsRoutes(app, { authorization: { requireProtectedAdmin: (_req, _res, next) => next() }, settings: { status: () => ({}), save: vi.fn() } });
  await request(app).post('/admin/forge-settings').set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').send({}).expect(403);
});
