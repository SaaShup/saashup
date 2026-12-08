const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const spec = require('./openapi');
const { version } = require('../package.json');

// Browser pages, login redirects, static assets and webhook receivers are not MCP operations.
const excludedTags = new Set(['Pages', 'Registry webhooks', 'Public API']);
const excludedPaths = new Set(['/login', '/logout', '/oidc/callback', '/openapi.json', '/api/error-pages/404', '/branding-assets/{file}']);

function operations() {
  return Object.entries(spec.paths).flatMap(([path, methods]) => Object.entries(methods)
    .filter(([method, op]) => method !== 'options' && !excludedPaths.has(path) && !op.tags.some((tag) => excludedTags.has(tag)))
    .map(([method, op]) => ({ path, method, op, name: `${method}_${path.replace(/[{}]/g, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '')}` })));
}

const ownerTools = new Set(['get_version', 'get_session_user', 'get_instances', 'get_templates', 'post_restart', 'post_delete', 'put_enroll_template_name', 'delete_enroll_template_name']);

function createMcpServer(callApi, { admin = true } = {}) {
  const server = new McpServer({ name: 'saashup', version });
  for (const { path, method, op, name } of operations()) {
    if (!admin && !ownerTools.has(name)) continue;
    const pathParams = op.parameters.filter((p) => p.in === 'path');
    const queryParams = op.parameters.filter((p) => p.in === 'query');
    const shape = {};
    if (pathParams.length) shape.path = z.object(Object.fromEntries(pathParams.map((p) => [p.name, z.string().min(1)]))).describe('Path parameters');
    if (queryParams.length) shape.query = z.object(Object.fromEntries(queryParams.map((p) => [p.name, z.string().optional()]))).optional().describe('Query parameters');
    if (op.requestBody) shape.body = z.record(z.string(), z.unknown()).optional().describe('JSON request body');
    server.registerTool(name, {
      description: `${op.summary}. ${op.description || ''} (${method.toUpperCase()} ${path})`,
      inputSchema: shape,
      annotations: { readOnlyHint: method === 'get' && path !== '/webhook', destructiveHint: method === 'delete' || path === '/webhook', openWorldHint: true },
    }, async (args) => {
      try {
        let target = path;
        for (const p of pathParams) {
          const value = args.path[p.name];
          if (value === '.' || value === '..') throw new Error('Invalid path parameter');
          target = target.replace(`{${p.name}}`, encodeURIComponent(value));
        }
        const params = { ...args.query };
        if (!admin && name === 'get_templates') {
          params.owner_only = 'true';
          delete params.include_workflows;
        }
        const query = new URLSearchParams(params).toString();
        const result = await callApi(method, target + (query ? `?${query}` : ''), args.body);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: result.status >= 400 };
      } catch (error) {
        return { content: [{ type: 'text', text: `Request failed: ${error.message}` }], isError: true };
      }
    });
  }
  return server;
}

function registerMcpRoutes(app, { oidcAuth, isAdminAllowed, adminAllowedEmails }) {
  app.use('/mcp', async (req, res) => {
    if (req.path !== '/') return res.status(404).json({ detail: 'not found' });
    if (req.headers.origin) return res.status(403).json({ detail: 'Browser origins are not supported by this endpoint' });
    if (!oidcAuth.enabled) return res.status(503).json({ detail: 'MCP requires OIDC bearer authentication' });
    if (!adminAllowedEmails?.length) return res.status(503).json({ detail: 'MCP requires a configured administrator allowlist' });
    if (!req.bearerAuthenticated) {
      res.set('WWW-Authenticate', 'Bearer');
      return res.status(401).json({ detail: 'A valid bearer token is required' });
    }
    if (!req.authUser?.email) return res.status(403).json({ detail: 'A verified email is required' });
    const admin = isAdminAllowed(req);
    const address = req.socket.localAddress?.includes(':') && !req.socket.localAddress.includes('.') ? '[::1]' : '127.0.0.1';
    const port = req.socket.localPort;
    const server = createMcpServer(async (method, target, body) => {
      const response = await fetch(`http://${address}:${port}${target}`, {
        method: method.toUpperCase(),
        headers: { authorization: req.headers.authorization, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(120000),
      });
      return { status: response.status, contentType: response.headers.get('content-type'), body: await response.text() };
    }, { admin });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
}

module.exports = { createMcpServer, operations, registerMcpRoutes };
