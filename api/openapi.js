const packageJson = require('../package.json');

// PaaShup records and stored configuration are intentionally extensible: their fields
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
route('get', '/admin/payments', 'Open payment administration', { tag: 'Payments', admin: true, status: '302', content: null, description: 'Redirect' });
route('get', '/admin/payment-settings', 'Get Stripe configuration status', { tag: 'Payments', admin: true });
route('post', '/admin/payment-settings', 'Save Stripe configuration', { tag: 'Payments', admin: true, body: object });
route('post', '/admin/payment-settings/test', 'Test Stripe connection', { tag: 'Payments', admin: true, body: object });
route('get', '/payment-methods', 'Open payment methods', { tag: 'Pages', session: true, content: text() });
route('get', '/payment/cards', 'List buyer cards and billing details', { tag: 'Payments', session: true });
route('get', '/payment/order-readiness', 'Check whether payment details are ready for ordering', { tag: 'Payments', session: true });
for (const [path, summary] of [['/payment/setup', 'Start card setup'], ['/payment/setup/confirm', 'Confirm card setup'], ['/payment/cards/default', 'Choose default card'], ['/payment/cards/remove', 'Remove card'], ['/payment/billing', 'Update billing details']]) route('post', path, summary, { tag: 'Payments', session: true, body: object });
route('get', '/payment/customer', 'Get the signed-in buyer’s Stripe association', { tag: 'Payments', session: true, note: 'Requires a browser session with a verified email and stable OIDC identity.' });
route('get', '/payment/upcoming', 'Get the current month’s recorded peak usage', { tag: 'Payments', session: true, note: 'An incomplete estimate based on UTC daily snapshots; this is not a Stripe invoice.' });
route('post', '/payment/pay-now', 'Open a Stripe invoice for payment after all owned instances are deleted', { tag: 'Payments', session: true, body: object });
route('get', '/payment/history', 'Get past monthly recorded peak usage', { tag: 'Payments', session: true, note: 'Estimates based on UTC daily snapshots, not Stripe invoices or payments.' });
route('get', '/payment/invoices', 'List the signed-in buyer’s Stripe invoices', { tag: 'Payments', session: true });
route('post', '/payment/customer', 'Create the signed-in buyer’s Stripe association', { tag: 'Payments', session: true, body: object, note: 'Creates a Stripe customer only if no association exists for this identity and Stripe account.' });
route('get', '/version', 'Get application version', { tag: 'System', response: { type: 'object', properties: { name: string, version: string } } });
route('get', '/session/user', 'Get the current user and permissions', { tag: 'System', response: { type: 'object', properties: { email: string, user: string, name: string, admin: { type: 'boolean' }, public_image: { type: 'boolean' } }, additionalProperties: true } });
for (const [path, summary] of [['/login', 'Start sign-in'], ['/oidc/callback', 'Complete OIDC sign-in'], ['/logout', 'Sign out']]) route('get', path, summary, { tag: 'System', status: '302', content: null, description: 'Redirect' });
for (const [path, summary, admin] of [['/', 'Open catalog', false], ['/catalog', 'Open catalog', false], ['/catalog.html', 'Open catalog', false], ['/admin', 'Open administration', true], ['/admin.html', 'Open administration', true], ['/order', 'Open order page', false], ['/enroll', 'Open enrollment page', false], ['/enroll.html', 'Open enrollment page', false]]) route('get', path, summary, { tag: 'Pages', admin, session: !admin, content: text(), note: path.startsWith('/enroll') ? 'Enrollment also requires public image creation permission or administrator access.' : '' });
for (const path of ['/assistant', '/assistant.html']) route('get', path, 'Open the local AI assistant', { tag: 'Pages', session: true, content: text() });
route('post', '/assistant/ai/config', 'Get assistant provider availability', { tag: 'Pages', session: true, note: 'Requires a same-origin browser session.' });
route('post', '/assistant/ai/usage', 'Get assistant request usage', { tag: 'Pages', session: true, note: 'Requires a same-origin browser session.' });
route('post', '/assistant/ai/chat', 'Stream an assistant response', { tag: 'Pages', session: true, body: object, content: text('text/plain'), note: 'Requires a same-origin browser session. Changes require separate user confirmation.' });
route('post', '/assistant/ai/pending', 'List proposed assistant actions', { tag: 'Pages', session: true, note: 'Requires a same-origin browser session.' });
route('post', '/assistant/ai/action', 'Confirm or cancel a proposed assistant action', { tag: 'Pages', session: true, body: object, note: 'Requires a same-origin browser session and an unexpired action proposal.' });
for (const path of ['/assistant/ai/config', '/assistant/ai/usage', '/assistant/ai/chat', '/assistant/ai/pending', '/assistant/ai/action']) paths[path].post.security = [{ SessionCookie: [] }];
route('post', '/assistant/projects/upload', 'Upload a project ZIP', { tag: 'Pages', admin: true, params: [{ name: 'name', in: 'query', required: true, schema: string }], status: '201', note: 'Requires an administrator bearer token or a same-origin administrator browser session. ZIP uploads are limited to 50 MiB.', errors: ['400', '401', '403', '413', '415'] });
paths['/assistant/projects/upload'].post.requestBody = { required: true, content: { 'application/zip': { schema: { type: 'string', format: 'binary' } } } };
paths['/assistant/projects/upload'].post.security = [{ SessionCookie: [] }, { KeycloakBearer: [] }];
for (const [action, summary] of [['repository', 'Create or reuse the project repository'], ['commit', 'Commit project files'], ['build', 'Build the project image'], ['release', 'Publish the project release'], ['enroll', 'Enroll the project image and create an instance'], ['status', 'Get project deployment status']]) {
  const path = `/assistant/projects/{id}/${action}`;
  route('post', path, summary, { tag: 'Pages', admin: true, note: 'Requires an administrator bearer token or same-origin administrator browser session and a project owned by the signed-in user.', errors: ['401', '403', '404', '409'] });
  paths[path].post.security = [{ SessionCookie: [] }, { KeycloakBearer: [] }];
}
route('get', '/admin/assistant-settings', 'Get assistant configuration status', { tag: 'Pages', admin: true });
route('get', '/admin/publisher-status', 'Get publisher provisioning status', { tag: 'Pages', admin: true });
route('post', '/admin/assistant-settings', 'Save assistant configuration', { tag: 'Pages', admin: true, body: object, note: 'Requires a same-origin request. Existing API keys are not returned.' });
route('get', '/api/error-pages/404', 'Render the branded 404 page', { tag: 'Pages', status: '404', content: text() });
route('get', '/metrics', 'Get Prometheus metrics', { tag: 'System', content: text('text/plain') });
route('get', '/openapi.json', 'Get this OpenAPI document', { tag: 'System' });
route('get', '/mcp-tools.json', 'Get the public MCP tool reference', { tag: 'Pages' });
route('get', '/.well-known/oauth-protected-resource/mcp', 'Discover MCP authorization configuration', {
  tag: 'System',
  response: { type: 'object', required: ['resource', 'authorization_servers', 'bearer_methods_supported'], properties: { resource: { type: 'string', format: 'uri' }, authorization_servers: { type: 'array', items: { type: 'string', format: 'uri' } }, bearer_methods_supported: { type: 'array', items: string } } },
  errors: ['503'],
  note: 'Public OAuth protected resource metadata. Available when OIDC, the public URL and bearer audience are configured.',
});
for (const [path, summary] of [['/config', 'Get public configuration'], ['/admin/config', 'Get administrator configuration'], ['/admin/environment', 'Get environment variable settings'], ['/admin/brandings', 'List brandings'], ['/mail-settings', 'Get mail configuration status'], ['/portable-config', 'Export configuration']]) route('get', path, summary, { tag: 'Configuration', admin: path !== '/config' });
route('get', '/admin/authentication-settings', 'Get authentication settings', { tag: 'Pages', admin: true });
route('get', '/admin/forge-settings', 'Get Forge settings', { tag: 'Pages', admin: true });
route('post', '/admin/forge-settings', 'Save Forge settings', { tag: 'Pages', admin: true, body: object, errors: ['400', '403', '415'] });
route('delete', '/config', 'Clear configuration', { tag: 'Configuration', admin: true });
route('get', '/webhook', 'Save configuration from query parameters', { tag: 'Configuration', admin: true, params: query('profile', 'config_profile', 'profiles', 'customer_name', 'netbox', 'token', 'proxy', 'domain', 'tag', 'enrollment_limit', 'max_templates', 'max_instances', 'owner_env_var', 'cloudflare_filter', 'smtp_config'), note: 'This GET request changes the stored configuration. Avoid sharing URLs containing credentials.' });
route('post', '/webhook', 'Save profile configuration', { tag: 'Configuration', admin: true, body: object, note: 'Omit token to keep the existing token; responses contain only a token hint.' });
route('post', '/portable-config', 'Import configuration', { tag: 'Configuration', admin: true, body: { type: 'object', properties: { config: object, profiles: object }, additionalProperties: true } });
route('post', '/admin/error-page-branding', 'Select error page branding', { tag: 'Configuration', admin: true, body: { type: 'object', properties: { name: string } }, errors: ['400'] });
route('post', '/admin/brandings', 'Create or update branding', { tag: 'Configuration', admin: true, body: { type: 'object', required: ['name'], properties: { name: string, logo_upload: string, background_upload: string, logo_remove: { type: 'boolean' }, background_remove: { type: 'boolean' } }, additionalProperties: true }, errors: ['400', '409'] });
route('delete', '/admin/brandings/{name}', 'Delete branding', { tag: 'Configuration', admin: true });
route('get', '/branding-assets/{file}', 'Get a branding image', { tag: 'Configuration', content: { 'image/webp': { schema: { type: 'string', format: 'binary' } } }, errors: ['404'] });
route('get', '/registry-webhook-secret', 'Get a template registry webhook password', { tag: 'Configuration', admin: true, params: query('template', 'image'), errors: ['401', '403', '503'] });
route('post', '/test-email', 'Send a test email', { tag: 'Configuration', admin: true, body: object, errors: ['500'] });
route('get', '/logs', 'Get operation logs', { tag: 'System', admin: true, content: text('text/plain') });
route('delete', '/logs', 'Clear operation logs', { tag: 'System', admin: true });
route('get', '/templates', 'Get templates and optionally workflows', { tag: 'Templates', session: true, params: [...profile, ...query('owner_only', 'enroll', 'include_workflows')], errors: ['401', '503'], note: 'Administrators receive full template and workflow details. Other authenticated users receive template names and profile identifiers only.' });
route('post', '/templates', 'Save templates and workflows', { tag: 'Templates', admin: true, params: [...profile, ...query('include_workflows')], body: object, errors: ['409', '502'] });
route('delete', '/enroll/template/{name}', 'Delete an owned enrollment template', { tag: 'Templates', params: profile, errors: ['400', '401', '403', '404', '409', '502'] });
route('put', '/enroll/template/{name}', 'Update an owned enrollment template', { tag: 'Templates', session: true, params: profile, body: object, errors: ['400', '401', '403', '404', '502'] });
route('get', '/admin/users', 'List users and usage', { tag: 'Users', admin: true, params: profile, errors: ['502'] });
route('put', '/admin/users/{email}/templates/{template}/limit', 'Set a user template limit', { tag: 'Users', admin: true, body: { type: 'object', properties: { max_instances: { type: 'integer', nullable: true } } }, errors: ['400'] });
route('delete', '/admin/users/{email}/templates/{template}/limit', 'Clear a user template limit', { tag: 'Users', admin: true, errors: ['400'] });
for (const [path, summary, params] of [['/instances', 'List containers', profileTag], ['/images', 'List images', profileTag], ['/containers-count', 'Count containers for an image', [...profileTag, ...query('image', 'version')]], ['/registry/lookup', 'Look up an image in a registry', query('image', 'ref')], ['/report/images', 'Get image report', profile], ['/order/limit', 'Get order usage and limit', [...profile, ...query('template', 'pending')]], ['/enroll/limit', 'Get enrollment usage and limit', [...profile, ...query('owner_only', 'all')]]]) route('get', path, summary, { tag: 'Inventory', params, admin: path === '/report/images', session: path === '/instances', response: path === '/instances' || path === '/images' ? { type: 'array', items: object } : path === '/containers-count' ? { type: 'object', properties: { count: { type: 'integer' } } } : object, errors: ['502'] });
for (const method of ['get', 'post']) route(method, '/test', 'Test PaaShup connection', { tag: 'Inventory', admin: true, params: profile, ...(method === 'post' && { body: object }) });
const publicNote = 'Requires an allowed Origin/Referer or the configured public API secret (X-Public-Api-Secret header or public_api_secret query parameter). Registry checks without an Origin are allowed when the public API is configured. An invalid supplied secret is rejected.';
route('get', '/registry/check', 'Check whether a registry image exists', { tag: 'Public API', params: query('image', 'ref', 'public_api_secret'), note: publicNote, errors: ['401', '403', '502'] });
route('post', '/contact', 'Send a contact message', { tag: 'Public API', params: query('public_api_secret'), body: object, note: publicNote + ' Turnstile verification may be required by configuration.', errors: ['401', '403', '502'] });
for (const path of ['/registry/check', '/contact']) route('options', path, 'Public API CORS preflight', { tag: 'Public API', status: '204', content: null, note: publicNote, errors: ['401', '403'] });
for (const [path, summary] of [['/create', 'Create an instance'], ['/recreate', 'Recreate containers'], ['/restart', 'Start, stop, restart, or kill containers'], ['/delete', 'Delete containers'], ['/refresh-hosts', 'Refresh Docker hosts']]) {
  route('post', path, summary, { tag: 'Operations', admin: ['/recreate', '/refresh-hosts'].includes(path), session: ['/create', '/restart', '/delete'].includes(path), body: operation, status: '202', response: operationResponse, description: 'Operation requested', errors: ['400', '403', '409', '429', '502'], note: path === '/restart' || path === '/delete' ? 'Owners may act on one owned instance. Bulk operations require administrator access. Set wait to true to wait for an individual instance restart or deletion; restart returns 504 if readiness is not verified.' : path === '/create' ? 'For enrollment, call get_config to list available profiles: use the only profile automatically, ask the user to select when there are multiple profiles, and report when none exist. Include the chosen profile. Enrollment requires an explicit existing image version tag other than latest; never use an untagged image (which defaults to latest). Verify a suitable published tag, or ask the user to provide one. For a web image, set port_value to its actual internal listening port (for example "80" for the standard nginx image); check the image documentation or configuration, and ask the user if unknown. This is the container port, not a public host port. Orders require an existing enabled template with an image and version. Order requests cannot specify mounts; the server uses mounts from the saved template. Set wait to true to wait for completion; a completed request returns 200, and creation may return 422 if the instance is not ready.' : 'The operation runs asynchronously after the response.' });
  if (path === '/create' || path === '/delete') paths[path].post.responses['200'] = { description: 'Operation finished', content: json(operationResponse) };
}
for (const [method, path] of [['get', '/instances'], ...['/restart', '/delete', '/recreate', '/refresh-hosts'].map((path) => ['post', path])]) {
  paths[path][method].description = [paths[path][method].description, 'Requires OIDC authentication. Administrator access requires a configured ADMIN_ALLOWED_EMAILS entry; owners are limited to their own instances where applicable.'].filter(Boolean).join('\n\n');
  paths[path][method].responses['401'] = { description: 'Authentication required', content: json(ref('Error')) };
  paths[path][method].responses['503'] = { description: 'OIDC authentication is disabled', content: json(ref('Error')) };
}
paths['/restart'].post.responses['200'] = { description: 'Instance restart verified', content: json(operationResponse) };
paths['/restart'].post.responses['504'] = { description: 'Instance restart was not verified before timeout', content: json(object) };
paths['/delete'].post.description += '\n\nFor owner requests, instance must exactly match a name or display value on the uniquely matched owned container, or its recorded DNS label. DNS cleanup uses the recorded DNS label; without one, DNS cleanup is skipped. Owner requests cannot delete volumes.';
paths['/delete'].post.responses['404'] = { description: 'Instance not found, ambiguous, or not owned by the caller', content: json(ref('Error')) };
paths['/restart'].post.responses['404'] = { description: 'Instance not found, ambiguous, or not owned by the caller', content: json(ref('Error')) };
paths['/create'].post.responses['422'] = { description: 'Instance creation failed', content: json(operationResponse) };
paths['/recreate'].post.description += '\n\nSet wait to true to wait for all matching instances to become ready. A completed upgrade returns 200; no matching instances or an incomplete upgrade returns 422. Image and version are required when waiting.';
paths['/recreate'].post.responses['200'] = { description: 'All matching instances are ready', content: json(operationResponse) };
paths['/recreate'].post.responses['422'] = { description: 'No matching instances or upgrade incomplete', content: json(operationResponse) };
for (const path of ['/registry-webhook/{profile}', '/registry-webhook/{profile}/{secret}', '/registry-webhook/{profile}/{template}/{secret}']) route('post', path, 'Accept a registry event', { tag: 'Registry webhooks', params: [...query(...['secret', 'template', 'images_to_keep', 'delay'].filter((name) => !path.includes(`{${name}}`))), { name: 'X-Saashup-Webhook-Secret', in: 'header', schema: string }], body: object, status: '202', response: operationResponse, description: 'Event accepted for asynchronous processing', errors: ['400', '403', '503'], note: 'Authenticate with the template webhook password in the path, query string, or X-Saashup-Webhook-Secret header. Set delay to whole seconds from 0 to 600, optionally followed by s. Delayed work is held in memory and is lost on restart.' });

module.exports = {
  openapi: '3.0.3',
  info: { title: 'SaaShup API', version: packageJson.version, description: 'HTTP interface for SaaShup. Authentication and public API availability depend on deployment configuration. Additional static files may be served from public/.' },
  paths,
  components: { securitySchemes: { SessionCookie: { type: 'apiKey', in: 'cookie', name: 'saashup_session', description: 'OIDC browser session.' }, KeycloakBearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'Keycloak access token for the configured OIDC_BEARER_AUDIENCE. Requires OIDC to be enabled.' } }, schemas: {
    Error: { type: 'object', properties: { code: string, detail: string, error: string, payload: {} }, additionalProperties: true },
    OperationStatus: { type: 'object', properties: { status: string }, additionalProperties: true },
    OperationRequest: { type: 'object', description: 'Operation and profile fields. Form submissions often encode booleans as strings.', properties: { profile: { ...string, description: 'Configuration profile name. For enrollment use the sole available profile automatically; if multiple profiles are available ask the user to choose one.' }, config_profile: { ...string, description: 'Alternative configuration profile name.' }, instance: { ...string, description: 'Exact instance name.' }, dns_name: { ...string, description: 'DNS name for a new instance, when applicable.' }, image: { ...string, description: 'Image name; for orders it must match the saved template.' }, version: { ...string, description: 'Image version tag; enrollment requires an explicit existing tag other than latest. Untagged image references default to latest. For orders it must match the saved template.' }, tag: { ...string, description: 'Host tag filter, when applicable.' }, wait: { oneOf: [{ type: 'boolean' }, string], description: 'Wait for completion where supported.' }, order_request: { oneOf: [{ type: 'boolean' }, string], description: 'Set to true when creating an instance from an order template.' }, enroll_request: { oneOf: [{ type: 'boolean' }, string], description: 'Set to true for an enrollment request.' }, order_template: { ...string, description: 'Name of an existing enabled order template.' }, template_name: { ...string, description: 'Enrollment template name.' }, port_value: { oneOf: [string, { type: 'array', items: string }], description: 'Internal container listening port for the application, as a string (for example "80" for standard nginx). The first port is used by Traefik. For web enrollment determine it from the image documentation or configuration, or ask the user; do not use the external host port or invent a port.' }, traefik: { oneOf: [{ type: 'boolean' }, string], description: 'Enable Traefik routing; use the application internal listening port in port_value.' }, restart_mode: { ...string, description: 'Use instance for an individual instance action.' }, delete_mode: { ...string, description: 'Use instance for a single instance; image mode requires administrator access.' }, restart_version: { ...string, description: 'Image version used by upgrade operations.' }, operate_action: { ...string, description: 'Instance action: start, stop, restart, or kill.' } }, additionalProperties: true },
  } },
};
