const express = require('express');
const request = require('supertest');
const { createOidcAuth, setOidcFetchForTests } = require('../../lib/oidc');

function makeApp() {
  const auth = createOidcAuth({ enabled: true, clientId: 'web', clientSecret: 'secret', issuerUrl: 'https://id.example/realm', redirectUri: 'https://app.example/callback', sessionSecret: 'session' });
  const app = express(); app.use(auth.attachUser);
  app.get('/login', (req, res, next) => auth.login(req, res).catch(next));
  app.get('/callback', auth.callback);
  app.get('/identity', (req, res) => res.json({ user: req.authUser || null, payment: req.paymentIdentity || null }));
  app.get('/protected', auth.loginRequired, (req, res) => res.json({ user: req.authUser, payment: req.paymentIdentity || null }));
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ detail: err.message }));
  return app;
}
const metadata = { authorization_endpoint: 'https://id.example/auth', token_endpoint: 'https://id.example/token', userinfo_endpoint: 'https://id.example/userinfo' };
async function login(app) {
  const response = await request(app).get('/login').expect(302);
  return { state: new URL(response.headers.location).searchParams.get('state'), cookies: response.headers['set-cookie'] };
}
afterEach(() => { setOidcFetchForTests(); vi.restoreAllMocks(); });

test('login forwards valid provider aliases and ignores invalid ones', async () => {
  setOidcFetchForTests(async () => new Response(JSON.stringify(metadata)));
  const app = makeApp();
  for (const [provider, expected] of [['google', 'google'], ['github', 'github'], ['microsoft-entra', 'microsoft-entra'], ['bad alias', null], ['a'.repeat(65), null]]) {
    const response = await request(app).get('/login').query({ provider, rd: '/enroll' }).expect(302);
    const redirect = new URL(response.headers.location);
    expect(redirect.searchParams.get('kc_idp_hint')).toBe(expected);
    expect(redirect.searchParams.get('code_challenge_method')).toBe('S256');
  }
});

test('callback rejects missing, mismatched, expired and replayed login state', async () => {
  setOidcFetchForTests(async url => new Response(JSON.stringify(String(url).endsWith('/token') ? { access_token: 'access' } : String(url).endsWith('/userinfo') ? { sub: 'buyer', email: 'buyer@example.test', email_verified: true } : metadata)));
  const app = makeApp();
  await request(app).get('/callback').query({ state: 'missing' }).expect(400);
  const mismatch = await login(app);
  await request(app).get('/callback').query({ state: mismatch.state, code: 'ok' }).expect(400);
  const expired = await login(app); const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60 * 1000);
  await request(app).get('/callback').query({ state: expired.state, code: 'ok' }).set('Cookie', expired.cookies).expect(400);
  vi.restoreAllMocks();
  const valid = await login(app);
  await request(app).get('/callback').query({ state: valid.state, code: 'ok' }).set('Cookie', valid.cookies).expect(302);
  await request(app).get('/callback').query({ state: valid.state, code: 'ok' }).set('Cookie', valid.cookies).expect(400);
});

test('token exchange failures do not create an authenticated session', async () => {
  setOidcFetchForTests(async url => String(url).endsWith('/token') ? new Response(JSON.stringify({ error_description: 'invalid code' }), { status: 400 }) : new Response(JSON.stringify(metadata)));
  const app = makeApp(); const auth = await login(app);
  const response = await request(app).get('/callback').query({ state: auth.state, code: 'bad' }).set('Cookie', auth.cookies).expect(400);
  expect(response.body.detail).toBe('invalid code');
  expect(response.headers['set-cookie']).toBeUndefined();
});

test('callback handles a token response with no identity claims', async () => {
  setOidcFetchForTests(async url => new Response(JSON.stringify(String(url).endsWith('/token') ? {} : metadata)));
  const app = makeApp(); const auth = await login(app);
  const callback = await request(app).get('/callback').query({ state: auth.state, code: 'ok' }).set('Cookie', auth.cookies).expect(302);
  const identity = await request(app).get('/identity').set('Cookie', callback.headers['set-cookie']).expect(200);
  expect(identity.body).toEqual({ user: { user: '', email: '', name: '' }, payment: null });
});

test('untrusted userinfo and ID token claims cannot provide a payment identity', async () => {
  let useIdToken = false;
  const claims = { sub: 'buyer', email: 'buyer@example.test', email_verified: true };
  setOidcFetchForTests(async url => {
    if (String(url).endsWith('/token')) return new Response(JSON.stringify(useIdToken ? { id_token: `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature` } : { access_token: 'access' }));
    if (String(url).endsWith('/userinfo')) return new Response(JSON.stringify(claims), { status: 403 });
    return new Response(JSON.stringify(metadata));
  });
  const app = makeApp();
  for (const idToken of [false, true]) {
    useIdToken = idToken; const auth = await login(app);
    const callback = await request(app).get('/callback').query({ state: auth.state, code: 'ok' }).set('Cookie', auth.cookies).expect(302);
    const identity = await request(app).get('/identity').set('Cookie', callback.headers['set-cookie']).expect(200);
    expect(identity.body.payment).toBeNull();
  }
});

test('expired sessions cannot access identity, and logout falls back when discovery is unavailable', async () => {
  let discoveryFails = false;
  setOidcFetchForTests(async url => {
    if (String(url).endsWith('/token')) return new Response(JSON.stringify({ access_token: 'access' }));
    if (String(url).endsWith('/userinfo')) return new Response(JSON.stringify({ sub: 'buyer', email: 'buyer@example.test', email_verified: true }));
    if (discoveryFails) throw new Error('offline');
    return new Response(JSON.stringify(metadata));
  });
  const app = makeApp(); const auth = await login(app);
  const callback = await request(app).get('/callback').query({ state: auth.state, code: 'ok' }).set('Cookie', auth.cookies).expect(302);
  const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(now + 13 * 60 * 60 * 1000);
  const expired = await request(app).get('/identity').set('Cookie', callback.headers['set-cookie']).expect(200);
  expect(expired.body).toEqual({ user: null, payment: null });
  vi.restoreAllMocks();
  discoveryFails = true;
  const brokenAuth = createOidcAuth({ enabled: true, clientId: 'web', clientSecret: 'secret', issuerUrl: 'https://id.example/realm', redirectUri: 'https://app.example/callback' });
  const logoutApp = express(); logoutApp.get('/logout', (req, res, next) => brokenAuth.logout(req, res).catch(next));
  await request(logoutApp).get('/logout').query({ rd: '/catalog' }).expect(302).expect('Location', '/catalog');
});

test('logout sends the session ID token and a safe post-logout redirect to the identity provider', async () => {
  setOidcFetchForTests(async url => {
    if (String(url).endsWith('/token')) return new Response(JSON.stringify({ access_token: 'access', id_token: 'id.token.signature' }));
    if (String(url).endsWith('/userinfo')) return new Response(JSON.stringify({ sub: 'buyer', email: 'buyer@example.test', email_verified: true }));
    return new Response(JSON.stringify({ ...metadata, end_session_endpoint: 'https://id.example/logout' }));
  });
  const auth = createOidcAuth({ enabled: true, clientId: 'web', clientSecret: 'secret', issuerUrl: 'https://id.example/realm', redirectUri: 'https://app.example/callback', sessionSecret: 'session' });
  const app = express(); app.use(auth.attachUser);
  app.get('/login', (req, res, next) => auth.login(req, res).catch(next));
  app.get('/callback', auth.callback);
  app.get('/logout', (req, res, next) => auth.logout(req, res).catch(next));
  app.get('/identity', (req, res) => res.json({ user: req.authUser || null }));
  const start = await login(app);
  const callback = await request(app).get('/callback').query({ state: start.state, code: 'ok' }).set('Cookie', start.cookies).expect(302);
  const logout = await request(app).get('/logout').query({ rd: '/catalog' }).set('Cookie', callback.headers['set-cookie']).expect(302);
  const target = new URL(logout.headers.location);
  expect(target.origin + target.pathname).toBe('https://id.example/logout');
  expect(target.searchParams.get('id_token_hint')).toBe('id.token.signature');
  expect(target.searchParams.get('client_id')).toBe('web');
  expect(target.searchParams.get('post_logout_redirect_uri')).toBe('https://app.example/catalog');
  const after = await request(app).get('/identity').set('Cookie', callback.headers['set-cookie']).expect(200);
  expect(after.body.user).toBeNull();
});

test('tampered session cookies do not authenticate a buyer', async () => {
  setOidcFetchForTests(async url => {
    if (String(url).endsWith('/token')) return new Response(JSON.stringify({ access_token: 'access' }));
    if (String(url).endsWith('/userinfo')) return new Response(JSON.stringify({ sub: 'buyer', email: 'buyer@example.test', email_verified: true }));
    return new Response(JSON.stringify(metadata));
  });
  const app = makeApp();
  const auth = await login(app);
  const callback = await request(app).get('/callback').query({ state: auth.state, code: 'ok' }).set('Cookie', auth.cookies).expect(302);
  const session = callback.headers['set-cookie'].find(value => value.startsWith('saashup_session='));
  const cookie = session.split(';')[0];
  const tampered = `${cookie.slice(0, -1)}${cookie.endsWith('a') ? 'b' : 'a'}`;
  expect((await request(app).get('/identity').set('Cookie', tampered).expect(200)).body).toEqual({ user: null, payment: null });
  expect((await request(app).get('/identity').set('Cookie', cookie).expect(200)).body.payment).toMatchObject({ subject: 'buyer', email: 'buyer@example.test' });
});

test('invalid bearer credentials cannot fall back to an otherwise valid login session', async () => {
  setOidcFetchForTests(async url => {
    if (String(url).endsWith('/token')) return new Response(JSON.stringify({ access_token: 'access' }));
    if (String(url).endsWith('/userinfo')) return new Response(JSON.stringify({ sub: 'buyer', email: 'buyer@example.test', email_verified: true }));
    return new Response(JSON.stringify(metadata));
  });
  const app = makeApp();
  const start = await login(app);
  const callback = await request(app).get('/callback').query({ state: start.state, code: 'ok' }).set('Cookie', start.cookies).expect(302);
  const cookies = callback.headers['set-cookie'];
  expect((await request(app).get('/protected').set('Cookie', cookies).expect(200)).body.payment).toMatchObject({ subject: 'buyer' });
  const invalid = await request(app).get('/protected').set('Cookie', cookies).set('Authorization', 'Bearer invalid').expect(401);
  expect(invalid.headers['www-authenticate']).toContain('invalid_token');
  expect(invalid.body.detail).toBe('invalid bearer token');
});

test('logout clears an authenticated session when the provider has no logout endpoint', async () => {
  setOidcFetchForTests(async url => {
    if (String(url).endsWith('/token')) return new Response(JSON.stringify({ access_token: 'access' }));
    if (String(url).endsWith('/userinfo')) return new Response(JSON.stringify({ sub: 'buyer', email: 'buyer@example.test', email_verified: true }));
    return new Response(JSON.stringify(metadata));
  });
  const auth = createOidcAuth({ enabled: true, clientId: 'web', clientSecret: 'secret', issuerUrl: 'https://id.example/realm', redirectUri: 'https://app.example/callback' });
  const app = express(); app.use(auth.attachUser);
  app.get('/login', (req, res, next) => auth.login(req, res).catch(next));
  app.get('/callback', auth.callback);
  app.get('/logout', (req, res, next) => auth.logout(req, res).catch(next));
  app.get('/identity', (req, res) => res.json({ user: req.authUser || null }));
  const start = await login(app);
  const callback = await request(app).get('/callback').query({ state: start.state, code: 'ok' }).set('Cookie', start.cookies).expect(302);
  await request(app).get('/logout').query({ rd: '/catalog' }).set('Cookie', callback.headers['set-cookie']).expect(302).expect('Location', '/catalog');
  expect((await request(app).get('/identity').set('Cookie', callback.headers['set-cookie']).expect(200)).body.user).toBeNull();
});
