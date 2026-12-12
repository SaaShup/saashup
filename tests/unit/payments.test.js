const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStripeSettings, registerPaymentSettingsRoutes } = require('../../api/payments');
const express = require('express');
const request = require('supertest');

describe('Stripe account settings', () => {
  test('verifies before storing and never returns the secret', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-settings-test-'));
    try {
      let accept = true;
      const calls = [];
      const fetchImpl = async (url, options) => {
        calls.push({ url, options });
        return accept ? { ok: true, json: async () => ({ id: 'acct_123' }) } : { ok: false, status: 401 };
      };
      const settings = createStripeSettings({ dataPath: dir, fetchImpl });
      expect(settings.status()).toEqual({ configured: false, mode: null, account_id: null });
      expect(await settings.save('sk_test_example123')).toEqual({ configured: true, mode: 'test', account_id: 'acct_123' });
      expect(calls[0].url).toBe('https://api.stripe.com/v1/account');
      expect(calls[0].options.headers.Authorization).toBe('Bearer sk_test_example123');
      expect(fs.statSync(path.join(dir, 'stripe-settings.json')).mode & 0o777).toBe(0o600);
      accept = false;
      await expect(settings.save('sk_live_bad123')).rejects.toThrow('Stripe rejected');
      expect(settings.read().secretKey).toBe('sk_test_example123');
      await expect(settings.save('bad')).rejects.toThrow('valid Stripe');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test('protects settings and returns no secret to an administrator', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-settings-test-'));
    try {
      const app = express();
      app.use(express.json());
      const authorization = { requireProtectedAdmin: (req, res, next) => req.get('x-test-admin') === 'yes' ? next() : res.sendStatus(403) };
      registerPaymentSettingsRoutes(app, { authorization, dataPath: dir, publicPath: dir, fetchImpl: async () => ({ ok: true, json: async () => ({ id: 'acct_123' }) }) });
      await request(app).get('/admin/payment-settings').expect(403);
      await request(app).post('/admin/payment-settings').send({ secret_key: 'sk_test_example123' }).expect(403);
      const saved = await request(app).post('/admin/payment-settings').set('x-test-admin', 'yes').send({ secret_key: 'sk_test_example123' }).expect(200);
      expect(saved.text).not.toContain('sk_test_example123');
      expect(saved.body).toEqual({ configured: true, mode: 'test', account_id: 'acct_123' });
      await request(app).post('/admin/payment-settings').set('x-test-admin', 'yes').set('Origin', 'https://attacker.example').send({ secret_key: 'sk_test_other123' }).expect(403);
      await request(app).post('/admin/payment-settings/test').send({}).expect(403);
      const verified = await request(app).post('/admin/payment-settings/test').set('x-test-admin', 'yes').send({}).expect(200);
      expect(verified.body).toEqual({ configured: true, mode: 'test', account_id: 'acct_123' });
      await request(app).post('/admin/payment-settings/test').set('x-test-admin', 'yes').send({ secret_key: 'sk_live_other123' }).expect(200);
      const status = await request(app).get('/admin/payment-settings').set('x-test-admin', 'yes').expect(200);
      expect(status.headers['cache-control']).toBe('no-store');
      expect(status.text).not.toContain('sk_test_example123');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test('handles invalid Stripe responses and connection failures without saving credentials', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-settings-test-'));
    try {
      let response = { ok: false, status: 500 };
      const settings = createStripeSettings({ dataPath: dir, fetchImpl: async () => { if (response instanceof Error) throw response; return response; } });
      await expect(settings.verify('sk_test_example123')).rejects.toMatchObject({ status: 502 });
      response = new Error('network');
      await expect(settings.save('sk_test_example123')).rejects.toThrow('Could not connect');
      response = { ok: true, json: async () => ({ id: 'invalid' }) };
      await expect(settings.save('rk_live_example123')).rejects.toThrow('invalid account response');
      expect(settings.status().configured).toBe(false);
      fs.writeFileSync(path.join(dir, 'stripe-settings.json'), 'invalid json');
      expect(() => settings.read()).toThrow();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test('validates payment settings requests and hides unexpected errors', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-settings-test-'));
    try {
      const app = express(); app.use(express.json());
      registerPaymentSettingsRoutes(app, { authorization: { requireProtectedAdmin: (_req, _res, next) => next() }, dataPath: dir, fetchImpl: async () => { throw new Error('private failure'); } });
      await request(app).get('/admin/payments').expect(302).expect('Location', '/admin?action=payments');
      for (const endpoint of ['/admin/payment-settings', '/admin/payment-settings/test']) {
        await request(app).post(endpoint).type('text').send('invalid').expect(415);
        await request(app).post(endpoint).set('Origin', 'invalid').send({}).expect(403);
        await request(app).post(endpoint).set('Origin', 'https://other.example').send({}).expect(403);
      }
      await request(app).post('/admin/payment-settings/test').send({}).expect(400);
      await request(app).post('/admin/payment-settings').send({ secret_key: 'sk_test_123' }).expect(502);
      fs.writeFileSync(path.join(dir, 'stripe-settings.json'), 'invalid json');
      await request(app).get('/admin/payment-settings').expect(500);
      const badTest = await request(app).post('/admin/payment-settings/test').send({}).expect(500);
      expect(badTest.text).not.toContain('private');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test('a malformed Stripe response cannot overwrite a previously verified account', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-settings-test-'));
    try {
      let malformed = false;
      const settings = createStripeSettings({ dataPath: dir, fetchImpl: async () => ({
        ok: true, json: async () => { if (malformed) throw new Error('invalid JSON'); return { id: 'acct_original' }; },
      }) });
      await settings.save('sk_test_original');
      malformed = true;
      await expect(settings.save('sk_live_replacement')).rejects.toThrow('invalid JSON');
      expect(settings.read()).toEqual({ secretKey: 'sk_test_original', mode: 'test', accountId: 'acct_original' });
      expect(settings.status()).toEqual({ configured: true, mode: 'test', account_id: 'acct_original' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test('validates keys locally and safely reports restricted-key permission failures', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-settings-test-'));
    try {
      const fetchImpl = vi.fn(async () => ({ ok: false, status: 403 }));
      const settings = createStripeSettings({ dataPath: dir, fetchImpl });
      for (const key of ['', 'pk_test_public', 'sk_unknown_secret', `sk_test_${'a'.repeat(256)}`]) {
        await expect(settings.verify(key)).rejects.toMatchObject({ status: 400 });
      }
      expect(fetchImpl).not.toHaveBeenCalled();
      await expect(settings.verify('rk_live_restricted123')).rejects.toMatchObject({ status: 400, message: expect.stringContaining('permissions') });
      expect(settings.status()).toEqual({ configured: false, mode: null, account_id: null });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test('reports filesystem errors when cleaning up a verified Stripe settings write', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-settings-cleanup-'));
    const originalUnlink = fs.unlinkSync;
    try {
      const settings = createStripeSettings({ dataPath: dir, fetchImpl: async () => ({ ok: true, json: async () => ({ id: 'acct_123' }) }) });
      vi.spyOn(fs, 'unlinkSync').mockImplementation((filename, ...args) => {
        if (String(filename).includes('.stripe-settings-')) throw Object.assign(new Error('cleanup denied'), { code: 'EACCES' });
        return originalUnlink(filename, ...args);
      });
      await expect(settings.save('sk_test_example123')).rejects.toMatchObject({ code: 'EACCES' });
      expect(settings.status()).toEqual({ configured: true, mode: 'test', account_id: 'acct_123' });
    } finally { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test('does not treat non-object settings file contents as a configured account', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-settings-shape-'));
    try {
      const settings = createStripeSettings({ dataPath: dir });
      for (const value of [null, 'not-settings', 5]) {
        fs.writeFileSync(path.join(dir, 'stripe-settings.json'), JSON.stringify(value));
        expect(settings.status()).toEqual({ configured: false, mode: null, account_id: null });
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test('Stripe admin routes distinguish validation errors from unexpected provider failures', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-settings-errors-'));
    try {
      const app = express(); app.use(express.json());
      registerPaymentSettingsRoutes(app, {
        authorization: { requireProtectedAdmin: (_req, _res, next) => next() }, dataPath: dir,
        fetchImpl: async () => ({ ok: true, json: async () => { throw new Error('private upstream content'); } }),
      });
      const invalid = await request(app).post('/admin/payment-settings/test').send({ secret_key: 'pk_test_public' }).expect(400);
      expect(invalid.body.detail).toContain('valid Stripe');
      const failedSave = await request(app).post('/admin/payment-settings').send({ secret_key: 'sk_test_123' }).expect(500);
      expect(failedSave.body.detail).toBe('Unable to save payment settings.');
      expect(failedSave.text).not.toContain('private upstream content');
      expect(fs.existsSync(path.join(dir, 'stripe-settings.json'))).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
