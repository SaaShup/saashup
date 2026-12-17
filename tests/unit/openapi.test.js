const request = require('supertest');
const { app } = require('../../server');
const spec = require('../../api/openapi');
const { openapiForOidc } = require('../../api/openapi-config');

describe('OpenAPI document', () => {
  it('advertises discovery only when OIDC bearer authentication is enabled', () => {
    const config = { enabled: true, issuerUrl: 'https://identity.example/realms/test/', bearerAudience: 'saashup-api' };
    const configured = openapiForOidc(config);
    expect(configured.components.securitySchemes.OpenIdConnect).toMatchObject({
      type: 'openIdConnect',
      openIdConnectUrl: 'https://identity.example/realms/test/.well-known/openid-configuration',
    });
    expect(configured.paths['/create'].post.security).toContainEqual({ OpenIdConnect: [] });
    expect(configured.paths['/version'].get.security).toBeUndefined();
    expect(openapiForOidc({ ...config, bearerAudience: '' }).components.securitySchemes.OpenIdConnect).toBeUndefined();
    expect(openapiForOidc({ ...config, enabled: false }).components.securitySchemes.OpenIdConnect).toBeUndefined();
    expect(spec.components.securitySchemes.OpenIdConnect).toBeUndefined();
  });
  it('serves Swagger UI and its locally hosted assets', async () => {
    const page = await request(app).get('/api-docs/').expect('Content-Type', /html/).expect(200);
    expect(page.text).toContain('swagger-ui-init.js');
    const init = await request(app).get('/api-docs/swagger-ui-init.js').expect(200);
    expect(init.text).toContain('../openapi.json');
    await request(app).get('/api-docs/swagger-ui-bundle.js').expect(200);
  });

  it('serves public MCP documentation with actual tool schemas', async () => {
    await request(app).get('/mcp-docs.html').expect('Content-Type', /html/).expect(200);
    const response = await request(app).get('/mcp-tools.json').expect(200);
    const tools = response.body.tools;
    expect(tools.find(tool => tool.name === 'get_instances')).toMatchObject({ access: 'authenticated user (subject to ownership)', inputSchema: { type: 'object' } });
    expect(tools.find(tool => tool.name === 'publish_project')).toMatchObject({ access: 'administrator', available: expect.any(Boolean), inputSchema: { type: 'object' } });
    expect(tools.some(tool => tool.name.startsWith('post_assistant_projects'))).toBe(false);
  });

  it('serves the versioned specification', async () => {
    const response = await request(app).get('/openapi.json').expect('Content-Type', /json/).expect(200);
    expect(response.body.openapi).toBe('3.0.3');
    expect(response.body.info.version).toBe(require('../../package.json').version);
    expect(response.body.paths['/create'].post.responses['202']).toBeDefined();
  });

  it('uses unique parameter names within each operation', () => {
    for (const [path, methods] of Object.entries(spec.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        const names = (operation.parameters || []).map((parameter) => parameter.name);
        expect(new Set(names).size, `${method.toUpperCase()} ${path}`).toBe(names.length);
      }
    }
  });

  it('documents template redaction and owner instance actions', () => {
    expect(spec.paths['/templates'].get.description).toMatch(/profile identifiers only/);
    expect(spec.paths['/restart'].post.description).toMatch(/wait to true/);
    expect(spec.paths['/delete'].post.description).toMatch(/recorded DNS label/);
    expect(spec.paths['/delete'].post.responses['404']).toBeDefined();
    expect(spec.components.schemas.OperationRequest.properties.delete_mode.description).toMatch(/administrator/);
  });

  it('documents every explicitly registered route and method', () => {
    for (const layer of app.router.stack) {
      if (!layer.route) continue;
      for (const routePath of [].concat(layer.route.path)) {
        const path = routePath.replace(/:([a-zA-Z_]+)/g, '{$1}');
        for (const method of Object.keys(layer.route.methods)) {
          expect(spec.paths[path]?.[method], `${method.toUpperCase()} ${path}`).toBeDefined();
        }
      }
    }
  });
});
