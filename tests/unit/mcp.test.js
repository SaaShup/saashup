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
    app.get('/templates', (req, res) => res.json({ query: req.query }));
    app.post('/schema-fixture', (req, res) => res.json(req.body));
    app.post('/create', (req, res) => res.json(req.body));
    app.post('/assistant/projects/upload', express.raw({ type: 'application/zip' }), (req, res) => res.status(201).json({ name: req.query.name, bytes: req.body.length, authorization: req.headers.authorization }));
    app.post('/assistant/projects/:id/:action', (req, res) => res.json({ action: req.params.action, body: req.body, authorization: req.headers.authorization }));
    app.put('/enroll/template/:name', (req, res) => res.json({ name: req.params.name, body: req.body }));
    registerMcpRoutes(app, { oidcAuth: auth, adminAllowedEmails: ['admin@example.com'], isAdminAllowed: (req) => req.authUser?.email === 'admin@example.com', publisherSecret: 'test-secret' });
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
    await send(rpc('tools/list')).set('Authorization', `Bearer ${await token('user@example.com')}`).expect(403);
    await send(rpc('tools/call', { name: 'post_restart', arguments: {} })).set('Authorization', `Bearer ${await token('user@example.com')}`).expect(403);
    await send(rpc('tools/list')).set('Authorization', `Bearer ${await token('admin@example.com', false)}`).expect(403);
    await send(rpc('tools/list')).set('Authorization', `Bearer ${await token()}`).set('Origin', 'https://attacker.example').expect(403);
  });
  it('preserves the underlying route authorization for each caller', async () => {
    const response = await send(rpc('tools/call', { name: 'get_admin_config', arguments: {} }))
      .set('Authorization', `Bearer ${await token()}`).expect(200);
    expect(JSON.parse(response.body.result.content[0].text).status).toBe(200);
  });
  it('informs connecting clients that enrollment needs a published non-latest tag', async () => {
    const response = await send(rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } })).set('Authorization', `Bearer ${await token()}`).expect(200);
    expect(response.body.result.instructions).toMatch(/other than latest/i);
    expect(response.body.result.instructions).toMatch(/never invent a version/i);
    expect(response.body.result.instructions).toMatch(/port_value.*internal listening port/i);
  });
  it('lists API tools and forwards the caller token to the API', async () => {
    const auth = `Bearer ${await token()}`;
    const list = await send(rpc('tools/list')).set('Authorization', auth).expect(200);
    expect(list.body.result.tools.map((tool) => tool.name)).toContain('post_create');
    expect(list.body.result.tools.map((tool) => tool.name)).toContain('publish_project');
    const publisher = list.body.result.tools.find((tool) => tool.name === 'publish_project');
    expect(publisher.inputSchema.required || []).not.toContain('version');
    expect(publisher.description).toMatch(/increment the minor version/i);
    const call = await send(rpc('tools/call', { name: 'get_version', arguments: {} })).set('Authorization', auth).expect(200);
    expect(JSON.parse(JSON.parse(call.body.result.content[0].text).body).authorization).toBe(auth);
  });
  it('describes operation inputs and exposes management documentation only to admins', async () => {
    const admin = `Bearer ${await token()}`;
    const owner = `Bearer ${await token('user@example.com')}`;
    const list = await send(rpc('tools/list')).set('Authorization', admin).expect(200);
    const create = list.body.result.tools.find((tool) => tool.name === 'post_create');
    expect(create.inputSchema.properties.body.properties.order_template.description).toMatch(/template/i);
    expect(create.inputSchema.properties.body.properties.order_request).toBeDefined();
    expect(create.description).toMatch(/other than latest/i);
    expect(create.inputSchema.properties.body.properties.version.description).toMatch(/other than latest/i);
    expect(create.description).toMatch(/verify.*tag/i);
    expect(create.description).toMatch(/port_value.*internal listening port/i);
    expect(create.inputSchema.properties.body.properties.port_value.description).toMatch(/internal container listening port/i);
    const resources = await send(rpc('resources/list')).set('Authorization', admin).expect(200);
    expect(resources.body.result.resources.map((item) => item.uri)).toEqual(expect.arrayContaining(['saashup://docs/management', 'saashup://docs/openapi']));
    const guide = await send(rpc('resources/read', { uri: 'saashup://docs/management' })).set('Authorization', admin).expect(200);
    expect(guide.body.result.contents[0].text).toContain('post_restart');
    expect(guide.body.result.contents[0].text).toMatch(/other than `latest`/i);
    expect(guide.body.result.contents[0].text).toMatch(/do not invent a tag/i);
    expect(guide.body.result.contents[0].text).toMatch(/port_value.*internal container listening port/i);
    const localGuide = await send(rpc('resources/read', { uri: 'saashup://docs/local-deploy' })).set('Authorization', admin).expect(200);
    expect(localGuide.body.result.contents[0].text).toContain('Forgejo');
    const spec = await send(rpc('resources/read', { uri: 'saashup://docs/openapi' })).set('Authorization', admin).expect(200);
    expect(JSON.parse(spec.body.result.contents[0].text).paths['/instances']).toBeDefined();
    await send(rpc('resources/read', { uri: 'saashup://docs/management' })).set('Authorization', owner).expect(403);
    const deploy = await send(rpc('prompts/get', { name: 'deploy_to_saashup' })).set('Authorization', admin).expect(200);
    expect(deploy.body.result.messages[0].content.text).toContain('saashup://docs/local-deploy');
    const publisher = await send(rpc('resources/read', { uri: 'saashup://scripts/local-forge-publish.cjs' })).set('Authorization', admin).expect(200);
    expect(publisher.body.result.contents[0].text).toContain('FORGEJO_TOKEN');
    await send(rpc('prompts/get', { name: 'deploy_to_saashup' })).set('Authorization', owner).expect(403);
  });
  it('forwards the internal web port in an enrollment request', async () => {
    const body = { enroll_request: true, image: 'nginx', version: '1.27', port_value: '80', traefik: true };
    const response = await send(rpc('tools/call', { name: 'post_create', arguments: { body } })).set('Authorization', `Bearer ${await token()}`).expect(200);
    expect(response.body.result.isError).toBe(false);
    expect(JSON.parse(JSON.parse(response.body.result.content[0].text).body)).toEqual(body);
  });
  it('forwards project publishing to the local publisher and reports failures', async () => {
    const auth = `Bearer ${await token()}`;
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const payload = { repository: 'demo', files: [{ path: 'Dockerfile', content: 'FROM scratch' }] };
    try {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ image: 'registry/demo:v1' }), { status: 201 }));
      const ok = await send(rpc('tools/call', { name: 'publish_project', arguments: payload })).set('Authorization', auth).expect(200);
      expect(ok.body.result.isError).toBe(false);
      expect(JSON.parse(ok.body.result.content[0].text)).toEqual({ status: 201, body: { image: 'registry/demo:v1' } });
      const [url, options] = fetchMock.mock.calls[0];
      expect(url).toBe('http://127.0.0.1:18888/publish');
      expect(options.headers.authorization).toBe('Bearer test-secret');
      expect(JSON.parse(options.body)).toEqual(payload);
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'failed' }), { status: 500 }));
      const rejected = await send(rpc('tools/call', { name: 'publish_project', arguments: payload })).set('Authorization', auth).expect(200);
      expect(rejected.body.result.isError).toBe(true);
      expect(JSON.parse(rejected.body.result.content[0].text).status).toBe(500);
      fetchMock.mockRejectedValueOnce(new Error('publisher offline'));
      const failed = await send(rpc('tools/call', { name: 'publish_project', arguments: payload })).set('Authorization', auth).expect(200);
      expect(failed.body.result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Publishing failed: publisher offline' }] });
    } finally { fetchMock.mockRestore(); }
  });
  it('uploads ZIP bytes and forwards deployment stages with the caller bearer token', async () => {
    const auth = `Bearer ${await token()}`;
    const call = (name, args) => send(rpc('tools/call', { name, arguments: args })).set('Authorization', auth);
    const upload = await call('upload_project_zip', { name: 'demo', zip_base64: Buffer.from('archive').toString('base64') }).expect(200);
    const result = JSON.parse(upload.body.result.content[0].text);
    expect(result.status).toBe(201);
    expect(JSON.parse(result.body)).toEqual({ name: 'demo', bytes: 7, authorization: auth });
    const step = await call('project_deployment', { project_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', action: 'enroll', profile: 'production' }).expect(200);
    expect(JSON.parse(JSON.parse(step.body.result.content[0].text).body)).toEqual({ action: 'enroll', body: { profile: 'production' }, authorization: auth });
    const invalid = await call('upload_project_zip', { name: 'demo', zip_base64: '!!!!' }).expect(200);
    expect(invalid.body.result.isError).toBe(true);
    const nonCanonical = await call('upload_project_zip', { name: 'demo', zip_base64: 'AB==' }).expect(200);
    expect(nonCanonical.body.result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Upload failed: Invalid base64 ZIP.' }] });
    await send(rpc('tools/call', { name: 'upload_project_zip', arguments: { name: 'demo', zip_base64: 'AAAA' } })).set('Authorization', `Bearer ${await token('user@example.com')}`).expect(403);
  });
  it('uses the real ZIP workflow with a verified OIDC bearer and protects project ownership', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { registerProjectUploadRoutes } = require('../../api/project-upload');
    const { createAuthorization } = require('../../lib/authorization');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-zip-'));
    try {
      const auth = createOidcAuth({ enabled: true, clientId: 'web', clientSecret: 'secret', issuerUrl: issuer, redirectUri: 'https://app.example/oidc/callback', bearerAudience: 'saashup-api' });
      const isAdminAllowed = req => ['admin@example.com', 'other@example.com'].includes(req.authUser?.email);
      const authorization = createAuthorization({ oidcAuth: auth, isAdminAllowed, adminAllowedEmails: ['admin@example.com', 'other@example.com'] });
      const server = express();
      server.use(express.json());
      server.use(auth.attachUser);
      registerProjectUploadRoutes(server, { authorization, publicBaseUrl: 'https://app.example', dataPath: dir });
      registerMcpRoutes(server, { oidcAuth: auth, isAdminAllowed, adminAllowedEmails: ['admin@example.com', 'other@example.com'] });
      const zip = fs.readFileSync(path.join(__dirname, '../integration/fixtures/assistant-rest-demo.zip'));
      const rpcCall = (name, args, bearer) => request(server).post('/mcp').set('Accept', 'application/json, text/event-stream').set('Authorization', bearer).send(rpc('tools/call', { name, arguments: args }));
      const bearer = `Bearer ${await token()}`;
      const uploaded = await rpcCall('upload_project_zip', { name: 'demo', zip_base64: zip.toString('base64') }, bearer).expect(200);
      const result = JSON.parse(uploaded.body.result.content[0].text);
      expect(result.status).toBe(201);
      const id = JSON.parse(result.body).id;
      const status = await rpcCall('project_deployment', { project_id: id, action: 'status' }, bearer).expect(200);
      expect(JSON.parse(JSON.parse(status.body.result.content[0].text).body).name).toBe('demo');
      const denied = await rpcCall('project_deployment', { project_id: id, action: 'status' }, `Bearer ${await token('other@example.com')}`).expect(200);
      expect(JSON.parse(denied.body.result.content[0].text).status).toBe(404);
      await request(server).post('/assistant/projects/upload?name=demo').set('Authorization', `Bearer ${await token('user@example.com')}`).set('Content-Type', 'application/zip').send(zip).expect(403);
      await request(server).post('/assistant/projects/upload?name=demo').set('Authorization', bearer).set('Origin', 'https://evil.example').set('Content-Type', 'application/zip').send(zip).expect(403);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('describes extensible OpenAPI body types when new API operations are added', async () => {
    const spec = require('../../api/openapi');
    spec.paths['/schema-fixture'] = { post: {
      tags: ['Configuration'], summary: 'Schema fixture', parameters: [],
      requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['mode'], properties: {
        mode: { type: 'string', enum: ['fast', 'safe'] },
        ratio: { type: 'number' }, names: { type: 'array', items: { type: 'string' } },
        metadata: {}, optional_note: { type: 'string', nullable: true }, choice: { oneOf: [{ type: 'string' }, { type: 'boolean' }] },
      } } } } },
    } };
    try {
      const list = await send(rpc('tools/list')).set('Authorization', `Bearer ${await token()}`).expect(200);
      const schema = list.body.result.tools.find(tool => tool.name === 'post_schema_fixture').inputSchema.properties.body;
      expect(schema.required).toContain('mode');
      expect(schema.properties.mode.enum).toEqual(['fast', 'safe']);
      expect(schema.properties.ratio.type).toBe('number');
      expect(schema.properties.names).toMatchObject({ type: 'array', items: { type: 'string' } });
      expect(schema.properties.metadata).toBeDefined();
      expect(JSON.stringify(schema.properties.optional_note)).toContain('null');
      const body = { mode: 'fast', ratio: 0.5, names: ['alpha'], metadata: { custom: true }, optional_note: null };
      const called = await send(rpc('tools/call', { name: 'post_schema_fixture', arguments: { body } })).set('Authorization', `Bearer ${await token()}`).expect(200);
      expect(JSON.parse(JSON.parse(called.body.result.content[0].text).body)).toEqual(body);
      const rejected = await send(rpc('tools/call', { name: 'post_schema_fixture', arguments: { body: { mode: 'unsupported' } } })).set('Authorization', `Bearer ${await token()}`).expect(200);
      expect(rejected.body.error || rejected.body.result?.isError).toBeTruthy();
    } finally { delete spec.paths['/schema-fixture']; }
  });
  it('rejects unsafe path parameters before forwarding to the API', async () => {
    const result = await send(rpc('tools/call', { name: 'delete_enroll_template_name', arguments: { path: { name: '..' } } })).set('Authorization', `Bearer ${await token()}`).expect(200);
    expect(result.body.result.isError).toBe(true);
    expect(result.body.result.content[0].text).toContain('Invalid path parameter');
  });
  it('encodes safe template names in path parameters', async () => {
    const result = await send(rpc('tools/call', { name: 'put_enroll_template_name', arguments: { path: { name: 'city guide' }, body: {} } })).set('Authorization', `Bearer ${await token()}`).expect(200);
    expect(result.body.result.isError).toBe(false);
    expect(JSON.parse(JSON.parse(result.body.result.content[0].text).body).name).toBe('city guide');
  });
  it('is unavailable when OIDC is disabled', async () => {
    const disabled = express();
    registerMcpRoutes(disabled, { oidcAuth: { enabled: false }, isAdminAllowed: () => true });
    await request(disabled).post('/mcp').expect(503);
  });
  it('publishes OAuth resource metadata only when all settings are configured', async () => {
    const discovery = express();
    registerMcpRoutes(discovery, { oidcAuth: { enabled: true }, publicBaseUrl: 'https://app.example', issuerUrl: issuer, bearerAudience: 'saashup-api' });
    const response = await request(discovery).get('/.well-known/oauth-protected-resource/mcp').expect(200);
    expect(response.headers['access-control-allow-origin']).toBe('*');
    expect(response.body).toEqual({ resource: 'https://app.example/mcp', authorization_servers: [issuer], bearer_methods_supported: ['header'] });
    const challenge = express();
    registerMcpRoutes(challenge, { oidcAuth: { enabled: true }, publicBaseUrl: 'https://app.example', issuerUrl: issuer, bearerAudience: 'saashup-api', adminAllowedEmails: ['admin@example.com'] });
    const denied = await request(challenge).post('/mcp').expect(401);
    expect(denied.headers['www-authenticate']).toBe('Bearer resource_metadata="https://app.example/.well-known/oauth-protected-resource/mcp"');
    const unconfigured = express();
    registerMcpRoutes(unconfigured, { oidcAuth: { enabled: true }, publicBaseUrl: 'https://app.example', issuerUrl: issuer });
    await request(unconfigured).get('/.well-known/oauth-protected-resource/mcp').expect(503);
  });
  it('does not expose other paths beneath the MCP endpoint', async () => {
    await request(app).post('/mcp/unrecognized').expect(404).expect(res => {
      expect(res.body.detail).toBe('not found');
    });
  });
  it('is unavailable without an administrator allowlist', async () => {
    const unconfigured = express();
    registerMcpRoutes(unconfigured, { oidcAuth: { enabled: true }, adminAllowedEmails: [], isAdminAllowed: () => true });
    await request(unconfigured).post('/mcp').expect(503);
  });
  it('omits project publishing when the publisher is not configured', async () => {
    const noPublisher = express(); noPublisher.use(express.json());
    noPublisher.use((req, _res, next) => { req.authUser = { email: 'admin@example.com' }; req.bearerAuthenticated = true; next(); });
    registerMcpRoutes(noPublisher, { oidcAuth: { enabled: true }, adminAllowedEmails: ['admin@example.com'], isAdminAllowed: () => true });
    const result = await request(noPublisher).post('/mcp').set('Accept', 'application/json, text/event-stream').send(rpc('tools/list')).expect(200);
    expect(result.body.result.tools.map(tool => tool.name)).not.toContain('publish_project');
  });
  it('accepts MCP requests received on an IPv6 local socket', async () => {
    const ipv6App = express(); ipv6App.use(express.json());
    ipv6App.use((req, _res, next) => {
      req.authUser = { email: 'admin@example.com' }; req.bearerAuthenticated = true;
      Object.defineProperty(req.socket, 'localAddress', { value: '::1', configurable: true });
      next();
    });
    registerMcpRoutes(ipv6App, { oidcAuth: { enabled: true }, adminAllowedEmails: ['admin@example.com'], isAdminAllowed: () => true });
    const response = await request(ipv6App).post('/mcp').set('Accept', 'application/json, text/event-stream').send(rpc('tools/list')).expect(200);
    expect(response.body.result.tools.map(tool => tool.name)).toContain('get_version');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ version: '1' }), { headers: { 'content-type': 'application/json' } }));
    try {
      const call = await request(ipv6App).post('/mcp').set('Accept', 'application/json, text/event-stream').send(rpc('tools/call', { name: 'get_version', arguments: {} })).expect(200);
      expect(call.body.result.isError).toBe(false);
      expect(fetchMock.mock.calls[0][0]).toMatch(/^http:\/\/\[::1\]:\d+\/version$/);
    } finally { fetchMock.mockRestore(); }
  });
});

test('administrator MCP normalizes template names and reports deployment request errors', async () => {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
  const { createMcpServer } = require('../../api/mcp');
  const callApi = vi.fn();
  const server = createMcpServer(callApi);
  const client = new Client({ name: 'test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    for (const nested of [false, true]) {
      const templates = { guide: { image: 'registry/city:v1', aliases: [' audio ', '', 2] }, ignored: null, list: [] };
      callApi.mockResolvedValueOnce({ status: 200, body: JSON.stringify(nested ? { templates } : templates) });
      const result = await client.callTool({ name: 'get_templates', arguments: {} });
      const catalog = JSON.parse(JSON.parse(result.content[0].text).body);
      expect((nested ? catalog.templates : catalog).guide).toMatchObject({ display_name: 'city', aliases: ['audio'] });
      expect((nested ? catalog.templates : catalog).ignored).toBeNull();
    }
    callApi.mockResolvedValueOnce({ status: 200, body: 'not JSON' });
    const malformed = await client.callTool({ name: 'get_templates', arguments: {} });
    expect(JSON.parse(malformed.content[0].text).body).toBe('not JSON');
    callApi.mockRejectedValueOnce(new Error('API unavailable'));
    const failed = await client.callTool({ name: 'project_deployment', arguments: { project_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', action: 'status' } });
    expect(failed).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Request failed: API unavailable' }] });
  } finally { await client.close(); await server.close(); }
});

test('external MCP rejects malformed JSON before invoking the transport', async () => {
  const app = express();
  app.use((req, _res, next) => { req.authUser = { email: 'admin@example.com' }; req.bearerAuthenticated = true; next(); });
  registerMcpRoutes(app, { oidcAuth: { enabled: true }, adminAllowedEmails: ['admin@example.com'], isAdminAllowed: () => true });
  const response = await request(app).post('/mcp').set('Content-Type', 'application/json').send('{bad json').expect(400);
  expect(response.body.detail).toBe('Invalid MCP request body.');
  const valid = await request(app).post('/mcp').set('Accept', 'application/json, text/event-stream').send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }).expect(200);
  expect(valid.body.result.tools.some(tool => tool.name === 'get_version')).toBe(true);
});

test('MCP rejects uploads and requests beyond their size limits', async () => {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
  const { createMcpServer } = require('../../api/mcp');
  const uploadProjectZip = vi.fn();
  const server = createMcpServer(vi.fn(), { uploadProjectZip });
  const client = new Client({ name: 'test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const zip_base64 = Buffer.alloc(50 * 1024 * 1024 + 1).toString('base64');
    const result = await client.callTool({ name: 'upload_project_zip', arguments: { name: 'demo', zip_base64 } });
    expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Upload failed: ZIP exceeds the 50 MiB upload limit.' }] });
    expect(uploadProjectZip).not.toHaveBeenCalled();
  } finally { await client.close(); await server.close(); }
  const app = express();
  app.use((req, _res, next) => { req.authUser = { email: 'admin@example.com' }; req.bearerAuthenticated = true; next(); });
  registerMcpRoutes(app, { oidcAuth: { enabled: true }, adminAllowedEmails: ['admin@example.com'], isAdminAllowed: () => true });
  const response = await request(app).post('/mcp').set('Content-Type', 'application/json').send(' '.repeat(68 * 1024 * 1024 + 1)).expect(413);
  expect(response.body.detail).toBe('MCP request exceeds the upload limit.');
}, 30000);

test('tool documentation follows pagination and its server cannot invoke tools', async () => {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { createMcpServer, mcpToolDocumentation } = require('../../api/mcp');
  const list = vi.spyOn(Client.prototype, 'listTools');
  list.mockResolvedValueOnce({ tools: [{ name: 'get_version' }], nextCursor: 'second' });
  list.mockResolvedValueOnce({ tools: [{ name: 'publish_project' }] });
  let blockedApi, blockedPublisher;
  try {
    const docs = await mcpToolDocumentation(false, { serverFactory: (callApi, options) => {
      blockedApi = callApi;
      blockedPublisher = options.publishProject;
      return createMcpServer(callApi, options);
    } });
    expect(list).toHaveBeenNthCalledWith(1, {});
    expect(list).toHaveBeenNthCalledWith(2, { cursor: 'second' });
    expect(docs).toEqual([
      expect.objectContaining({ name: 'get_version', access: 'administrator' }),
      expect.objectContaining({ name: 'publish_project', access: 'administrator', available: false }),
    ]);
    expect(() => blockedApi()).toThrow('Documentation cannot invoke tools');
    expect(() => blockedPublisher()).toThrow('Documentation cannot invoke tools');
  } finally { list.mockRestore(); }
});

describe('browser assistant MCP bridge', () => {
  let browserApp;
  beforeAll(() => {
    browserApp = express();
    browserApp.use(express.json());
    browserApp.use((req, _res, next) => {
      if (req.headers.cookie === 'session=alice') req.authUser = { email: 'alice@example.com' };
      if (req.headers.cookie === 'session=admin') req.authUser = { email: 'admin@example.com' };
      next();
    });
    browserApp.get('/version', (req, res) => res.json({ version: '1.2.3', user: req.authUser?.email || null }));
    browserApp.get('/config', (_req, res) => res.json({ profiles: { primary: {}, secondary: {} }, token: 'secret-canary' }));
    browserApp.get('/instances', (req, res) => {
      if (req.query.profile === 'malformed') return res.type('json').send('invalid JSON with secret-canary');
      if (req.query.profile === 'alternate') return res.json([{ display: 'alternate.example', status: { display: 'running' }, image: { name: 'repo/image' }, secret: 'secret-canary' }]);
      if (req.query.profile === 'long') return res.json([{ name: 'x'.repeat(300), status: 'running', image: 'repo/image', env: { TOKEN: 'secret-canary' } }]);
      return res.json([{ instance: 'demo.example', status: 'running', image: 'demo', env: [{ var_name: 'TOKEN', value: 'secret-canary' }], labels: { password: 'secret-canary' } }]);
    });
    browserApp.get('/templates', (req, res) => {
      if (req.query.profile === 'malformed') return res.type('json').send('invalid JSON with secret-canary');
      if (req.query.profile === 'primitive') return res.json('secret-canary');
      if (req.query.profile === 'disabled') return res.json({ demo: { image: 'demo-image', profile: 'prod', saashup_enabled: false } });
      return req.query.profile === 'array'
        ? res.json([{ name: 'demo', image: { display: 'demo-image' }, version: 'v1', env: { TOKEN: 'secret-canary' } }])
        : res.json({ demo: { image: 'demo-image', display_name: 'Guide', aliases: ['audio guide'], config_profile: 'prod', env: { TOKEN: 'secret-canary' } } });
    });
    browserApp.get('/order/limit', (req, res) => res.json({ reached: true, used: 1, max: 1, remaining: 0, template: req.query.template, profile: req.query.profile, instances: [{ owner: 'secret-canary' }] }));
    browserApp.get('/session/user', (_req, res) => res.json({ email: 'alice@example.com', admin: false, token: 'secret-canary' }));
    browserApp.post('/create', (req, res) => res.status(202).json({ accepted: req.body }));
    browserApp.post('/delete', (req, res, next) => req.body?.instance === 'limited' ? res.status(429).json({ code: 'max_instances_reached', token: 'secret-canary' }) : next());
    browserApp.post('/restart', (req, res) => req.body?.instance === 'timeout'
      ? res.status(504).json({ status: 'timeout', events: ['requested', 'secret-canary', 'timeout'], token: 'secret-canary' })
      : res.json({ status: 'finished', events: ['requested', 'secret-canary', 'ready'], token: 'secret-canary' }));
    registerMcpRoutes(browserApp, { oidcAuth: { enabled: true }, adminAllowedEmails: ['admin@example.com'], isAdminAllowed: (req) => req.authUser?.email === 'admin@example.com', publicBaseUrl: 'https://app.example' });
  });
  const send = (payload) => request(browserApp).post('/assistant/mcp').set('Accept', 'application/json, text/event-stream').send(payload);
  const rpc = (method, params = {}) => ({ jsonrpc: '2.0', id: 1, method, params });
  it('requires a same-origin browser session and rejects forged origins and bearer-only requests', async () => {
    await send(rpc('tools/list')).set('Origin', 'https://evil.example').set('Sec-Fetch-Site', 'same-origin').set('Cookie', 'session=alice').expect(403);
    await send(rpc('tools/list')).set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'cross-site').set('Cookie', 'session=alice').expect(403);
    await send(rpc('tools/list')).set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').expect(401);
  });
  it('exposes owner tools and forwards the session to API calls', async () => {
    const apply = (req) => req.set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').set('Cookie', 'session=alice');
    const listed = await apply(send(rpc('tools/list'))).expect(200);
    const names = listed.body.result.tools.map((tool) => tool.name);
    expect(names).toContain('get_instances');
    expect(names).toContain('post_create');
    expect(names).not.toContain('get_admin_config');
    const called = await apply(send(rpc('tools/call', { name: 'get_version', arguments: {} }))).expect(200);
    expect(JSON.parse(JSON.parse(called.body.result.content[0].text).body)).toEqual({ version: '1.2.3' });
  });
  it('exposes only profile names from configuration to the browser assistant', async () => {
    const called = await send(rpc('tools/call', { name: 'get_config', arguments: {} }))
      .set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').set('Cookie', 'session=admin').expect(200);
    const output = called.body.result.content[0].text;
    expect(JSON.parse(JSON.parse(output).body)).toEqual({ profiles: ['primary', 'secondary'] });
    expect(output).not.toContain('secret-canary');
  });
  it('only allows owners to submit template orders through the browser create tool', async () => {
    const apply = req => req.set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').set('Cookie', 'session=alice');
    const valid = await apply(send(rpc('tools/call', { name: 'post_create', arguments: { body: { instance: 'demo', order_request: true, order_template: 'demo' } } }))).expect(200);
    expect(valid.body.result.isError).toBe(false);
    for (const body of [{ instance: 'demo', enroll_request: true }, { instance: 'demo', order_request: true, order_template: 'demo', token: 'injected' }]) {
      const invalid = await apply(send(rpc('tools/call', { name: 'post_create', arguments: { body } }))).expect(200);
      expect(invalid.body.result.isError).toBe(true);
    }
    const missing = await apply(send(rpc('tools/call', { name: 'post_create', arguments: {} }))).expect(200);
    expect(missing.body.result.isError).toBe(true);
  });
  it('limits the browser assistant tool set even for an administrator', async () => {
    const listed = await send(rpc('tools/list')).set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').set('Cookie', 'session=admin').expect(200);
    const names = listed.body.result.tools.map(tool => tool.name);
    expect(names).toContain('post_create');
    expect(names).toContain('get_instances');
    expect(names).not.toContain('get_admin_config');
    expect(names).not.toContain('post_portable_config');
    const resources = await send(rpc('resources/list')).set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').set('Cookie', 'session=admin').expect(200);
    expect(resources.body.error || resources.body.result?.resources).toBeTruthy();
    expect(resources.body.result?.resources || []).toEqual([]);
  });
  it('removes sensitive fields from browser tool responses', async () => {
    const apply = (req) => req.set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').set('Cookie', 'session=alice');
    for (const name of ['get_instances', 'get_templates']) {
      const called = await apply(send(rpc('tools/call', { name, arguments: {} }))).expect(200);
      const output = called.body.result.content[0].text;
      expect(output).not.toContain('secret-canary');
      expect(JSON.parse(JSON.parse(output).body)[0]).toMatchObject(name === 'get_instances' ? { instance: 'demo.example', status: 'running' } : { name: 'demo', image: 'demo-image', display_name: 'Guide', aliases: ['audio guide'], profile: 'prod' });
    }
  });
  it('exposes only the buyer limit counts to the assistant', async () => {
    const called = await send(rpc('tools/call', { name: 'get_order_limit', arguments: { query: { template: 'demo', profile: 'prod' } } }))
      .set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').set('Cookie', 'session=alice').expect(200);
    const output = called.body.result.content[0].text;
    expect(output).not.toContain('secret-canary');
    expect(JSON.parse(JSON.parse(output).body)).toEqual({ reached: true, used: 1, max: 1, remaining: 0 });
  });

  it('sanitizes alternate inventory formats and malformed API responses', async () => {
    const apply = req => req.set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').set('Cookie', 'session=alice');
    for (const [profile, expected] of [
      ['alternate', [{ instance: 'alternate.example', status: 'running', image: 'repo/image' }]],
      ['malformed', []],
    ]) {
      const called = await apply(send(rpc('tools/call', { name: 'get_instances', arguments: { query: { profile } } }))).expect(200);
      const output = called.body.result.content[0].text;
      expect(output).not.toContain('secret-canary');
      expect(JSON.parse(JSON.parse(output).body)).toEqual(expected);
    }
  });
  it('limits displayed inventory field lengths and omits secrets', async () => {
    const called = await send(rpc('tools/call', { name: 'get_instances', arguments: { query: { profile: 'long' } } }))
      .set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').set('Cookie', 'session=alice').expect(200);
    const output = called.body.result.content[0].text;
    expect(output).not.toContain('secret-canary');
    expect(JSON.parse(JSON.parse(output).body)).toEqual([{ instance: 'x'.repeat(256), status: 'running', image: 'repo/image' }]);
  });
  it('only exposes safe fields when template results use an array', async () => {
    const called = await send(rpc('tools/call', { name: 'get_templates', arguments: { query: { profile: 'array' } } }))
      .set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').set('Cookie', 'session=alice').expect(200);
    const output = called.body.result.content[0].text;
    expect(output).not.toContain('secret-canary');
    expect(JSON.parse(JSON.parse(output).body)).toEqual([{ name: 'demo', display_name: 'demo-image', aliases: [], image: 'demo-image', version: 'v1' }]);
  });
  it('does not expose malformed or primitive template responses', async () => {
    for (const profile of ['malformed', 'primitive']) {
      const called = await send(rpc('tools/call', { name: 'get_templates', arguments: { query: { profile } } }))
        .set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').set('Cookie', 'session=alice').expect(200);
      const output = called.body.result.content[0].text;
      expect(output).not.toContain('secret-canary');
      expect(JSON.parse(JSON.parse(output).body)).toEqual([]);
    }
  });
  it('includes disabled state and profile in sanitized templates', async () => {
    const called = await send(rpc('tools/call', { name: 'get_templates', arguments: { query: { profile: 'disabled' } } }))
      .set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').set('Cookie', 'session=alice').expect(200);
    expect(JSON.parse(JSON.parse(called.body.result.content[0].text).body)).toEqual([{ name: 'demo', display_name: 'demo-image', aliases: [], image: 'demo-image', version: '', profile: 'prod', enabled: false }]);
  });
  it('retains recognized error codes while hiding other response fields', async () => {
    const called = await send(rpc('tools/call', { name: 'post_delete', arguments: { body: { instance: 'limited' } } }))
      .set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').set('Cookie', 'session=alice').expect(200);
    const output = called.body.result.content[0].text;
    expect(JSON.parse(JSON.parse(output).body)).toEqual({ code: 'max_instances_reached' });
    expect(output).not.toContain('secret-canary');
  });
  it('does not expose failed API responses through the assistant', async () => {
    const apply = req => req.set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').set('Cookie', 'session=alice');
    const called = await apply(send(rpc('tools/call', { name: 'post_delete', arguments: { body: { instance: 'demo' } } }))).expect(200);
    const result = called.body.result;
    expect(result.isError).toBe(true);
    expect(JSON.parse(JSON.parse(result.content[0].text).body)).toEqual({ error: 'Request failed.' });
  });
  it('hides internal validation errors from browser assistant callers', async () => {
    const called = await send(rpc('tools/call', { name: 'delete_enroll_template_name', arguments: { path: { name: '..' } } }))
      .set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').set('Cookie', 'session=alice').expect(200);
    expect(called.body.result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Request failed.' }] });
  });
  it('sanitizes session and restart responses from the API', async () => {
    const apply = req => req.set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').set('Cookie', 'session=alice');
    const user = await apply(send(rpc('tools/call', { name: 'get_session_user', arguments: {} }))).expect(200);
    expect(JSON.parse(JSON.parse(user.body.result.content[0].text).body)).toEqual({ email: 'alice@example.com', admin: false });
    const restart = await apply(send(rpc('tools/call', { name: 'post_restart', arguments: { body: { instance: 'demo' } } }))).expect(200);
    expect(JSON.parse(JSON.parse(restart.body.result.content[0].text).body)).toEqual({ status: 'finished', events: ['requested', 'ready'] });
    expect(JSON.stringify(restart.body)).not.toContain('secret-canary');
    const timeout = await apply(send(rpc('tools/call', { name: 'post_restart', arguments: { body: { instance: 'timeout' } } }))).expect(200);
    expect(timeout.body.result.isError).toBe(true);
    expect(JSON.parse(JSON.parse(timeout.body.result.content[0].text).body)).toEqual({ status: 'timeout', events: ['requested', 'timeout'] });
    expect(JSON.stringify(timeout.body)).not.toContain('secret-canary');
  });
});
