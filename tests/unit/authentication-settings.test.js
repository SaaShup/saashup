const express = require('express');
const request = require('supertest');
const { registerAuthenticationSettingsRoutes } = require('../../api/authentication-settings');

test('authentication settings require an administrator and never expose secrets', async () => {
  const app = express();
  const authorization = { requireProtectedAdmin: (req, res, next) => req.get('x-admin') === 'yes' ? next() : res.sendStatus(403) };
  registerAuthenticationSettingsRoutes(app, { authorization, oidc: { enabled: true, issuerUrl: 'https://auth.example/realm', clientId: 'saashup', clientSecret: 'private-client', sessionSecret: 'private-session' } });
  await request(app).get('/admin/authentication-settings').expect(403);
  const response = await request(app).get('/admin/authentication-settings').set('x-admin', 'yes').expect(200);
  expect(response.body).toMatchObject({ OIDC_ENABLED: true, OIDC_ISSUER_URL: 'https://auth.example/realm', OIDC_CLIENT_SECRET: true, SESSION_SECRET: true });
  expect(JSON.stringify(response.body)).not.toContain('private-');
  expect(response.headers['cache-control']).toBe('no-store');
});

test('authentication settings report missing values and do not require configured secrets', async () => {
  const app = express();
  registerAuthenticationSettingsRoutes(app, { authorization: { requireProtectedAdmin: (_req, _res, next) => next() }, oidc: { enabled: false } });
  const response = await request(app).get('/admin/authentication-settings').expect(200);
  expect(response.body).toEqual({ OIDC_ENABLED: false, OIDC_ISSUER_URL: '', OIDC_CLIENT_ID: '', OIDC_CLIENT_SECRET: false, OIDC_REDIRECT_URI: '', OIDC_BEARER_AUDIENCE: '', SESSION_SECRET: false });
});
