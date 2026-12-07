const request = require('supertest');
const { app } = require('../../server');
const spec = require('../../api/openapi');

describe('OpenAPI document', () => {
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
