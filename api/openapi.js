const packageJson = require('../package.json');

// NetBox records and stored configuration are intentionally extensible: their fields
// depend on the upstream plugin and on the selected profile.
const object = { type: 'object', additionalProperties: true };
const string = { type: 'string' };
const json = (schema = object) => ({ 'application/json': { schema } });
const text = (type = 'text/html') => ({ [type]: { schema: string } });
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const query = (...names) => names.map((name) => ({ name, in: 'query', schema: string }));
const pathParams = (path) => [...path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => ({ name, in: 'path', required: true, schema: string }));
const paths = {};
function route(method, path, summary, options = {}) {
  const { tag = 'Application', admin = false, session = false, params = [], body, response = object, status = '200', description = 'Successful response', content = json(response), errors = [], note = '' } = options;
  const op = { tags: [tag], summary, ...(note && { description: note }), parameters: [...pathParams(path), ...params], responses: { [status]: { description, ...(content && { content }) } } };
  if (admin || session) {
    op.security = [{ SessionCookie: [] }, { KeycloakBearer: [] }];
    op.description = [note, admin ? 'Requires an administrator. When OIDC is enabled, an authenticated session is required.' : 'Requires a session when OIDC is enabled.'].filter(Boolean).join('\n\n');
    op.responses['403'] = { description: 'Access denied', content: text() };
  }
  if (body) op.requestBody = { description: 'JSON or URL-encoded form fields.', content: { ...json(body), 'application/x-www-form-urlencoded': { schema: body } } };
  for (const code of errors) op.responses[code] = { description: 'Request failed', content: json(ref('Error')) };
  (paths[path] ||= {})[method] = op;
}
const profile = query('profile', 'config_profile');
const profileTag = [...profile, ...query('tag')];
const operation = ref('OperationRequest');
const operationResponse = ref('OperationStatus');
const commonErrors = ['400', '502'];
route('get', '/version', 'Get application version', { tag: 'System', response: { type: 'object', properties: { name: string, version: string } } });
route('get', '/session/user', 'Get the current user and permissions', { tag: 'System', response: { type: 'object', properties: { email: string, user: string, name: string, admin: { type: 'boolean' }, public_image: { type: 'boolean' } }, additionalProperties: true } });
for (const [path, summary] of [['/login', 'Start sign-in'], ['/oidc/callback', 'Complete OIDC sign-in'], ['/logout', 'Sign out']]) route('get', path, summary, { tag: 'System', status: '302', content: null, description: 'Redirect' });
for (const [path, summary, admin] of [['/', 'Open catalog', false], ['/catalog', 'Open catalog', false], ['/catalog.html', 'Open catalog', false], ['/admin', 'Open administration', true], ['/admin.html', 'Open administration', true], ['/order', 'Open order page', false], ['/enroll', 'Open enrollment page', false], ['/enroll.html', 'Open enrollment page', false]]) route('get', path, summary, { tag: 'Pages', admin, session: !admin, content: text(), note: path.startsWith('/enroll') ? 'Enrollment also requires public image creation permission or administrator access.' : '' });
route('get', '/api/error-pages/404', 'Render the branded 404 page', { tag: 'Pages', status: '404', content: text() });
route('get', '/metrics', 'Get Prometheus metrics', { tag: 'System', content: text('text/plain') });
route('get', '/openapi.json', 'Get this OpenAPI document', { tag: 'System' });
for (const [path, summary] of [['/config', 'Get public configuration'], ['/admin/config', 'Get administrator configuration'], ['/admin/environment', 'Get environment variable settings'], ['/admin/brandings', 'List brandings'], ['/mail-settings', 'Get mail configuration status'], ['/portable-config', 'Export configuration']]) route('get', path, summary, { tag: 'Configuration', admin: path !== '/config' });
route('delete', '/config', 'Clear configuration', { tag: 'Configuration', admin: true });
route('get', '/admin/owner-policy', 'Get owner permissions', { tag: 'Configuration', admin: true });
route('put', '/admin/owner-policy', 'Update owner permissions', { tag: 'Configuration', admin: true, body: { type: 'object', required: ['view_instances', 'restart_instances', 'delete_instances', 'manage_templates'], properties: { view_instances: { type: 'boolean' }, restart_instances: { type: 'boolean' }, delete_instances: { type: 'boolean' }, manage_templates: { type: 'boolean' } } }, errors: ['400'] });
route('get', '/webhook', 'Save configuration from query parameters', { tag: 'Configuration', admin: true, params: query('profile', 'config_profile', 'profiles', 'customer_name', 'netbox', 'token', 'proxy', 'domain', 'tag', 'enrollment_limit', 'max_templates', 'max_instances', 'owner_env_var', 'cloudflare_filter', 'smtp_config'), note: 'This GET request changes the stored configuration. Avoid sharing URLs containing credentials.' });
route('post', '/portable-config', 'Import configuration', { tag: 'Configuration', admin: true, body: { type: 'object', properties: { config: object, profiles: object }, additionalProperties: true } });
route('post', '/admin/error-page-branding', 'Select error page branding', { tag: 'Configuration', admin: true, body: { type: 'object', properties: { name: string } }, errors: ['400'] });
route('post', '/admin/brandings', 'Create or update branding', { tag: 'Configuration', admin: true, body: { type: 'object', required: ['name'], properties: { name: string, logo_upload: string, background_upload: string, logo_remove: { type: 'boolean' }, background_remove: { type: 'boolean' } }, additionalProperties: true }, errors: ['400', '409'] });
route('delete', '/admin/brandings/{name}', 'Delete branding', { tag: 'Configuration', admin: true });
route('get', '/branding-assets/{file}', 'Get a branding image', { tag: 'Configuration', content: { 'image/webp': { schema: { type: 'string', format: 'binary' } } }, errors: ['404'] });
route('get', '/registry-webhook-secret', 'Get registry webhook secrets', { tag: 'Configuration', admin: true, params: query('template', 'image') });
route('post', '/test-email', 'Send a test email', { tag: 'Configuration', admin: true, body: object, errors: ['500'] });
route('get', '/logs', 'Get operation logs', { tag: 'System', content: text() });
route('delete', '/logs', 'Clear operation logs', { tag: 'System', admin: true });
route('get', '/templates', 'Get templates and optionally workflows', { tag: 'Templates', params: [...profile, ...query('owner_only', 'enroll', 'include_workflows')] });
route('post', '/templates', 'Save templates and workflows', { tag: 'Templates', admin: true, params: [...profile, ...query('include_workflows')], body: object, errors: ['409', '502'] });
route('delete', '/enroll/template/{name}', 'Delete an owned enrollment template', { tag: 'Templates', params: profile, errors: ['400', '401', '403', '404', '409', '502'] });
route('put', '/enroll/template/{name}', 'Update an owned enrollment template', { tag: 'Templates', session: true, params: profile, body: object, errors: ['400', '401', '403', '404', '502'] });
route('get', '/admin/users', 'List users and usage', { tag: 'Users', admin: true, params: profile, errors: ['502'] });
route('put', '/admin/users/{email}/templates/{template}/limit', 'Set a user template limit', { tag: 'Users', admin: true, body: { type: 'object', properties: { max_instances: { type: 'integer', nullable: true } } }, errors: ['400'] });
route('delete', '/admin/users/{email}/templates/{template}/limit', 'Clear a user template limit', { tag: 'Users', admin: true, errors: ['400'] });
for (const [path, summary, params] of [['/instances', 'List containers', profileTag], ['/images', 'List images', profileTag], ['/containers-count', 'Count containers for an image', [...profileTag, ...query('image', 'version')]], ['/registry/lookup', 'Look up an image in a registry', query('image', 'ref')], ['/report/images', 'Get image report', profile], ['/order/limit', 'Get order usage and limit', [...profile, ...query('template', 'pending')]], ['/enroll/limit', 'Get enrollment usage and limit', [...profile, ...query('owner_only', 'all')]]]) route('get', path, summary, { tag: 'Inventory', params, admin: path === '/report/images', response: path === '/instances' || path === '/images' ? { type: 'array', items: object } : path === '/containers-count' ? { type: 'object', properties: { count: { type: 'integer' } } } : object, errors: ['502'] });
for (const method of ['get', 'post']) route(method, '/test', 'Test NetBox connection', { tag: 'Inventory', admin: true, params: profile, ...(method === 'post' && { body: object }) });
const publicNote = 'Requires an allowed Origin/Referer or the configured public API secret (X-Public-Api-Secret header or public_api_secret query parameter). Registry checks without an Origin are allowed when the public API is configured. An invalid supplied secret is rejected.';
route('get', '/registry/check', 'Check whether a registry image exists', { tag: 'Public API', params: query('image', 'ref', 'public_api_secret'), note: publicNote, errors: ['401', '403', '502'] });
route('post', '/contact', 'Send a contact message', { tag: 'Public API', params: query('public_api_secret'), body: object, note: publicNote + ' Turnstile verification may be required by configuration.', errors: ['401', '403', '502'] });
for (const path of ['/registry/check', '/contact']) route('options', path, 'Public API CORS preflight', { tag: 'Public API', status: '204', content: null, note: publicNote, errors: ['401', '403'] });
for (const [path, summary] of [['/create', 'Create an instance'], ['/recreate', 'Recreate containers'], ['/restart', 'Start, stop, restart, or kill containers'], ['/delete', 'Delete containers'], ['/refresh-hosts', 'Refresh Docker hosts']]) {
  route('post', path, summary, { tag: 'Operations', admin: ['/recreate', '/refresh-hosts'].includes(path), session: ['/create', '/restart', '/delete'].includes(path), body: operation, status: '202', response: operationResponse, description: 'Operation requested', errors: ['400', '403', '409', '429', '502'], note: path === '/restart' || path === '/delete' ? 'Owners may act on one owned instance when enabled by policy. Bulk operations require administrator access. Set wait to true when deleting to wait for completion.' : path === '/create' ? 'Set wait to true to wait for completion; a completed request returns 200, and creation may return 422 if the instance is not ready.' : 'The operation runs asynchronously after the response.' });
  if (path === '/create' || path === '/delete') paths[path].post.responses['200'] = { description: 'Operation finished', content: json(operationResponse) };
}
paths['/create'].post.responses['422'] = { description: 'Instance creation failed', content: json(operationResponse) };
for (const path of ['/registry-webhook/{profile}', '/registry-webhook/{profile}/{secret}', '/registry-webhook/{profile}/{template}/{secret}']) route('post', path, 'Accept a registry event', { tag: 'Registry webhooks', params: [...query(...['secret', 'template', 'images_to_keep'].filter((name) => !path.includes(`{${name}}`))), { name: 'X-Saashup-Webhook-Secret', in: 'header', schema: string }], body: object, status: '202', response: operationResponse, description: 'Event accepted for asynchronous processing', errors: ['403'], note: 'Authenticate with the configured webhook secret in the path, query string, or X-Saashup-Webhook-Secret header. Processing happens after the response.' });

module.exports = {
  openapi: '3.0.3',
  info: { title: 'SaaShup API', version: packageJson.version, description: 'HTTP interface for SaaShup. Authentication and public API availability depend on deployment configuration. Additional static files may be served from public/.' },
  paths,
  components: { securitySchemes: { SessionCookie: { type: 'apiKey', in: 'cookie', name: 'saashup_session', description: 'OIDC browser session.' }, KeycloakBearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'Keycloak access token for the configured OIDC_BEARER_AUDIENCE. Requires OIDC to be enabled.' } }, schemas: {
    Error: { type: 'object', properties: { code: string, detail: string, error: string, payload: {} }, additionalProperties: true },
    OperationStatus: { type: 'object', properties: { status: string }, additionalProperties: true },
    OperationRequest: { type: 'object', description: 'Operation and profile fields. Form submissions often encode booleans as strings.', properties: { profile: string, config_profile: string, instance: string, image: string, version: string, tag: string, wait: { oneOf: [{ type: 'boolean' }, string] }, order_request: string, enroll_request: string, order_template: string, template_name: string, restart_mode: string, restart_version: string, operate_action: { type: 'string', enum: ['start', 'stop', 'restart', 'kill'] } }, additionalProperties: true },
  } },
};
