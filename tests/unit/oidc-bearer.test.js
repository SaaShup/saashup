const express = require('express');
const request = require('supertest');
const { createOidcAuth, setOidcFetchForTests } = require('../../lib/oidc');

describe('Keycloak bearer authentication', () => {
  let jose, privateKey, jwk, app;
  const issuer = 'https://keycloak.example/realms/test';
  beforeAll(async () => {
    jose = await import('jose');
    const keys = await jose.generateKeyPair('RS256', { extractable: true });
    privateKey = keys.privateKey;
    jwk = { ...await jose.exportJWK(keys.publicKey), kid: 'test-key', alg: 'RS256', use: 'sig' };
    setOidcFetchForTests(async (url) => new Response(JSON.stringify(String(url).includes('openid-configuration')
      ? { issuer, jwks_uri: 'https://keycloak.example/keys' } : { keys: [jwk] }), { headers: { 'Content-Type': 'application/json' } }));
    const auth = createOidcAuth({ enabled: true, clientId: 'web', clientSecret: 'secret', issuerUrl: issuer, redirectUri: 'https://app.example/oidc/callback', bearerAudience: 'saashup-api' });
    app = express();
    app.use(auth.attachUser);
    app.get('/protected', auth.loginRequired, (req, res) => res.json(req.authUser));
    app.get('/payment-identity', auth.loginRequired, (req, res) => res.json(req.paymentIdentity || null));
    app.get('/public', (req, res) => res.json({ ok: true }));
  });
  afterAll(() => setOidcFetchForTests());
  async function token(overrides = {}, options = {}) {
    return new jose.SignJWT({ typ: 'Bearer', email: 'admin@example.com', email_verified: true, ...overrides })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).setIssuer(options.issuer || issuer)
      .setAudience(options.audience || 'saashup-api').setSubject('user-1').setIssuedAt()
      .setExpirationTime(options.expiration || '5m').sign(privateKey);
  }
  it('normalizes localhost login to the configured callback host', async () => {
    const local = createOidcAuth({ enabled: true, clientId: 'web', clientSecret: 'secret', issuerUrl: issuer, redirectUri: 'http://127.0.0.1:3000/oidc/callback' });
    const localApp = express();
    localApp.get('/login', (req, res, next) => local.login(req, res).catch(next));
    const response = await request(localApp).get('/login?rd=%2Fadmin').set('Host', 'localhost:3000').expect(302);
    expect(response.headers.location).toBe('http://127.0.0.1:3000/login?rd=%2Fadmin');
    expect(response.headers['set-cookie']).toBeUndefined();
    const withProvider = await request(localApp).get('/login?rd=%2Fenroll&provider=microsoft-entra').set('Host', 'localhost:3000').expect(302);
    expect(withProvider.headers.location).toBe('http://127.0.0.1:3000/login?rd=%2Fenroll&provider=microsoft-entra');
  });
  it('accepts a verified access token and exposes its identity', async () => {
    const response = await request(app).get('/protected').set('Authorization', `Bearer ${await token()}`).expect(200);
    expect(response.body.email).toBe('admin@example.com');
  });
  it('does not trust an unverified email', async () => {
    const response = await request(app).get('/protected').set('Authorization', `Bearer ${await token({ email_verified: false })}`).expect(200);
    expect(response.body.email).toBe('');
  });
  it('only exposes payment identity for a verified, nonempty email and normalizes its case', async () => {
    const bearer = async claims => `Bearer ${await token(claims)}`;
    const verified = await request(app).get('/payment-identity').set('Authorization', await bearer({ email: ' Buyer@Example.COM ' })).expect(200);
    expect(verified.body).toEqual({ issuer, subject: 'user-1', email: 'buyer@example.com' });
    for (const claims of [{ email: 'buyer@example.com', email_verified: false }, { email: '   ', email_verified: true }, { email: null, email_verified: true }]) {
      const response = await request(app).get('/payment-identity').set('Authorization', await bearer(claims)).expect(200);
      expect(response.body).toBeNull();
    }
  });
  it('rejects invalid tokens, wrong audience, expired tokens and ID tokens', async () => {
    const wrongKey = await jose.generateKeyPair('RS256');
    const forged = await new jose.SignJWT({ typ: 'Bearer' }).setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).setIssuer(issuer).setAudience('saashup-api').setSubject('user-1').setIssuedAt().setExpirationTime('5m').sign(wrongKey.privateKey);
    for (const value of ['invalid', forged, await token({}, { issuer: 'https://other.example' }), await token({}, { audience: 'other' }), await token({}, { expiration: '0s' }), await token({ typ: 'ID' })]) {
      await request(app).get('/protected').set('Authorization', `Bearer ${value}`).set('Accept', 'application/json').expect(401);
    }
  });
  it('rejects access tokens with an empty subject and without required claims', async () => {
    const make = async builder => builder.setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).setIssuer(issuer).setAudience('saashup-api').sign(privateKey);
    const emptySubject = await make(new jose.SignJWT({ typ: 'Bearer' }).setSubject('').setIssuedAt().setExpirationTime('5m'));
    const noExpiry = await make(new jose.SignJWT({ typ: 'Bearer' }).setSubject('user-1').setIssuedAt());
    const noIssuedAt = await make(new jose.SignJWT({ typ: 'Bearer' }).setSubject('user-1').setExpirationTime('5m'));
    for (const bearer of [emptySubject, noExpiry, noIssuedAt]) {
      const response = await request(app).get('/protected').set('Authorization', `Bearer ${bearer}`).set('Accept', 'application/json').expect(401);
      expect(response.headers['www-authenticate']).toContain('invalid_token');
    }
  });
  it('redirects an unauthenticated browser to login with a return path', async () => {
    const response = await request(app).get('/protected?tab=overview').set('Accept', 'text/html').expect(302);
    expect(response.headers.location).toBe('/login?rd=%2Fprotected%3Ftab%3Doverview');
  });
  it('rejects malformed bearer headers and a missing bearer audience', async () => {
    for (const header of ['Bearer', 'Bearer two tokens']) await request(app).get('/protected').set('Authorization', header).set('Accept', 'application/json').expect(401);
    const auth = createOidcAuth({ enabled: true, clientId: 'web', clientSecret: 'secret', issuerUrl: issuer, redirectUri: 'https://app.example/oidc/callback' });
    const unconfigured = express(); unconfigured.use(auth.attachUser); unconfigured.get('/protected', auth.loginRequired, (_req, res) => res.sendStatus(200));
    await request(unconfigured).get('/protected').set('Authorization', `Bearer ${await token()}`).set('Accept', 'application/json').expect(401);
  });
  it('does not protect a public route even when a token is invalid', async () => {
    await request(app).get('/public').set('Authorization', 'Bearer invalid').expect(200);
  });
  it('rejects invalid discovery metadata and insecure remote key URLs', async () => {
    let metadata = { issuer: 'https://other.example', jwks_uri: 'https://keycloak.example/keys' };
    let discoveries = 0;
    setOidcFetchForTests(async (url) => {
      if (String(url).includes('openid-configuration')) { discoveries++; return new Response(JSON.stringify(metadata)); }
      return new Response(JSON.stringify({ keys: [jwk] }));
    });
    try {
      const makeApp = () => { const auth = createOidcAuth({ enabled: true, clientId: 'web', clientSecret: 'secret', issuerUrl: issuer, redirectUri: 'https://app.example/oidc/callback', bearerAudience: 'saashup-api' }); const app = express(); app.use(auth.attachUser); app.get('/protected', auth.loginRequired, (_req, res) => res.json({ ok: true })); return app; };
      const bearer = `Bearer ${await token()}`;
      await request(makeApp()).get('/protected').set('Authorization', bearer).set('Accept', 'application/json').expect(401);
      metadata = { issuer };
      await request(makeApp()).get('/protected').set('Authorization', bearer).set('Accept', 'application/json').expect(401);
      metadata = { issuer, jwks_uri: 'http://remote.example/keys' };
      await request(makeApp()).get('/protected').set('Authorization', bearer).set('Accept', 'application/json').expect(401);
      metadata = { issuer, jwks_uri: 'https://keycloak.example/keys' };
      await request(makeApp()).get('/protected').set('Authorization', bearer).expect(200);
      expect(discoveries).toBe(4);
    } finally {
      setOidcFetchForTests(async (url) => new Response(JSON.stringify(String(url).includes('openid-configuration') ? { issuer, jwks_uri: 'https://keycloak.example/keys' } : { keys: [jwk] })));
    }
  });
  it('retries failed discovery and accepts a loopback JWKS URL', async () => {
    let attempts = 0;
    setOidcFetchForTests(async (url) => {
      if (String(url).includes('openid-configuration')) {
        attempts++;
        if (attempts === 1) throw new Error('discovery offline');
        return new Response(JSON.stringify({ issuer, jwks_uri: 'http://127.0.0.1:8080/keys' }));
      }
      return new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'Content-Type': 'application/json' } });
    });
    try {
      const auth = createOidcAuth({ enabled: true, clientId: 'web', clientSecret: 'secret', issuerUrl: issuer, redirectUri: 'https://app.example/oidc/callback', bearerAudience: 'saashup-api' });
      const retryApp = express(); retryApp.use(auth.attachUser); retryApp.get('/protected', auth.loginRequired, (req, res) => res.json(req.authUser));
      const authorization = `Bearer ${await token()}`;
      await request(retryApp).get('/protected').set('Authorization', authorization).expect(401);
      const response = await request(retryApp).get('/protected').set('Authorization', authorization).expect(200);
      expect(response.body.email).toBe('admin@example.com');
      expect(attempts).toBe(2);
    } finally {
      setOidcFetchForTests(async url => new Response(JSON.stringify(String(url).includes('openid-configuration') ? { issuer, jwks_uri: 'https://keycloak.example/keys' } : { keys: [jwk] }), { headers: { 'Content-Type': 'application/json' } }));
    }
  });
  it('allows requests and safe local login when OIDC is disabled', async () => {
    const auth = createOidcAuth({ enabled: false });
    const localApp = express(); localApp.use(auth.attachUser);
    localApp.get('/protected', auth.loginRequired, (_req, res) => res.sendStatus(200));
    localApp.get('/login', (req, res, next) => auth.login(req, res).catch(next));
    await request(localApp).get('/protected').set('Authorization', 'Bearer invalid').expect(200);
    await request(localApp).get('/login').query({ rd: '//attacker.example' }).expect(302).expect('Location', '/');
  });
  it('uses the provider logout endpoint and a safe post-logout redirect', async () => {
    setOidcFetchForTests(async () => new Response(JSON.stringify({ issuer, end_session_endpoint: 'https://keycloak.example/logout' })));
    try {
      const auth = createOidcAuth({ enabled: true, clientId: 'web', clientSecret: 'secret', issuerUrl: issuer, redirectUri: 'https://app.example/oidc/callback' });
      const app = express(); app.get('/logout', (req, res, next) => auth.logout(req, res).catch(next));
      const response = await request(app).get('/logout').query({ rd: '//attacker.example' }).expect(302);
      const target = new URL(response.headers.location);
      expect(target.origin).toBe('https://keycloak.example');
      expect(target.searchParams.get('client_id')).toBe('web');
      expect(target.searchParams.get('post_logout_redirect_uri')).toBe('https://app.example/');
      expect(response.headers['set-cookie']).toHaveLength(2);
    } finally { setOidcFetchForTests(async (url) => new Response(JSON.stringify(String(url).includes('openid-configuration') ? { issuer, jwks_uri: 'https://keycloak.example/keys' } : { keys: [jwk] }))); }
  });
});
