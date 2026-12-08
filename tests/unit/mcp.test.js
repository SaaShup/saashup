const express = require('express');
const request = require('supertest');
const { createOidcAuth, setOidcFetchForTests } = require('../../lib/oidc');
const { registerMcpRoutes } = require('../../api/mcp');

describe('MCP endpoint', () => {
  const issuer = 'https://identity.example/realms/test';
  let jose, privateKey, app;
  beforeAll(async () => {
    jose = await import('jose');
    const keys = await jose.generateKeyPair('RS256', { extractable: true });
    privateKey = keys.privateKey;
    const jwk = { ...await jose.exportJWK(keys.publicKey), kid: 'mcp-test', alg: 'RS256', use: 'sig' };
    setOidcFetchForTests(async (url) => new Response(JSON.stringify(String(url).includes('openid-configuration')
      ? { issuer, jwks_uri: `${issuer}/keys` } : { keys: [jwk] })));
    const auth = createOidcAuth({ enabled: true, clientId: 'web', clientSecret: 'secret', issuerUrl: issuer, redirectUri: 'https://app.example/oidc/callback', bearerAudience: 'saashup-api' });
    app = express();
    app.use(express.json());
    app.use(auth.attachUser);
    app.get('/version', (req, res) => res.json({ authorization: req.headers.authorization }));
    app.get('/admin/config', (req, res) => req.authUser?.email === 'admin@example.com' ? res.json({ ok: true }) : res.status(403).json({ detail: 'forbidden' }));
    registerMcpRoutes(app, { oidcAuth: auth, adminAllowedEmails: ['admin@example.com'], isAdminAllowed: (req) => req.authUser?.email === 'admin@example.com' });
  });
  afterAll(() => setOidcFetchForTests());
  async function token(email = 'admin@example.com', verified = true) {
    return new jose.SignJWT({ typ: 'Bearer', email, email_verified: verified })
      .setProtectedHeader({ alg: 'RS256', kid: 'mcp-test' }).setIssuer(issuer).setAudience('saashup-api')
      .setSubject(email).setIssuedAt().setExpirationTime('5m').sign(privateKey);
  }
  const rpc = (method, params = {}) => ({ jsonrpc: '2.0', id: 1, method, params });
  const send = (payload) => request(app).post('/mcp').set('Accept', 'application/json, text/event-stream').send(payload);
  it('requires a verified bearer token and rejects browser origins', async () => {
    await send(rpc('tools/list')).expect(401);
    await send(rpc('tools/list')).set('Authorization', 'Bearer invalid').expect(401);
    const ownerList = await send(rpc('tools/list')).set('Authorization', `Bearer ${await token('user@example.com')}`).expect(200);
    const names = ownerList.body.result.tools.map((tool) => tool.name);
    expect(names).toContain('post_restart');
    expect(names).toContain('post_delete');
    expect(names).not.toContain('get_admin_config');
    const denied = await send(rpc('tools/call', { name: 'post_recreate', arguments: {} })).set('Authorization', `Bearer ${await token('user@example.com')}`).expect(200);
    expect(denied.body.error || denied.body.result?.isError).toBeTruthy();
    await send(rpc('tools/list')).set('Authorization', `Bearer ${await token('admin@example.com', false)}`).expect(403);
    await send(rpc('tools/list')).set('Authorization', `Bearer ${await token()}`).set('Origin', 'https://attacker.example').expect(403);
  });
  it('preserves the underlying route authorization for each caller', async () => {
    const response = await send(rpc('tools/call', { name: 'get_admin_config', arguments: {} }))
      .set('Authorization', `Bearer ${await token()}`).expect(200);
    expect(JSON.parse(response.body.result.content[0].text).status).toBe(200);
  });
  it('lists API tools and forwards the caller token to the API', async () => {
    const auth = `Bearer ${await token()}`;
    const list = await send(rpc('tools/list')).set('Authorization', auth).expect(200);
    expect(list.body.result.tools.map((tool) => tool.name)).toContain('post_create');
    const call = await send(rpc('tools/call', { name: 'get_version', arguments: {} })).set('Authorization', auth).expect(200);
    expect(JSON.parse(JSON.parse(call.body.result.content[0].text).body).authorization).toBe(auth);
  });
  it('is unavailable when OIDC is disabled', async () => {
    const disabled = express();
    registerMcpRoutes(disabled, { oidcAuth: { enabled: false }, isAdminAllowed: () => true });
    await request(disabled).post('/mcp').expect(503);
  });
  it('is unavailable without an administrator allowlist', async () => {
    const unconfigured = express();
    registerMcpRoutes(unconfigured, { oidcAuth: { enabled: true }, adminAllowedEmails: [], isAdminAllowed: () => true });
    await request(unconfigured).post('/mcp').expect(503);
  });
});
