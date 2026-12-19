const configHelpers = require("../../api/config");

function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? JSON.parse(JSON.stringify(value))
    : {};
}

function mockResponse() {
  return {
    body: undefined,
    statusCode: 200,
    headers: {},
    attachmentName: "",
    attachment(name) {
      this.attachmentName = name;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    type(value) {
      this.headers.type = value;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
  };
}

function createRoutes(overrides = {}) {
  const routes = {};
  const middleware = [];
  let state = {
    config: {},
    templates: {},
    workflows: {},
    logs: "",
  };
  const app = {
    use(handler) { middleware.push(handler); },
    delete(path, ...handlers) {
      routes[`DELETE ${path}`] = handlers.at(-1);
    },
    get(path, ...handlers) {
      routes[`GET ${path}`] = handlers.at(-1);
    },
    options(path, ...handlers) {
      routes[`OPTIONS ${path}`] = handlers.at(-1);
    },
    post(path, ...handlers) {
      routes[`POST ${path}`] = handlers.at(-1);
    },
    put(path, ...handlers) {
      routes[`PUT ${path}`] = handlers.at(-1);
    },
  };
  const defaultDependencies = {
    oidcAuth: { loginRequired: (_req, _res, next) => next() },
    authorization: { email: () => 'owner@example.com', isAdmin: () => true, isProtectedAdmin: () => true, policy: () => ({ view_instances: true, restart_instances: true, manage_templates: true }) },
    appOwnerEmail: "",
    authUserFromRequest: () => ({ email: "owner@example.com" }),
    maxInstancesValue: (value) => Number(value || 0),
    parseProfiles: (value) => {
      if (!value) return {};
      if (typeof value === "object" && !Array.isArray(value)) return value;
      return JSON.parse(value);
    },
    plainObject,
    profilesWithSingleDefault: (profiles) => profiles,
    publicApiGuard: (_req, _res, next) => next && next(),
    readState: () => state,
    registrySecretForTemplate: () => "",
    registryWebhookSecret: "",
    requireAdmin: (_req, _res, next) => next && next(),
    isAdminAllowed: () => true,
    selectedProfileConfig: () => ({}),
    sendContactEmail: async () => ({}),
    sendTestEmail: async () => ({}),
    syncTemplatesToPaaShupConfigContext: async () => null,
    templatesForRequest: async () => state.templates,
    templatesWithCreatorEmails: (templates) => templates,
    verifyContactTurnstile: async () => {},
    writeState: (updater) => {
      state = updater(state);
      return state;
    },
    workflowsForRequest: async () => state.workflows,
  };

  configHelpers.registerConfigRoutes(app, { ...defaultDependencies, ...overrides });
  return {
    routes,
    middleware,
    getState: () => state,
    setState: (nextState) => { state = nextState; },
  };
}

test('new profile defaults resources while existing profiles stay unlimited', async () => {
  const fixture = createRoutes();
  fixture.setState({ config: { profiles: { old: { tag: 'old' } } } });
  await fixture.routes['POST /webhook']({ method: 'POST', body: { profile: 'old', profiles: { old: { tag: 'old' } } } }, mockResponse());
  expect(fixture.getState().config.profiles.old).toMatchObject({ cpu_limit: 0, memory_limit: 0 });
  expect(fixture.getState().config.profiles.old.enrollment_instance_limit).toBeNull();
  await fixture.routes['POST /webhook']({ method: 'POST', body: { profile: 'new', profiles: { old: { tag: 'old', cpu_limit: 0, memory_limit: 0 }, new: { tag: 'new' } } } }, mockResponse());
  expect(fixture.getState().config.profiles.new).toMatchObject({ cpu_limit: 0.25, memory_limit: 268435456 });
  expect(fixture.getState().config.profiles.new.enrollment_instance_limit).toBe(5);
  const response = mockResponse();
  await fixture.routes['POST /webhook']({ method: 'POST', body: { profile: 'new', profiles: { new: { cpu_limit: 0.3 } } } }, response);
  expect(response.statusCode).toBe(400);
  expect(fixture.getState().config.profiles.new.cpu_limit).toBe(0.25);
});

test('profile saves and imports wait for shared storage discovery to finish', async () => {
  const sharedStorage = { isInitializing: () => true, pendingError: () => null, readScope: () => null };
  const fixture = createRoutes({ sharedStorage });
  fixture.setState({ config: { profiles: { prod: { netbox: 'https://paashup.example' } } } });
  for (const [route, req] of [
    ['POST /webhook', { method: 'POST', body: { profile: 'prod', profiles: { prod: {} } } }],
    ['POST /portable-config', { body: { profiles: { prod: {} } } }],
  ]) {
    const res = mockResponse(); await fixture.routes[route](req, res);
    expect(res.statusCode).toBe(503);
    expect(res.body.detail).toContain('discovery is still in progress');
    expect(fixture.getState().config.profiles.prod.netbox).toBe('https://paashup.example');
  }
});

test('failed shared storage discovery blocks removing or changing known PaaShup addresses', async () => {
  const sharedStorage = { isInitializing: () => false, pendingError: () => new Error('offline'), readScope: () => null, initialize: async () => {}, resolve: () => null };
  const fixture = createRoutes({ sharedStorage });
  const reset = () => fixture.setState({ config: { profiles: { prod: { netbox: 'https://paashup.example', token: 'secret' } } } });
  for (const profiles of [{}, { prod: { netbox: 'https://other.example' } }]) {
    reset(); const res = mockResponse();
    await fixture.routes['POST /webhook']({ method: 'POST', body: { profiles } }, res);
    expect(res.statusCode).toBe(409);
    expect(fixture.getState().config.profiles.prod.netbox).toBe('https://paashup.example');
  }
  reset(); const allowed = mockResponse();
  await fixture.routes['POST /webhook']({ method: 'POST', body: { profiles: { prod: { netbox: 'HTTPS://PAASHUP.EXAMPLE/' } } } }, allowed);
  expect(allowed.statusCode).toBe(200);
  reset(); const blockedImport = mockResponse();
  await fixture.routes['POST /portable-config']({ body: { profiles: { prod: { netbox: 'https://other.example' } } } }, blockedImport);
  expect(blockedImport.statusCode).toBe(409);
  reset(); const unchangedImport = mockResponse();
  await fixture.routes['POST /portable-config']({ body: { profiles: { prod: { netbox: 'HTTPS://PAASHUP.EXAMPLE/' } } } }, unchangedImport);
  expect(unchangedImport.body.status).toBe('imported');
});

test('portable imports preserve the pinned shared storage server and report initialization errors', async () => {
  const sharedStorage = { isInitializing: () => false, pendingError: () => null, readScope: () => ({ profile: 'prod', netbox: 'https://paashup.example' }), initialize: async () => { throw new Error('storage offline'); }, resolve: () => {} };
  const fixture = createRoutes({ sharedStorage });
  fixture.setState({ config: { profiles: { prod: { netbox: 'https://paashup.example' } } } });
  const blocked = mockResponse();
  await fixture.routes['POST /portable-config']({ body: { profiles: { prod: { netbox: 'https://other.example' } } } }, blocked);
  expect(blocked.statusCode).toBe(409);
  const allowed = mockResponse();
  await fixture.routes['POST /portable-config']({ body: { profiles: { prod: { netbox: 'HTTPS://PAASHUP.EXAMPLE/' } } } }, allowed);
  expect(allowed.body).toMatchObject({ status: 'imported', shared_storage_error: 'storage offline' });
});

test('portable import keeps an existing profile token when the imported token is blank', async () => {
  const fixture = createRoutes();
  fixture.setState({ config: { profiles: { prod: { netbox: 'https://paashup.example', token: 'secret' } } } });
  const result = mockResponse();
  await fixture.routes['POST /portable-config']({ body: { profiles: { prod: { token: '' } } } }, result);
  expect(result.body.status).toBe('imported');
  expect(fixture.getState().config.profiles.prod.token).toBe('secret');
});

test('branding error handler redacts storage details and preserves validation errors', () => {
  const { middleware } = createRoutes({ brandingStore: { read: async () => ({}), update: async () => {} } });
  const handler = middleware.at(-1);
  const error = mockResponse(); handler(new Error('private upstream token'), { path: '/admin/brandings' }, error, () => { throw new Error('unexpected'); });
  expect(error.statusCode).toBe(502); expect(error.body.error).toBe('Branding storage is unavailable.');
  const validation = mockResponse(); handler(Object.assign(new Error('Invalid image'), { status: 400 }), { path: '/admin/brandings' }, validation, () => {});
  expect(validation.statusCode).toBe(400); expect(validation.body.error).toBe('Invalid image');
  const next = vi.fn(); handler(new Error('unrelated'), { path: '/other' }, mockResponse(), next); expect(next).toHaveBeenCalledOnce();
});

test('PaaShup branding routes validate uploads, serve assets, and remove profile references', async () => {
  let brandingState = { brandings: {}, assets: {}, error_page_branding: '' };
  const brandingStore = { read: async () => brandingState, update: async fn => { fn(brandingState); } };
  const { routes, setState, getState } = createRoutes({ brandingStore, selectedProfileConfig: () => ({ netbox: 'http://paashup', token: 'token' }) });
  setState({ config: { profiles: { prod: { branding: 'Acme' } } } });
  const missing = mockResponse(); await routes['POST /admin/brandings']({ body: {} }, missing); expect(missing.statusCode).toBe(400);
  const missingDelete = mockResponse(); await routes['DELETE /admin/brandings/:name']({ params: { name: '  ' } }, missingDelete); expect(missingDelete.statusCode).toBe(400);
  await expect(routes['POST /admin/error-page-branding']({ body: { name: 'Unknown' } }, mockResponse())).rejects.toMatchObject({ status: 400 });
  await expect(routes['POST /admin/brandings']({ body: { name: 'Acme', logo_upload: 'not-an-image' } }, mockResponse())).rejects.toMatchObject({ status: 400 });
  await expect(routes['POST /admin/brandings']({ body: { name: 'Acme', logo_upload: '!!!' } }, mockResponse())).rejects.toMatchObject({ status: 400, message: expect.stringContaining('invalid image encoding') });
  await expect(routes['POST /admin/brandings']({ body: { name: 'Acme', logo_upload: '  ' } }, mockResponse())).rejects.toMatchObject({ status: 400, message: expect.stringContaining('invalid image') });
  for (const oversized of ['A'.repeat(Math.ceil(1024 * 1024 * 4 / 3) + 17), Buffer.alloc(1024 * 1024 + 1).toString('base64')]) {
    await expect(routes['POST /admin/brandings']({ body: { name: 'Acme', logo_upload: oversized } }, mockResponse())).rejects.toMatchObject({ status: 400, message: expect.stringContaining('1MB') });
  }
  const image = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(16)]).toString('base64');
  const saved = mockResponse(); await routes['POST /admin/brandings']({ body: { name: 'Acme', logo_upload: image, background_upload: image } }, saved);
  const id = saved.body.branding.id;
  expect(brandingState.assets[`${id}-logo.webp`]).toBe(image);
  await expect(routes['POST /admin/brandings']({ body: { name: 'Other' } }, mockResponse())).rejects.toMatchObject({ status: 409 });
  await routes['POST /admin/error-page-branding']({ body: { name: 'Acme' } }, mockResponse());
  const listing = mockResponse(); await routes['GET /admin/brandings']({}, listing); expect(listing.body.error_page_branding).toBe('Acme');
  const headers = {}; const asset = { set: (k, v) => { headers[k] = v; }, type() { return this; }, send(value) { this.body = value; return this; } };
  await routes['GET /branding-assets/:file']({ params: { file: `${id}-logo.webp` } }, asset);
  expect(asset.body.equals(Buffer.from(image, 'base64'))).toBe(true); expect(headers['X-Content-Type-Options']).toBe('nosniff');
  const missingAsset = { status(code) { this.statusCode = code; return this; }, end() { return this; } };
  await routes['GET /branding-assets/:file']({ params: { file: 'bad-name' } }, missingAsset); expect(missingAsset.statusCode).toBe(404);
  const absentAsset = { status(code) { this.statusCode = code; return this; }, end() { return this; } };
  await routes['GET /branding-assets/:file']({ params: { file: 'abcdefabcdef-bg.webp' } }, absentAsset); expect(absentAsset.statusCode).toBe(404);
  await routes['POST /admin/brandings']({ body: { name: 'Acme', logo_remove: true } }, mockResponse());
  expect(brandingState.assets[`${id}-logo.webp`]).toBeUndefined();
  expect(brandingState.brandings.Acme.brand_background).toContain(`${id}-bg.webp`);
  await routes['DELETE /admin/brandings/:name']({ params: { name: 'Acme' } }, mockResponse());
  expect(brandingState).toEqual({ brandings: {}, assets: {}, error_page_branding: '' });
  expect(getState().config.profiles.prod.branding).toBeUndefined();
});

test('legacy configuration reads safely when no profile or branding asset exists', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-branding-read-'));
  try {
    const { routes, setState } = createRoutes({ dataPath: dir });
    const config = mockResponse(); await routes['GET /config']({}, config);
    expect(config.body).toEqual({});
    const invalidUpload = mockResponse();
    await routes['POST /admin/brandings']({ body: { name: 'Acme', logo_upload: '!!!' } }, invalidUpload);
    expect(invalidUpload.statusCode).toBe(400);
    expect(invalidUpload.body.error).toContain('invalid image encoding');
    const blankUpload = mockResponse();
    await routes['POST /admin/brandings']({ body: { name: 'Acme', logo_upload: '  ' } }, blankUpload);
    expect(blankUpload.statusCode).toBe(400);
    expect(blankUpload.body.error).toContain('invalid image');
    const invalidDelete = mockResponse();
    await routes['DELETE /admin/brandings/:name']({ params: { name: '  ' } }, invalidDelete);
    expect(invalidDelete.statusCode).toBe(400);
    const missing = { status(code) { this.statusCode = code; return this; }, end() { this.ended = true; return this; }, set() {}, sendFile(_file, callback) { callback(new Error('file missing')); } };
    routes['GET /branding-assets/:file']({ params: { file: 'abc123abc123-logo.webp' } }, missing);
    expect(missing.statusCode).toBe(404);
    expect(missing.ended).toBe(true);
    setState({ config: {}, brandings: { Acme: { id: 'abc123abc123', brand_logo: '/branding-assets/abc123abc123-logo.webp' } } });
    const update = mockResponse();
    await routes['POST /admin/brandings']({ body: { name: 'Acme', brand_footer: 'Updated' } }, update);
    expect(update.body.branding.brand_logo).toBe('/branding-assets/abc123abc123-logo.webp');
    expect(update.body.branding.brand_footer).toBe('Updated');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('branding reads stay empty without a configured PaaShup profile', async () => {
  const brandingStore = { read: vi.fn(), update: vi.fn() };
  const { routes, setState } = createRoutes({ brandingStore, selectedProfileConfig: () => ({}) });
  const empty = mockResponse(); await routes['GET /config']({}, empty); expect(empty.body).toEqual({});
  setState({ config: { profile: 'demo' } });
  const listing = mockResponse(); await routes['GET /admin/brandings']({}, listing);
  expect(listing.body).toEqual({ brandings: {}, limit: 1, error_page_branding: '' });
  expect(brandingStore.read).not.toHaveBeenCalled();
});

test('importing a payment-enabled profile requires a working Stripe connection', async () => {
  for (const stripeConfigured of [() => false, () => { throw new Error('offline'); }]) {
    const { routes, getState } = createRoutes({ stripeConfigured });
    const res = mockResponse();
    await routes['POST /portable-config']({ body: { profiles: { prod: { payment_required: true } } } }, res);
    expect(res.statusCode).toBe(409);
    expect(res.body.detail).toContain('Stripe');
    expect(getState().config).toEqual({});
  }
});

test('payment cannot be enabled when no Stripe configuration provider is supplied', async () => {
  const { routes, getState } = createRoutes();
  const result = mockResponse();
  await routes['POST /portable-config']({ body: { profiles: { prod: { payment_required: true } } } }, result);
  expect(result.statusCode).toBe(409);
  expect(result.body.detail).toContain('Stripe');
  expect(getState().config).toEqual({});
});

test('admin config redacts valid profile tokens when other stored profiles are malformed', async () => {
  const { routes, setState } = createRoutes();
  setState({ config: { profile: 'prod', profiles: { prod: { token: 'long-secret-token' }, broken: null } } });
  const response = mockResponse();
  await routes['GET /admin/config']({}, response);
  expect(response.body.profiles.prod).toMatchObject({ token_configured: true, token_hint: 'oken' });
  expect(JSON.stringify(response.body)).not.toContain('long-secret-token');
  expect(response.body.profiles.broken).toBeNull();
});

test('short PaaShup tokens remain fully hidden in the admin configuration', async () => {
  const { routes, setState } = createRoutes();
  setState({ config: { profile: 'prod', profiles: { prod: { token: 'abc' } } } });
  const response = mockResponse();
  await routes['GET /admin/config']({}, response);
  expect(response.body.profiles.prod).toMatchObject({ token_configured: true, token_hint: '' });
  expect(JSON.stringify(response.body)).not.toContain('abc');
});

test('updating an owned enrollment template updates matching workflow steps', async () => {
  let captured;
  const { routes, setState, getState } = createRoutes({
    authorization: { email: () => 'owner@example.test', isAdmin: () => false },
    syncTemplatesToPaaShupConfigContext: async (_req, profile, templates, workflows) => { captured = { profile, templates, workflows }; return null; },
  });
  setState({ config: { profile: 'prod' }, templates: { App: { image: 'app', creator_email: 'owner@example.test', config_profile: 'prod' } }, workflows: { Deploy: { steps: ['App', { template: 'APP', template_data: { old: true } }, { template: 'Other' }] }, Untouched: { description: 'no steps' } } });
  const res = mockResponse();
  await routes['PUT /enroll/template/:name']({ query: { profile: 'prod' }, params: { name: 'app' }, body: { version: 'v2' } }, res);
  expect(res.body.template.version).toBe('v2');
  expect(captured.workflows.Deploy.steps[1].template_data).toMatchObject({ old: true, image: 'app', version: 'v2' });
  expect(captured.workflows.Deploy.steps[0]).toBe('App');
  expect(captured.workflows.Untouched).toEqual({ description: 'no steps' });
  expect(getState().templates.App.version).toBe('v2');
  const bad = mockResponse(); await routes['PUT /enroll/template/:name']({ query: { profile: 'prod' }, params: { name: 'app' }, body: { creator_email: 'attacker' } }, bad); expect(bad.statusCode).toBe(400);
  const missing = mockResponse(); await routes['PUT /enroll/template/:name']({ query: { profile: 'other' }, params: { name: 'app' }, body: { version: 'v3' } }, missing); expect(missing.statusCode).toBe(404);
});

test('rejects invalid buyer-facing names in template updates before saving', async () => {
  const save = vi.fn();
  const { routes } = createRoutes({
    authorization: { email: () => 'owner@example.test', isAdmin: () => false },
    syncTemplatesToPaaShupConfigContext: save,
  });
  for (const body of [{ display_name: 'x'.repeat(121) }, { aliases: [''] }, { aliases: 'not-an-array' }]) {
    const res = mockResponse();
    await routes['PUT /enroll/template/:name']({ query: { profile: 'prod' }, params: { name: 'app' }, body }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.detail).toBe('Invalid buyer-facing name or aliases.');
  }
  expect(save).not.toHaveBeenCalled();
});

test('updating an enrollment template rejects unverified and non-owner callers', async () => {
  const anonymous = createRoutes({ authorization: { email: () => '', isAdmin: () => false } });
  const rejected = mockResponse(); await anonymous.routes['PUT /enroll/template/:name']({ query: {}, params: { name: 'app' }, body: {} }, rejected); expect(rejected.statusCode).toBe(403);
  const other = createRoutes({ authorization: { email: () => 'other@example.test', isAdmin: () => false } });
  other.setState({ config: { profile: 'prod' }, templates: { App: { creator_email: 'owner@example.test' } }, workflows: {} });
  const denied = mockResponse(); await other.routes['PUT /enroll/template/:name']({ query: {}, params: { name: 'App' }, body: { version: 'v2' } }, denied); expect(denied.statusCode).toBe(404);
  const failing = createRoutes({ templatesForRequest: async () => { throw Object.assign(new Error('offline'), { statusCode: 503 }); } });
  const unavailable = mockResponse(); await failing.routes['PUT /enroll/template/:name']({ query: {}, params: { name: 'App' }, body: { version: 'v2' } }, unavailable); expect(unavailable.statusCode).toBe(503);
});

test('updating an older owned template assigns the selected profile', async () => {
  const fixture = createRoutes({ authorization: { email: () => 'owner@example.test', isAdmin: () => false } });
  fixture.setState({ config: {}, templates: { App: { creator_email: 'owner@example.test', image: 'old' } }, workflows: {} });
  const res = mockResponse();
  await fixture.routes['PUT /enroll/template/:name']({ query: { profile: 'prod' }, params: { name: 'App' }, body: { image: 'new' } }, res);
  expect(res.body.template).toMatchObject({ image: 'new', config_profile: 'prod' });
  expect(fixture.getState().templates.App.config_profile).toBe('prod');
});

test('template update reports a fallback error when the upstream failure has no message', async () => {
  const fixture = createRoutes({ templatesForRequest: async () => { throw {}; } });
  const res = mockResponse();
  await fixture.routes['PUT /enroll/template/:name']({ query: {}, params: { name: 'App' }, body: { image: 'new' } }, res);
  expect(res.statusCode).toBe(502);
  expect(res.body.detail).toBe('Template update failed');
});

test('importing an already paid profile does not require reconnecting Stripe', async () => {
  const stripeConfigured = vi.fn(() => false);
  const fixture = createRoutes({ stripeConfigured });
  fixture.setState({ config: { profiles: { paid: { payment_required: true, token: 'existing-token', tag: 'paid' } } }, templates: {}, workflows: {} });
  const res = mockResponse();
  await fixture.routes['POST /portable-config']({ body: { profiles: { paid: { payment_required: true, tag: 'paid' } } } }, res);
  expect(res.statusCode).toBe(200);
  expect(fixture.getState().config.profiles.paid).toMatchObject({ payment_required: true, token: 'existing-token' });
  expect(stripeConfigured).not.toHaveBeenCalled();
});

describe("api config helpers", () => {
  test("branding save requires a name", async () => {
    const { routes } = createRoutes({});
    const res = mockResponse();
    await routes["POST /admin/brandings"]({ body: { brand_primary: "#e11d48" } }, res);
    expect(res.statusCode).toBe(400);
  });

  test("branding listing exposes the configured limit", async () => {
    const defaultRes = mockResponse();
    await createRoutes({}).routes["GET /admin/brandings"]({}, defaultRes);
    expect(defaultRes.body.limit).toBe(1);

    const raisedRes = mockResponse();
    await createRoutes({ brandingLimit: 3 }).routes["GET /admin/brandings"]({}, raisedRes);
    expect(raisedRes.body.limit).toBe(3);
  });

  test("branding creation is capped at one branding by default, updates stay allowed", async () => {
    const { routes, getState } = createRoutes({});

    const first = mockResponse();
    await routes["POST /admin/brandings"]({ body: { name: "acme", brand_primary: "#e11d48" } }, first);
    expect(first.statusCode).toBe(200);

    const second = mockResponse();
    await routes["POST /admin/brandings"]({ body: { name: "globex", brand_primary: "#7c3aed" } }, second);
    expect(second.statusCode).toBe(409);
    expect(second.body.error).toContain("Branding limit reached (1 branding max)");
    expect(getState().brandings.globex).toBeUndefined();

    const update = mockResponse();
    await routes["POST /admin/brandings"]({ body: { name: "acme", brand_primary: "#111111" } }, update);
    expect(update.statusCode).toBe(200);
    expect(getState().brandings.acme.brand_primary).toBe("#111111");

    const deletion = mockResponse();
    await routes["DELETE /admin/brandings/:name"]({ params: { name: "acme" } }, deletion);
    expect(deletion.statusCode).toBe(200);

    const replacement = mockResponse();
    await routes["POST /admin/brandings"]({ body: { name: "globex", brand_primary: "#7c3aed" } }, replacement);
    expect(replacement.statusCode).toBe(200);
  });

  test("error page branding can be set to a saved branding, rejects unknown names, and clears on delete", async () => {
    const { routes } = createRoutes({});

    await routes["POST /admin/brandings"]({ body: { name: "acme", brand_primary: "#e11d48" } }, mockResponse());

    const unknown = mockResponse();
    await routes["POST /admin/error-page-branding"]({ body: { name: "ghost" } }, unknown);
    expect(unknown.statusCode).toBe(400);

    const set = mockResponse();
    await routes["POST /admin/error-page-branding"]({ body: { name: "acme" } }, set);
    expect(set.statusCode).toBe(200);
    expect(set.body.error_page_branding).toBe("acme");

    const listing = mockResponse();
    await routes["GET /admin/brandings"]({}, listing);
    expect(listing.body.error_page_branding).toBe("acme");

    const deletion = mockResponse();
    await routes["DELETE /admin/brandings/:name"]({ params: { name: "acme" } }, deletion);
    expect(deletion.statusCode).toBe(200);

    const listingAfterDelete = mockResponse();
    await routes["GET /admin/brandings"]({}, listingAfterDelete);
    expect(listingAfterDelete.body.error_page_branding).toBe("");
  });

  test("branding limit follows the configured brandingLimit value", async () => {
    const { routes } = createRoutes({ brandingLimit: 2 });

    for (const [index, name] of ["acme", "globex"].entries()) {
      const res = mockResponse();
      await routes["POST /admin/brandings"]({ body: { name } }, res);
      expect(res.statusCode).toBe(200);
      expect(index).toBeLessThan(2);
    }

    const third = mockResponse();
    await routes["POST /admin/brandings"]({ body: { name: "initech" } }, third);
    expect(third.statusCode).toBe(409);
    expect(third.body.error).toContain("Branding limit reached (2 brandings max)");
  });

  test("branding delete detaches it from the profiles that reference it", async () => {
    const { routes, getState, setState } = createRoutes({});
    setState({
      config: {
        profile: "prod",
        profiles: {
          prod: { tag: "prod", branding: "acme" },
          dev: { tag: "dev", branding: "other" },
        },
      },
      brandings: { acme: { brand_primary: "#e11d48" } },
      templates: {},
      workflows: {},
      logs: "",
    });

    const res = mockResponse();
    await routes["DELETE /admin/brandings/:name"]({ params: { name: "acme" } }, res);

    expect(res.statusCode).toBe(200);
    expect(getState().brandings.acme).toBeUndefined();
    expect(getState().config.profiles.prod.branding).toBeUndefined();
    expect(getState().config.profiles.dev.branding).toBe("other");
  });

  test("branding image lifecycle: replace refreshes the version, remove unlinks, id stays stable", async () => {
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), "branding-lifecycle-"));
    const { routes } = createRoutes({ dataPath });
    const webpBase64 = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(16)]).toString("base64");

    const first = mockResponse();
    await routes["POST /admin/brandings"]({ body: { name: "acme", logo_upload: webpBase64 } }, first);
    const firstBranding = first.body.branding;
    const filePath = path.join(dataPath, "branding", `${firstBranding.id}-logo.webp`);
    expect(fs.existsSync(filePath)).toBe(true);

    await new Promise((resolve) => { setTimeout(resolve, 5); });
    const second = mockResponse();
    await routes["POST /admin/brandings"]({ body: { name: "acme", logo_upload: webpBase64 } }, second);
    const secondBranding = second.body.branding;
    expect(secondBranding.id).toBe(firstBranding.id);
    expect(secondBranding.brand_logo).not.toBe(firstBranding.brand_logo);
    expect(secondBranding.brand_logo.split("?")[0]).toBe(firstBranding.brand_logo.split("?")[0]);

    const third = mockResponse();
    await routes["POST /admin/brandings"]({ body: { name: "acme", logo_remove: true } }, third);
    expect(third.body.branding.brand_logo).toBeUndefined();
    expect(third.body.branding.id).toBe(firstBranding.id);
    expect(fs.existsSync(filePath)).toBe(false);

    fs.rmSync(dataPath, { recursive: true, force: true });
  });

  test("branding assets route only serves safe file names", async () => {
    const { routes } = createRoutes({});
    const assetResponse = () => ({
      ...mockResponse(),
      headers: {},
      sentFile: "",
      ended: false,
      set(name, value) { this.headers[name] = value; return this; },
      sendFile(filePath) { this.sentFile = filePath; },
      end() { this.ended = true; return this; },
    });

    for (const file of ["../../etc/passwd", "abc123abc123-logo.png", "ABC123ABC123-logo.webp", "abc123abc123-other.webp", "abc-logo.webp"]) {
      const res = assetResponse();
      await routes["GET /branding-assets/:file"]({ params: { file } }, res);
      expect(res.statusCode).toBe(404);
      expect(res.sentFile).toBe("");
    }

    const ok = assetResponse();
    await routes["GET /branding-assets/:file"]({ params: { file: "abc123abc123-logo.webp" } }, ok);
    expect(ok.sentFile.endsWith("/branding/abc123abc123-logo.webp")).toBe(true);
    expect(ok.headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(ok.headers["Cache-Control"]).toContain("max-age");
  });

  test("normalizeImportedProfiles migrates legacy limits and drops max_templates", () => {
    const profiles = {
      prod: { max_templates: 5, customer_name: "Acme" },
      dev: { max_instances: 2 },
      test: { enrollment_limit: 10, max_templates: 1 },
    };

    const normalized = configHelpers.normalizeImportedProfiles(profiles, (value) => Number(value), plainObject);
    expect(normalized.prod.enrollment_limit).toBe(5);
    expect(normalized.dev.enrollment_limit).toBe(2);
    expect(normalized.test.enrollment_limit).toBe(10);
    expect(normalized.prod.max_templates).toBeUndefined();
  });

  test("cleanStoredConfig chooses the configured profile and falls back alphabetically", () => {
    const config = {
      customer_name: "Acme",
      profiles: {
        dev: { tag: "dev" },
        prod: { tag: "prod" },
      },
    };
    const cleaned = configHelpers.cleanStoredConfig(config, (profiles) => profiles, (profiles) => profiles, plainObject);
    expect(cleaned.profile).toBe("dev");
    expect(cleaned.config_profile).toBe("dev");
    expect(cleaned.customer_name).toBe("Acme");
  });

  test("expandedConfigForResponse merges selected profile config when available", () => {
    const config = { customer_name: "Acme", profile: "prod", profiles: { prod: { tag: "prod" } } };
    const expanded = configHelpers.expandedConfigForResponse(config, ({ profile }) => ({ extra: profile }), (profiles) => profiles, (profiles) => profiles, plainObject);
    expect(expanded).toMatchObject({
      customer_name: "Acme",
      profile: "prod",
      config_profile: "prod",
      profiles: { prod: { tag: "prod", extra: "prod" } },
    });

    const empty = configHelpers.expandedConfigForResponse({}, () => ({ extra: "unused" }), (profiles) => profiles || {}, (profiles) => profiles, plainObject);
    expect(empty).toEqual({ customer_name: "", profile: "", config_profile: "", profiles: {} });
  });

  test("publicConfigForResponse removes secrets and keeps profile metadata", () => {
    const config = {
      customer_name: "Acme",
      profile: "prod",
      profiles: {
        prod: {
          netbox: "https://netbox.example.com",
          token: "secret",
          proxy: "http://proxy:secret@example.com",
          domain: "example.com",
          tag: "tile",
          enrollment_limit: 2,
          smtp_config: "mailer:smtp-secret@smtp.example.com:587",
          saashup_visible: true,
        },
      },
    };

    const sanitized = configHelpers.publicConfigForResponse(
      config,
      ({ profile }) => ({ ...config.profiles[profile], profile }),
      (profiles) => profiles,
      (profiles) => profiles,
      plainObject,
    );

    expect(sanitized).toMatchObject({
      customer_name: "Acme",
      profile: "prod",
      config_profile: "prod",
      profiles: {
        prod: { domain: "example.com", tag: "tile", enrollment_limit: 2 },
      },
    });
    expect(sanitized.domain).toBeUndefined();
    expect(sanitized.tag).toBeUndefined();
    expect(sanitized.enrollment_limit).toBeUndefined();
    expect(JSON.stringify(sanitized)).not.toContain("secret");
    expect(sanitized.netbox).toBeUndefined();
    expect(sanitized.token).toBeUndefined();
    expect(sanitized.proxy).toBeUndefined();
    expect(sanitized.smtp_config).toBeUndefined();
  });

  test("publicConfigForResponse keeps legacy profile branding fields", () => {
    const config = {
      customer_name: "Acme",
      profile: "prod",
      profiles: {
        prod: {
          netbox: "https://netbox.example.com",
          token: "secret",
          tag: "tile",
          saashup_visible: true,
          brand_logo: "https://cdn.example.com/logo.svg",
          brand_primary: "#e11d48",
        },
      },
    };

    const sanitized = configHelpers.publicConfigForResponse(
      config,
      ({ profile }) => ({ ...config.profiles[profile], profile }),
      (profiles) => profiles,
      (profiles) => profiles,
      plainObject,
    );

    expect(sanitized.profiles.prod).toMatchObject({
      brand_logo: "https://cdn.example.com/logo.svg",
      brand_primary: "#e11d48",
    });
    expect(JSON.stringify(sanitized)).not.toContain("secret");
  });

  test("publicConfigForResponse resolves the profile branding reference", () => {
    const config = {
      customer_name: "Acme",
      profile: "prod",
      profiles: {
        prod: {
          netbox: "https://netbox.example.com",
          token: "secret",
          tag: "tile",
          saashup_visible: true,
          branding: "acme",
          brand_welcome: "Legacy inline welcome",
        },
      },
    };
    const brandings = {
      acme: {
        id: "abc123abc123",
        brand_logo: "https://cdn.example.com/logo.svg",
        brand_primary: "#e11d48",
        brand_secondary: "#7c3aed",
        brand_background: "https://cdn.example.com/bg.jpg",
        brand_welcome: "Welcome to Acme Cloud",
        brand_url: "https://www.acme.example",
        brand_footer: "Acme © 2026",
      },
    };

    const sanitized = configHelpers.publicConfigForResponse(
      config,
      ({ profile }) => ({ ...config.profiles[profile], profile }),
      (profiles) => profiles,
      (profiles) => profiles,
      plainObject,
      { brandings },
    );

    expect(sanitized.profiles.prod).toMatchObject({
      brand_logo: "https://cdn.example.com/logo.svg",
      brand_primary: "#e11d48",
      brand_secondary: "#7c3aed",
      brand_background: "https://cdn.example.com/bg.jpg",
      brand_welcome: "Welcome to Acme Cloud",
      brand_url: "https://www.acme.example",
      brand_footer: "Acme © 2026",
    });
    expect(sanitized.profiles.prod.branding).toBeUndefined();
    expect(sanitized.profiles.prod.id).toBeUndefined();
    expect(JSON.stringify(sanitized)).not.toContain("secret");
  });

  test("brandingForStore trims fields, drops invalid colors and ignores client image urls", () => {
    const branding = configHelpers.brandingForStore({
      brand_logo: "https://evil.example.com/logo.svg",
      brand_background: "https://evil.example.com/bg.jpg",
      brand_primary: "#E11D48",
      brand_secondary: "not-a-color",
      brand_welcome: "  Welcome!  ",
      brand_url: "javascript:alert(1)",
      brand_footer: "  Acme © 2026  ",
      extra_key: "ignored",
    }, plainObject);

    expect(branding).toEqual({
      brand_primary: "#e11d48",
      brand_welcome: "Welcome!",
      brand_footer: "Acme © 2026",
    });
  });

  test("brandingForStore keeps http and https website links only", () => {
    const httpsBranding = configHelpers.brandingForStore({ brand_url: "  https://www.acme.example/site  " }, plainObject);
    expect(httpsBranding).toEqual({ brand_url: "https://www.acme.example/site" });

    ["ftp://acme.example", "www.acme.example", "https://", "data:text/html,x"].forEach((value) => {
      expect(configHelpers.brandingForStore({ brand_url: value }, plainObject)).toEqual({});
    });
  });

  test("decodedBrandingImage validates size and WebP magic bytes", () => {
    const webpBuffer = Buffer.concat([
      Buffer.from("RIFF"),
      Buffer.alloc(4),
      Buffer.from("WEBP"),
      Buffer.alloc(32),
    ]);
    const valid = configHelpers.decodedBrandingImage(webpBuffer.toString("base64"));
    expect(valid.error).toBeUndefined();
    expect(valid.buffer.equals(webpBuffer)).toBe(true);

    const withPrefix = configHelpers.decodedBrandingImage(`data:image/webp;base64,${webpBuffer.toString("base64")}`);
    expect(withPrefix.buffer.equals(webpBuffer)).toBe(true);

    const png = Buffer.concat([Buffer.from([0x89]), Buffer.from("PNG"), Buffer.alloc(32)]);
    expect(configHelpers.decodedBrandingImage(png.toString("base64")).error).toBe("image must be WebP encoded");

    const huge = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(1024 * 1024)]);
    expect(configHelpers.decodedBrandingImage(huge.toString("base64")).error).toBe("image exceeds the 1MB limit");

    expect(configHelpers.decodedBrandingImage("").buffer).toBeNull();
  });

  test("branding upload writes the asset file and delete removes it", async () => {
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), "branding-test-"));
    const { routes, getState } = createRoutes({ dataPath });

    const webpBase64 = Buffer.concat([
      Buffer.from("RIFF"),
      Buffer.alloc(4),
      Buffer.from("WEBP"),
      Buffer.alloc(16),
    ]).toString("base64");

    const saveRes = mockResponse();
    await routes["POST /admin/brandings"]({
      body: { name: "acme", brand_primary: "#e11d48", logo_upload: webpBase64 },
    }, saveRes);

    expect(saveRes.statusCode).toBe(200);
    const saved = saveRes.body.branding;
    expect(saved.id).toMatch(/^[a-f0-9]{12}$/);
    expect(saved.brand_logo).toMatch(new RegExp(`^/branding-assets/${saved.id}-logo\\.webp\\?v=\\d+$`));
    const filePath = path.join(dataPath, "branding", `${saved.id}-logo.webp`);
    expect(fs.existsSync(filePath)).toBe(true);
    expect(getState().brandings.acme.brand_primary).toBe("#e11d48");

    const rejectRes = mockResponse();
    await routes["POST /admin/brandings"]({
      body: { name: "acme", logo_upload: Buffer.from("not an image").toString("base64") },
    }, rejectRes);
    expect(rejectRes.statusCode).toBe(400);

    const deleteRes = mockResponse();
    await routes["DELETE /admin/brandings/:name"]({ params: { name: "acme" } }, deleteRes);
    expect(deleteRes.statusCode).toBe(200);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(getState().brandings.acme).toBeUndefined();

    fs.rmSync(dataPath, { recursive: true, force: true });
  });

  test("publicConfigForResponse adds selected profile metadata when profiles omit it", () => {
    const config = {
      customer_name: "Acme",
      profile: "prod",
      profiles: {},
    };

    const sanitized = configHelpers.publicConfigForResponse(
      config,
      () => ({
        domain: "example.com",
        tag: "tile",
        netbox: "https://netbox.example.com",
        token: "secret",
        saashup_visible: true,
      }),
      (profiles) => profiles,
      (profiles) => profiles,
      plainObject,
    );

    expect(sanitized.profiles.prod).toEqual({
      domain: "example.com",
      tag: "tile",
      netbox_configured: true,
      token_configured: true,
      proxy_configured: false,
      smtp_configured: false,
      saashup_visible: true,
    });
    expect(JSON.stringify(sanitized)).not.toContain("secret");
  });

  test("publicConfigForResponse returns empty strings for missing config identity", () => {
    const sanitized = configHelpers.publicConfigForResponse(
      {},
      () => ({}),
      (profiles) => profiles || {},
      (profiles) => profiles,
      plainObject,
    );

    expect(sanitized).toEqual({
      customer_name: "",
      payment_available: false,
      profile: "",
      config_profile: "",
      profiles: {},
    });
  });

  test("public payment availability includes hidden payment-enabled profiles without exposing them", () => {
    const config = { profiles: { hidden: { payment_required: true, token: "secret" } } };
    const result = configHelpers.publicConfigForResponse(config, () => ({}), (profiles) => profiles || {}, (profiles) => profiles, plainObject);
    expect(result.payment_available).toBe(true);
    expect(result.profiles).toEqual({});
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  test("publicConfigForResponse hides selected identity when the profile is not visible", () => {
    const config = {
      customer_name: "Acme",
      profile: "hidden",
      config_profile: "hidden",
      profiles: {
        hidden: { domain: "hidden.example.com", tag: "hidden", saashup_visible: false },
      },
    };

    const sanitized = configHelpers.publicConfigForResponse(
      config,
      ({ profile }) => ({ ...config.profiles[profile], profile, config_profile: profile }),
      (profiles) => profiles,
      (profiles) => profiles,
      plainObject,
    );

    expect(sanitized).toEqual({
      customer_name: "Acme",
      payment_available: false,
      profile: "",
      config_profile: "",
      profiles: {},
    });
  });

  test("dockerfileEnvEntries handles quoted values, duplicates, and trailing continuations", () => {
    const entries = configHelpers.dockerfileEnvEntries([
      "ENV FIRST=\"one\" SECOND='two'",
      "ENV FIRST=duplicate",
      "ENV TRAILING=three \\",
    ].join("\n"));

    expect(entries).toEqual([
      { name: "FIRST", defaultValue: "one" },
      { name: "SECOND", defaultValue: "two" },
      { name: "TRAILING", defaultValue: "three" },
    ]);
  });

  test("route predicate helpers classify workflow and template-name requests", () => {
    expect(configHelpers.includeTemplateWorkflows({ include_workflows: "true" })).toBe(true);
    expect(configHelpers.includeTemplateWorkflows({ include_workflows: "false" })).toBe(false);
    expect(configHelpers.includeTemplateWorkflows({})).toBe(false);
    expect(configHelpers.templateNameRequired("")).toBe(true);
    expect(configHelpers.templateNameRequired("   ")).toBe(true);
    expect(configHelpers.templateNameRequired("Tile")).toBe(false);
  });

  test("templatesResponseForRequest returns templates with and without workflows", async () => {
    const dependencies = {
      readState: () => ({ config: { profile: "prod", config_profile: "prod" } }),
      templatesForRequest: async () => ({ Tile: { image: "saashup/tile" } }),
      templatesForVisibleProfiles: async () => ({ Visible: { image: "saashup/visible" } }),
      workflowsForRequest: async () => ({ deploy: { steps: [{ template: "Tile" }] } }),
      workflowsForVisibleProfiles: async () => ({ catalog: { steps: [{ template: "Visible" }] } }),
      visibleProfileNames: () => ["prod"],
    };

    await expect(configHelpers.templatesResponseForRequest({ query: {} }, dependencies))
      .resolves.toEqual({ Visible: { image: "saashup/visible" } });
    await expect(configHelpers.templatesResponseForRequest({ query: { profile: "prod", include_workflows: "true" } }, dependencies))
      .resolves.toEqual({
        templates: { Tile: { image: "saashup/tile" } },
        workflows: { deploy: { steps: [{ template: "Tile" }] } },
        profiles: ["prod"],
      });
  });

  test("administrator template listings include hidden profiles without including them in buyer enrollment", async () => {
    const dependencies = {
      readState: () => ({ config: { profile: "public", profiles: JSON.stringify({ public: {}, upgrade: {} }) } }),
      templatesForRequest: vi.fn(),
      templatesForVisibleProfiles: vi.fn(async (_req, options) => options.includeHidden
        ? { service: { config_profile: "upgrade" } }
        : { app: { config_profile: "public" } }),
      workflowsForRequest: vi.fn(),
      workflowsForVisibleProfiles: vi.fn(async (_req, options) => options.includeHidden ? { internal: {} } : {}),
      visibleProfileNames: () => ["public"],
    };
    const admin = await configHelpers.templatesResponseForRequest({ query: { include_workflows: "true" } }, { ...dependencies, includeHidden: true });
    expect(admin.profiles).toEqual(["public", "upgrade"]);
    expect(admin.templates).toHaveProperty("service");
    expect(admin.workflows).toHaveProperty("internal");
    const buyer = await configHelpers.templatesResponseForRequest({ query: { include_workflows: "true" } }, dependencies);
    expect(buyer.profiles).toEqual(["public"]);
    expect(buyer.templates).not.toHaveProperty("service");
    const enrollment = await configHelpers.templatesResponseForRequest({ query: { enroll: "true" } }, { ...dependencies, includeHidden: true });
    expect(enrollment).not.toHaveProperty("service");
  });

  test("workflowsForVisibleTemplates filters steps based on visible templates", () => {
    const workflows = {
      prod: { steps: [{ template: "nginx" }, { template: "missing" }, "simple" ] },
      other: { name: "other" },
    };
    const templates = { nginx: { image: "nginx" } };
    const filtered = configHelpers.workflowsForVisibleTemplates(workflows, templates);
    expect(filtered.prod.steps).toEqual([{ template: "nginx" }, "simple"]);
    expect(filtered.other).toEqual({ name: "other" });
  });

  test("workflowsForVisibleTemplates drops workflows once all template steps are hidden", () => {
    const filtered = configHelpers.workflowsForVisibleTemplates({
      hidden: { steps: [{ template: "missing" }] },
      emptyName: { steps: [{ label: "manual" }] },
    }, { visible: { image: "nginx" } });

    expect(filtered.hidden).toBeUndefined();
    expect(filtered.emptyName.steps).toEqual([{ label: "manual" }]);
  });

  test("enrollmentTemplateUsage default implementation reports no usage", () => {
    expect(configHelpers.enrollmentTemplateUsage({ templates: { nginx: {} } }, "prod", "nginx")).toBe(0);
  });

  test("templateEntryByName finds templates by exact and case-insensitive name", () => {
    const templates = { NGINX: { image: "nginx" }, redis: { image: "redis" } };
    expect(configHelpers.templateEntryByName(templates, "NGINX")).toEqual({ name: "NGINX", template: { image: "nginx" } });
    expect(configHelpers.templateEntryByName(templates, "nginx")).toEqual({ name: "NGINX", template: { image: "nginx" } });
    expect(configHelpers.templateEntryByName(templates, "none")).toBeNull();
    expect(configHelpers.templateEntryByName(templates)).toBeNull();
    expect(configHelpers.templateEntryByName({ scalar: "nginx" }, "scalar")).toEqual({ name: "scalar", template: {} });
    expect(configHelpers.templateEntryByName(null, "nginx")).toBeNull();
  });

  test("workflowsWithoutTemplate removes matching template steps and drops empty workflows", () => {
    const workflows = {
      prod: { steps: [{ template: "nginx" }, { template: "redis" }, "nginx"] },
      empty: { steps: [{ template: "nginx" }] },
      other: { name: "other" },
    };
    const result = configHelpers.workflowsWithoutTemplate(workflows, "nginx", plainObject);
    expect(result.prod.steps).toEqual([{ template: "redis" }]);
    expect(result.empty).toBeUndefined();
    expect(result.other).toEqual({ name: "other" });
    expect(configHelpers.workflowsWithoutTemplate({ manual: { steps: [{ label: "manual" }] } }, "nginx", plainObject).manual.steps).toEqual([{ label: "manual" }]);
    expect(configHelpers.workflowsWithoutTemplate(workflows, "", plainObject)).toEqual(workflows);
  });

  test("cleanStoredConfig falls back to the first profile when none is selected", () => {
    const config = { profiles: { alpha: { tag: "a" }, beta: { tag: "b" } } };
    const cleaned = configHelpers.cleanStoredConfig(config, (profiles) => profiles, (profiles) => profiles, plainObject);
    expect(cleaned.profile).toBe("alpha");
    expect(cleaned.config_profile).toBe("alpha");
  });
});

describe("api config routes", () => {
  test("branding settings and images use the configured context store", async () => {
    let remote = { brandings: {}, assets: {}, error_page_branding: '' };
    const store = { read: async () => structuredClone(remote), update: async fn => { const next = structuredClone(remote); fn(next); remote = next; } };
    const { routes, getState } = createRoutes({ brandingStore: store, selectedProfileConfig: () => ({ netbox: 'http://paashup', token: 'token' }) });
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(16)]).toString('base64');
    const saved = mockResponse();
    await routes['POST /admin/brandings']({ body: { name: 'Acme', logo_upload: webp } }, saved);
    expect(saved.body.branding.brand_logo).toContain('/branding-assets/');
    expect(Object.values(remote.assets)).toEqual([webp]);
    expect(getState().brandings).toBeUndefined();
    await routes['POST /admin/error-page-branding']({ body: { name: 'Acme' } }, mockResponse());
    expect(remote.error_page_branding).toBe('Acme');
    await routes['DELETE /admin/brandings/:name']({ params: { name: 'Acme' } }, mockResponse());
    expect(remote).toEqual({ brandings: {}, assets: {}, error_page_branding: '' });
  });
  test("buyers receive the monthly price for payment-enabled profiles without template secrets", async () => {
    const { routes } = createRoutes({
      authorization: { isProtectedAdmin: () => false },
      selectedProfileConfig: ({ profile }) => ({ payment_required: profile === 'paid' }),
      templatesForVisibleProfiles: async () => ({ Paid: { config_profile: 'paid', monthly_price_cents: 3950, env: [{ value: 'secret' }] }, Free: { config_profile: 'free', monthly_price_cents: 100 } }),
    });
    const res = mockResponse();
    await routes['GET /templates']({ query: {} }, res);
    expect(res.body).toEqual({ Paid: { display_name: '', aliases: [], config_profile: 'paid', payment_required: true, monthly_price_cents: 3950 }, Free: { display_name: '', aliases: [], config_profile: 'free', payment_required: false } });
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });

  test('buyers do not receive invalid paid-template prices or private fields', async () => {
    const { routes } = createRoutes({
      authorization: { isProtectedAdmin: () => false },
      selectedProfileConfig: () => ({ payment_required: true }),
      templatesForRequest: async () => ({
        Negative: { monthly_price_cents: -1, env: ['private'] },
        Fractional: { monthly_price_cents: 0.5 },
        Free: { monthly_price_cents: 0 },
      }),
    });
    const res = mockResponse();
    await routes['GET /templates']({ query: { profile: 'prod' } }, res);
    expect(res.body.Negative).toEqual({ display_name: '', aliases: [], config_profile: 'prod', payment_required: true });
    expect(res.body.Fractional).toEqual({ display_name: '', aliases: [], config_profile: 'prod', payment_required: true });
    expect(res.body.Free).toEqual({ display_name: '', aliases: [], config_profile: 'prod', payment_required: true, monthly_price_cents: 0 });
    expect(JSON.stringify(res.body)).not.toContain('private');
  });

  test('buyers receive the requested profile when an older template has no profile', async () => {
    const { routes } = createRoutes({
      authorization: { isProtectedAdmin: () => false },
      selectedProfileConfig: ({ profile }) => ({ payment_required: profile === 'paid' }),
      templatesForRequest: async () => ({ Legacy: { monthly_price_cents: 500, env: ['secret'] } }),
    });
    const res = mockResponse();
    await routes['GET /templates']({ query: { config_profile: 'paid' } }, res);
    expect(res.body).toEqual({ Legacy: { display_name: '', aliases: [], config_profile: 'paid', payment_required: true, monthly_price_cents: 500 } });
  });

  test('buyers receive friendly names and aliases without private template data', async () => {
    const { routes } = createRoutes({
      authorization: { isProtectedAdmin: () => false },
      templatesForRequest: async () => ({ Guide: { image: 'registry:5000/curioo/city-guide:v1', display_name: 'Guide', aliases: ['audio guide', 'city guide'], env: ['private'] }, Tiles: { image: 'curioo/tile-server:v1' }, Disabled: { image: 'hidden:v1', saashup_enabled: false } }),
    });
    const res = mockResponse();
    await routes['GET /templates']({ query: { profile: 'prod' } }, res);
    expect(res.body.Guide).toMatchObject({ display_name: 'Guide', aliases: ['audio guide', 'city guide'] });
    expect(res.body.Tiles).toMatchObject({ display_name: 'tile-server', aliases: [] });
    expect(res.body.Disabled.saashup_enabled).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain('private');
  });

  test("rejects invalid monthly template prices", async () => {
    const { routes } = createRoutes();
    for (const price of [-1, 1.5, '200', 100000001]) {
      const res = mockResponse();
      await routes['POST /templates']({ body: { tile: { image: 'tile', monthly_price_cents: price } }, query: {} }, res);
      expect(res.statusCode).toBe(400);
    }
  });
  test("mail routes report default failure details", async () => {
    const { routes } = createRoutes({
      sendContactEmail: async () => { throw {}; },
      sendTestEmail: async () => { throw {}; },
    });

    const testEmailRes = mockResponse();
    await routes["POST /test-email"]({ body: {} }, testEmailRes);
    expect(testEmailRes.statusCode).toBe(500);
    expect(testEmailRes.body).toEqual({ detail: "email test failed" });

    const contactRes = mockResponse();
    await routes["POST /contact"]({ body: {}, query: {} }, contactRes);
    expect(contactRes.statusCode).toBe(502);
    expect(contactRes.body).toEqual({ detail: "contact email failed" });
  });

  test("mail and registry secret routes include default response fallbacks", async () => {
    const { routes } = createRoutes({
      registrySecretForTemplate: (template, image) => `${template}:${image || "none"}`,
      registryWebhookSecret: "default-secret",
      sendTestEmail: async () => ({}),
    });

    const emailRes = mockResponse();
    await routes["POST /test-email"]({ body: {} }, emailRes);
    expect(emailRes.body).toMatchObject({
      status: "sent",
      message_id: "",
      accepted: [],
      rejected: [],
      response: "",
    });

    const defaultSecretRes = mockResponse();
    await routes["GET /registry-webhook-secret"]({ query: {} }, defaultSecretRes);
    expect(defaultSecretRes.body).toEqual({ secret: "" });

    const templateSecretRes = mockResponse();
    await routes["GET /registry-webhook-secret"]({ query: { template: "Tile" } }, templateSecretRes);
    expect(templateSecretRes.body).toEqual({ secret: "Tile:none" });
  });

  test("config route redacts credentials for all users", async () => {
    const state = {
      config: {
        customer_name: "Acme",
        profile: "prod",
        config_profile: "prod",
        profiles: {
          prod: {
            netbox: "https://netbox.example.com",
            token: "secret",
            proxy: "http://proxy:secret@example.com",
            domain: "example.com",
            tag: "tile",
            enrollment_limit: 2,
            smtp_config: "mailer:smtp-secret@smtp.example.com:587",
            saashup_visible: true,
          },
        },
      },
      templates: {},
      workflows: {},
      logs: "",
    };
    const selectedProfileConfig = ({ profile }) => state.config.profiles[profile] || {};
    const nonAdmin = createRoutes({
      isAdminAllowed: () => false,
      readState: () => state,
      selectedProfileConfig,
    });
    const admin = createRoutes({
      isAdminAllowed: () => true,
      readState: () => state,
      selectedProfileConfig,
    });

    const nonAdminRes = mockResponse();
    await nonAdmin.routes["GET /config"]({}, nonAdminRes);
    expect(nonAdminRes.body.profiles.prod).toMatchObject({
      domain: "example.com",
      tag: "tile",
      enrollment_limit: 2,
      netbox_configured: true,
      token_configured: true,
      proxy_configured: true,
      smtp_configured: true,
    });
    expect(nonAdminRes.body.domain).toBeUndefined();
    expect(nonAdminRes.body.tag).toBeUndefined();
    expect(nonAdminRes.body.enrollment_limit).toBeUndefined();
    expect(JSON.stringify(nonAdminRes.body)).not.toContain("secret");
    expect(JSON.stringify(nonAdminRes.body)).not.toContain("netbox.example.com");

    const adminRes = mockResponse();
    await admin.routes["GET /config"]({}, adminRes);
    expect(adminRes.body.profiles.prod).toMatchObject({
      domain: "example.com",
      tag: "tile",
      enrollment_limit: 2,
      netbox_configured: true,
      token_configured: true,
      proxy_configured: true,
      smtp_configured: true,
    });
    expect(adminRes.body.domain).toBeUndefined();
    expect(adminRes.body.tag).toBeUndefined();
    expect(adminRes.body.enrollment_limit).toBeUndefined();
    expect(JSON.stringify(adminRes.body)).not.toContain("secret");
    expect(JSON.stringify(adminRes.body)).not.toContain("netbox.example.com");

    const adminFullRes = mockResponse();
    await admin.routes["GET /admin/config"]({}, adminFullRes);
    expect(adminFullRes.body.profiles.prod).toMatchObject({
      netbox: "https://netbox.example.com",
      token_hint: "cret",
      token_configured: true,
      proxy: "http://proxy:secret@example.com",
      smtp_config: "mailer:smtp-secret@smtp.example.com:587",
      domain: "example.com",
      tag: "tile",
      enrollment_limit: 2,
    });
    expect(adminFullRes.body.profiles.prod.profiles).toBeUndefined();
    expect(adminFullRes.body.netbox).toBeUndefined();
    expect(adminFullRes.body.token).toBeUndefined();
    expect(adminFullRes.body.domain).toBeUndefined();
    expect(adminFullRes.body.tag).toBeUndefined();
  });

  test("admin environment route returns only Dockerfile environment variables", async () => {
    const { routes } = createRoutes({
      processEnv: {
        NODE_ENV: "test",
        PUBLIC_IMAGE: "true",
        UNRELATED_SECRET: "do-not-send",
      },
      readDockerfile: () => [
        "FROM node:24-alpine",
        "ENV NODE_ENV=production \\",
        "    PUBLIC_IMAGE=false \\",
        "    ADMIN_ALLOWED_EMAILS=\"\"",
      ].join("\n"),
    });

    const res = mockResponse();
    await routes["GET /admin/environment"]({}, res);

    expect(res.body).toEqual({
      variables: [
        { name: "NODE_ENV", value: "test" },
        { name: "PUBLIC_IMAGE", value: "true" },
        { name: "ADMIN_ALLOWED_EMAILS", value: "" },
      ],
    });
    expect(JSON.stringify(res.body)).not.toContain("UNRELATED_SECRET");
  });

  test("admin config route returns an empty object when config is not stored", async () => {
    const { routes } = createRoutes();
    const res = mockResponse();

    await routes["GET /admin/config"]({}, res);

    expect(res.body).toEqual({});
  });

  test("admin environment route returns no variables when Dockerfile cannot be read", async () => {
    const { routes } = createRoutes({
      readDockerfile: () => {
        throw new Error("missing Dockerfile");
      },
    });
    const res = mockResponse();

    await routes["GET /admin/environment"]({}, res);

    expect(res.body).toEqual({ variables: [] });
  });

  test("admin environment route uses the default Dockerfile reader dependency", async () => {
    const { routes } = createRoutes({
      dockerfilePath: "/definitely/not/a/dockerfile",
    });
    const res = mockResponse();

    await routes["GET /admin/environment"]({}, res);

    expect(res.body).toEqual({ variables: [] });
  });

  test("config route defaults to non-admin responses", async () => {
    const state = {
      config: {
        customer_name: "Acme",
        profile: "prod",
        profiles: {
          prod: {
            domain: "example.com",
            netbox: "https://netbox.example.com",
            token: "secret",
          },
        },
      },
      templates: {},
      workflows: {},
      logs: "",
    };
    const { routes } = createRoutes({
      isAdminAllowed: undefined,
      readState: () => state,
      selectedProfileConfig: ({ profile }) => state.config.profiles[profile] || {},
    });

    const res = mockResponse();
    await routes["GET /config"]({}, res);

    expect(res.body.profiles.prod).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain("secret");
  });

  test("webhook keeps the parallel_upgrade profile option", async () => {
    const { routes, getState } = createRoutes({ syncTemplatesToPaaShupConfigContext: vi.fn().mockResolvedValue(null) });
    const res = mockResponse();
    await routes["GET /webhook"]({
      query: {
        profile: "prod",
        profiles: JSON.stringify({
          prod: { netbox: "https://netbox.example.com", token: "secret", tag: "tile", parallel_upgrade: true },
          staging: { netbox: "https://netbox.example.com", token: "secret", tag: "staging" },
        }),
      },
    }, res);

    expect(res.body.profiles.prod.parallel_upgrade).toBe(true);
    expect(res.body.profiles.staging.parallel_upgrade).toBeUndefined();
    expect(getState().config.profiles.prod.parallel_upgrade).toBe(true);
  });

  test("webhook accepts profile values from imported profiles and empty fallbacks", async () => {
    const syncTemplatesToPaaShupConfigContext = vi.fn().mockResolvedValue(null);
    const { routes } = createRoutes({ syncTemplatesToPaaShupConfigContext });

    const profileRes = mockResponse();
    await routes["GET /webhook"]({
      query: {
        profile: "prod",
        profiles: JSON.stringify({ prod: { netbox: "https://netbox.example.com", token: "secret", tag: "tile" } }),
      },
    }, profileRes);
    expect(profileRes.body).toMatchObject({ netbox: "https://netbox.example.com", token_hint: "cret", token_configured: true, tag: "tile" });

    const emptyRes = mockResponse();
    await routes["GET /webhook"]({
      query: { profile: "empty", owner_env_var: "   ", profiles: JSON.stringify({ empty: {} }) },
    }, emptyRes);
    expect(emptyRes.body).toMatchObject({ netbox: "", tag: "", owner_env_var: "SAASHUP_OWNER" });

    const cloudflareRes = mockResponse();
    await routes["GET /webhook"]({
      query: { profile: "filtered", cloudflare_filter: "false", profiles: JSON.stringify({ filtered: {} }) },
    }, cloudflareRes);
    expect(cloudflareRes.body.cloudflare_filter).toBe(false);

    const preserve = createRoutes();
    preserve.setState({
      config: {
        customer_name: "Acme",
        profile: "prod",
        config_profile: "prod",
        profiles: {
          prod: {
            netbox: "https://netbox.example.com",
            token: "secret",
            proxy: "http://proxy:secret@example.com",
            smtp_config: "mailer:smtp-secret@smtp.example.com:587",
            domain: "old.example.com",
            tag: "old",
          },
        },
      },
      templates: {},
      workflows: {},
      logs: "",
    });
    const preserveRes = mockResponse();
    await preserve.routes["GET /webhook"]({
      query: {
        profile: "prod",
        domain: "new.example.com",
        tag: "new",
        profiles: JSON.stringify({
          prod: {
            netbox_configured: true,
            token_configured: true,
            smtp_configured: true,
          },
        }),
      },
    }, preserveRes);
    expect(preserveRes.body).toMatchObject({
      netbox: "https://netbox.example.com",
      token_hint: "cret",
      token_configured: true,
      proxy: "http://proxy:secret@example.com",
      smtp_config: "mailer:smtp-secret@smtp.example.com:587",
      domain: "new.example.com",
      tag: "new",
    });

    const failed = createRoutes({
      syncTemplatesToPaaShupConfigContext: async () => { throw {}; },
    });
    const failedRes = mockResponse();
    await failed.routes["GET /webhook"]({ query: { profile: "prod", profiles: JSON.stringify({ prod: {} }) } }, failedRes);
    expect(failedRes.body.template_catalog_sync).toEqual({ action: "failed", detail: "template catalog sync failed" });
  });

  test("profile saves preserve hidden tokens and allow deliberate replacement", async () => {
    const fixture = createRoutes({ stripeConfigured: () => true, syncTemplatesToPaaShupConfigContext: vi.fn().mockResolvedValue(null) });
    fixture.setState({ config: { profile: "prod", profiles: {
      prod: { netbox: "https://prod.test", token: "prod-secret", tag: "prod" },
      stage: { netbox: "https://stage.test", token: "stage-secret", tag: "stage" },
    } } });
    const profiles = JSON.stringify({ prod: { tag: "prod", payment_required: true }, stage: { tag: "stage" } });
    const response = mockResponse();
    await fixture.routes["POST /webhook"]({ method: "POST", body: { profile: "prod", profiles } }, response);
    expect(fixture.getState().config.profiles.prod).toMatchObject({ token: "prod-secret", payment_required: true });
    expect(fixture.getState().config.profiles.stage.token).toBe("stage-secret");
    expect(JSON.stringify(response.body)).not.toContain("prod-secret");
    expect(JSON.stringify(response.body)).not.toContain("stage-secret");
    await fixture.routes["POST /webhook"]({ method: "POST", body: { profile: "prod", token: "replacement-token", profiles } }, mockResponse());
    expect(fixture.getState().config.profiles.prod.token).toBe("replacement-token");
    expect(fixture.getState().config.profiles.stage.token).toBe("stage-secret");
  });

  test("enabling payment requires Stripe setup for saves and imports", async () => {
    const fixture = createRoutes({ stripeConfigured: () => false });
    const profiles = { prod: { tag: "prod", payment_required: true } };
    const res = mockResponse();
    await fixture.routes["POST /webhook"]({ method: "POST", body: { profile: "prod", profiles } }, res);
    expect(res.statusCode).toBe(409);
    expect(res.body.detail).toContain("Stripe");
    expect(fixture.getState().config.profiles).toBeUndefined();
    const imported = mockResponse();
    await fixture.routes["POST /portable-config"]({ body: { profiles } }, imported);
    expect(imported.statusCode).toBe(409);
    fixture.setState({ config: { profiles: { prod: { payment_required: true } } } });
    const disable = mockResponse();
    await fixture.routes["POST /webhook"]({ method: "POST", body: { profile: "prod", profiles: { prod: { payment_required: false } } } }, disable);
    expect(fixture.getState().config.profiles.prod.payment_required).toBe(false);
  });

  test("templates route filters workflows for owner-only catalog requests", async () => {
    const { routes, setState } = createRoutes();
    setState({
      config: { profile: "prod", config_profile: "prod" },
      templates: { Tile: { image: "saashup/tile" } },
      workflows: {
        keep: { steps: [{ template: "Tile" }] },
        drop: { steps: [{ template: "Missing" }] },
      },
      logs: "",
    });

    const res = mockResponse();
    await routes["GET /templates"]({ query: { include_workflows: "true", owner_only: "true" } }, res);
    expect(res.body.workflows.keep.steps).toEqual([{ template: "Tile" }]);
    expect(res.body.workflows.drop).toBeUndefined();
  });

  test("templates route includes workflows for requested profiles and returns plain templates otherwise", async () => {
    const { routes } = createRoutes({
      templatesForRequest: async () => ({ Tile: { image: "saashup/tile" } }),
      workflowsForRequest: async () => ({ deploy: { steps: [{ template: "Tile" }] } }),
      templatesForVisibleProfiles: async () => ({ Visible: { image: "saashup/visible" } }),
    });

    const withWorkflowsRes = mockResponse();
    await routes["GET /templates"]({ query: { profile: "prod", include_workflows: "true" } }, withWorkflowsRes);
    expect(withWorkflowsRes.body).toEqual({
      templates: { Tile: { image: "saashup/tile" } },
      workflows: { deploy: { steps: [{ template: "Tile" }] } },
      profiles: ["prod"],
    });

    const templatesOnlyRes = mockResponse();
    await routes["GET /templates"]({ query: { profile: "prod" } }, templatesOnlyRes);
    expect(templatesOnlyRes.body).toEqual({ Tile: { image: "saashup/tile" } });

    const visibleTemplatesOnlyRes = mockResponse();
    await routes["GET /templates"]({ query: {} }, visibleTemplatesOnlyRes);
    expect(visibleTemplatesOnlyRes.body).toEqual({ Visible: { image: "saashup/visible" } });
  });

  test("templates route returns visible templates when workflows are not requested", async () => {
    const { routes } = createRoutes({
      templatesForVisibleProfiles: async () => ({ Tile: { image: "saashup/tile" } }),
    });
    const res = mockResponse();

    await routes["GET /templates"]({ query: { include_workflows: "false" } }, res);

    expect(res.body).toEqual({ Tile: { image: "saashup/tile" } });
  });

  test("templates route reports default sync failure details", async () => {
    const { routes } = createRoutes({
      syncTemplatesToPaaShupConfigContext: async () => { throw {}; },
    });

    const res = mockResponse();
    await routes["POST /templates"]({ body: { tile: { image: "saashup/tile" } }, query: {} }, res);
    expect(res.statusCode).toBe(502);
    expect(res.body).toEqual({ detail: "template sync failed", payload: undefined });
  });

  test("enroll template delete handles singular usage and local validation errors", async () => {
    const singular = createRoutes({
      enrollmentTemplateDeleteUsage: async () => ({ total: 1, blocked: 1, owned: 0 }),
    });
    const singularRes = mockResponse();
    await singular.routes["DELETE /enroll/template/:name"]({ params: { name: "Tile" }, query: { profile: "prod" } }, singularRes);
    expect(singularRes.statusCode).toBe(409);
    expect(singularRes.body.detail).toBe('Template "Tile" is used by 1 instance.');

    const plural = createRoutes({
      enrollmentTemplateDeleteUsage: async () => ({ total: 2, blocked: 2, owned: 0 }),
    });
    const pluralRes = mockResponse();
    await plural.routes["DELETE /enroll/template/:name"]({ params: { name: "Tile" }, query: { profile: "prod" } }, pluralRes);
    expect(pluralRes.statusCode).toBe(409);
    expect(pluralRes.body.detail).toBe('Template "Tile" is used by 2 instances.');

    const notFound = createRoutes({ enrollmentTemplateDeleteUsage: async () => ({ total: 0, blocked: 0, owned: 0 }) });
    const notFoundRes = mockResponse();
    await notFound.routes["DELETE /enroll/template/:name"]({ params: { name: "Missing" }, query: { profile: "prod" } }, notFoundRes);
    expect(notFoundRes.statusCode).toBe(404);
    expect(notFoundRes.body.code).toBe("template_not_found");

    const notOwned = createRoutes({ authorization: { email: () => 'owner@example.com', isAdmin: () => false }, enrollmentTemplateDeleteUsage: async () => ({ total: 0, blocked: 0, owned: 0 }) });
    notOwned.setState({
      config: {},
      templates: { Tile: { creator_email: "other@example.com", image: "saashup/tile" } },
      workflows: {},
      logs: "",
    });
    const notOwnedRes = mockResponse();
    await notOwned.routes["DELETE /enroll/template/:name"]({ params: { name: "Tile" }, query: { profile: "prod" } }, notOwnedRes);
    expect(notOwnedRes.statusCode).toBe(403);
    expect(notOwnedRes.body.code).toBe("template_not_owned");

    const wrongProfile = createRoutes({ enrollmentTemplateDeleteUsage: async () => ({ total: 0, blocked: 0, owned: 0 }) });
    wrongProfile.setState({
      config: {},
      templates: { Tile: { profile: "other", creator_email: "owner@example.com", image: "saashup/tile" } },
      workflows: {},
      logs: "",
    });
    const wrongProfileRes = mockResponse();
    await wrongProfile.routes["DELETE /enroll/template/:name"]({ params: { name: "Tile" }, query: {} }, wrongProfileRes);
    expect(wrongProfileRes.statusCode).toBe(404);
    expect(wrongProfileRes.body.code).toBe("template_not_found");
  });

  test("enroll template delete rejects requests without a template name", async () => {
    const { routes } = createRoutes();
    const res = mockResponse();

    await routes["DELETE /enroll/template/:name"]({ params: {}, query: { profile: "prod" } }, res);

    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe("template_required");
  });

  test("local enroll template delete handles auth guards and local catalog entries", async () => {
    const missingAuth = createRoutes({ authUserFromRequest: () => ({}) });
    const missingAuthRes = mockResponse();
    await missingAuth.routes["DELETE /enroll/template/:name"]({ params: { name: "Tile" }, query: { profile: "prod" } }, missingAuthRes);
    expect(missingAuthRes.statusCode).toBe(401);
    expect(missingAuthRes.body.code).toBe("auth_required");

    const blankName = createRoutes();
    const blankNameRes = mockResponse();
    await blankName.routes["DELETE /enroll/template/:name"]({ params: { name: "   " }, query: { profile: "prod" } }, blankNameRes);
    expect(blankNameRes.statusCode).toBe(400);
    expect(blankNameRes.body.code).toBe("template_required");

    const missingNameRes = mockResponse();
    await blankName.routes["DELETE /enroll/template/:name"]({ params: {}, query: { profile: "prod" } }, missingNameRes);
    expect(missingNameRes.statusCode).toBe(400);
    expect(missingNameRes.body.code).toBe("template_required");

    const { getState, routes, setState } = createRoutes({ authUserFromRequest: () => ({ user: "owner@example.com" }) });
    setState({
      config: { profile: "prod", config_profile: "prod" },
      templates: { Tile: { creator_email: "owner@example.com", image: "saashup/tile" } },
      workflows: {
        templates: { steps: [{ template: "Tile" }, { template: "Other" }] },
      },
      logs: "",
    });

    const res = mockResponse();
    await routes["DELETE /enroll/template/:name"]({ params: { name: "Tile" }, query: { profile: "prod" } }, res);

    expect(res.body).toEqual({ deleted: true, template: "Tile" });
    expect(getState().templates.Tile).toBeUndefined();
    expect(getState().workflows.templates.steps).toEqual([{ template: "Other" }]);
  });

  test("portable config import falls back to existing config profile and imported names", async () => {
    const { getState, routes, setState } = createRoutes();
    setState({ config: { config_profile: "stored" }, templates: {}, workflows: {}, logs: "" });

    const existingRes = mockResponse();
    await routes["POST /portable-config"]({ body: { config: {}, profiles: {} } }, existingRes);
    expect(existingRes.body).toEqual({ status: "imported", profiles: 0 });
    expect(getState().config.profile).toBe("stored");

    setState({ config: {}, templates: {}, workflows: {}, logs: "" });
    const importedNameRes = mockResponse();
    await routes["POST /portable-config"]({
      body: { config: {}, profiles: { alpha: { tag: "a" } } },
    }, importedNameRes);
    expect(importedNameRes.body).toEqual({ status: "imported", profiles: 1 });
    expect(getState().config.profile).toBe("alpha");

    setState({ config: {}, templates: {}, workflows: {}, logs: "" });
    const emptyRes = mockResponse();
    await routes["POST /portable-config"]({ body: { config: {}, profiles: {} } }, emptyRes);
    expect(emptyRes.body).toEqual({ status: "imported", profiles: 0 });
    expect(getState().config.profile).toBe("");
  });

  test('portable config chooses the alphabetically first imported profile when none is selected', async () => {
    const { routes, getState } = createRoutes();
    const result = mockResponse();
    await routes['POST /portable-config']({ body: { profiles: { zeta: { tag: 'z' }, alpha: { tag: 'a' } } } }, result);
    expect(result.body).toEqual({ status: 'imported', profiles: 2 });
    expect(getState().config.profile).toBe('alpha');
  });
});

test('template edits preserve ownership and reject another owner and privileged fields', async () => {
  const { routes, setState, getState } = createRoutes({ authorization: { email: () => 'owner@example.com', isAdmin: () => false, policy: () => ({ manage_templates: true }) } });
  setState({ config: {}, templates: { mine: { creator_email: 'owner@example.com', image: 'old', config_profile: 'prod' }, theirs: { creator_email: 'other@example.com', image: 'other', config_profile: 'prod' } }, workflows: {} });
  const good = mockResponse();
  await routes['PUT /enroll/template/:name']({ params: { name: 'mine' }, query: { profile: 'prod' }, body: { image: 'new' } }, good);
  expect(good.statusCode).toBe(200);
  expect(getState().templates.mine).toMatchObject({ image: 'new', creator_email: 'owner@example.com' });
  const other = mockResponse();
  await routes['PUT /enroll/template/:name']({ params: { name: 'theirs' }, query: { profile: 'prod' }, body: { image: 'new' } }, other);
  expect(other.statusCode).toBe(404);
  const spoof = mockResponse();
  await routes['PUT /enroll/template/:name']({ params: { name: 'mine' }, query: { profile: 'prod' }, body: { creator_email: 'other@example.com' } }, spoof);
  expect(spoof.statusCode).toBe(400);
  expect(getState().templates.theirs.image).toBe('other');
});


test('administrators may update and delete another owner’s template', async () => {
  const { routes, setState, getState } = createRoutes();
  setState({ config: {}, templates: { theirs: { creator_email: 'other@example.com', image: 'old', config_profile: 'prod' } }, workflows: {} });
  const updated = mockResponse();
  await routes['PUT /enroll/template/:name']({ params: { name: 'theirs' }, query: { profile: 'prod' }, body: { image: 'new' } }, updated);
  expect(updated.statusCode).toBe(200);
  expect(getState().templates.theirs).toMatchObject({ image: 'new', creator_email: 'other@example.com' });
  const deleted = mockResponse();
  await routes['DELETE /enroll/template/:name']({ params: { name: 'theirs' }, query: { profile: 'prod' }, headers: {} }, deleted);
  expect(deleted.statusCode).toBe(200);
  expect(getState().templates.theirs).toBeUndefined();
});

test('deleting an enrolled Forgejo image archives its repository as best effort', async () => {
  for (const fail of [false, true]) {
    const publisherFetch = vi.fn(async () => { if (fail) throw new Error('offline'); return { ok: true, json: async () => ({ status: 'archived', name: 'app_20261217T143000Z' }) }; });
    const fixture = createRoutes({ publisherSecret: 'fixture-secret', publisherFetch, enrollmentTemplateDeleteUsage: async () => ({ total: 0 }) });
    fixture.setState({ config: {}, templates: { app: { image: '127.0.0.1:3003/integration-publisher/app', creator_email: 'owner@example.com' } }, workflows: {} });
    const res = mockResponse();
    await fixture.routes['DELETE /enroll/template/:name']({ params: { name: 'app' }, query: { profile: 'prod' } }, res);
    expect(res.body).toMatchObject({ deleted: true, forge_archive: fail ? { status: 'failed' } : { status: 'archived', name: 'app_20261217T143000Z' } });
    expect(fixture.getState().templates.app).toBeUndefined();
    expect(JSON.parse(publisherFetch.mock.calls[0][1].body)).toEqual({ name: 'app' });
  }
});

test('does not archive a Forgejo repository used by another template', async () => {
  const publisherFetch = vi.fn();
  const image = '127.0.0.1:3003/integration-publisher/app';
  const fixture = createRoutes({ publisherSecret: 'fixture-secret', publisherFetch, enrollmentTemplateDeleteUsage: async () => ({ total: 0 }) });
  fixture.setState({ config: {}, templates: { app: { image }, other: { image: `${image}:v1` } }, workflows: {} });
  const res = mockResponse();
  await fixture.routes['DELETE /enroll/template/:name']({ params: { name: 'app' }, query: { profile: 'prod' } }, res);
  expect(res.body).toMatchObject({ deleted: true, forge_archive: { status: 'in_use' } });
  expect(publisherFetch).not.toHaveBeenCalled();
});

test('does not archive a Forgejo repository used in a hidden profile', async () => {
  const image = '127.0.0.1:3003/integration-publisher/app';
  const publisherFetch = vi.fn();
  const fixture = createRoutes({
    publisherSecret: 'fixture-secret', publisherFetch, enrollmentTemplateDeleteUsage: async () => ({ total: 0 }),
    templatesForRequest: async (_req, profile) => profile === 'hidden' ? { other: { image } } : { app: { image } },
  });
  fixture.setState({ config: { profiles: { hidden: { saashup_visible: false } } }, templates: {}, workflows: {} });
  const res = mockResponse();
  await fixture.routes['DELETE /enroll/template/:name']({ params: { name: 'app' }, query: { profile: 'prod' } }, res);
  expect(res.body).toMatchObject({ deleted: true, forge_archive: { status: 'in_use' } });
  expect(publisherFetch).not.toHaveBeenCalled();
});
