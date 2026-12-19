const { registerOperationRoutes } = require("../../api/operations");
const { containerConfigConflict } = require("../../lib/docker");

function mockResponse() {
  return {
    body: undefined,
    statusCode: 200,
    json(payload) {
      this.body = payload;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
  };
}

function createRoutes(overrides = {}) {
  const routes = {};
  const logs = [];
  const asyncOperations = [];
  const app = {
    post(path, ...handlers) {
      routes[path] = handlers.at(-1);
    },
  };
  const defaultDependencies = {
    authorization: { requireAdmin: (_req, _res, next) => next(), requireProtectedAdmin: (_req, _res, next) => next(), requireProtectedLogin: (_req, _res, next) => next(), isAdmin: () => true, isProtectedAdmin: () => true },
    asyncOperation: (res, fn) => {
      res.status(202).json({ status: "requested" });
      const promise = fn();
      asyncOperations.push(promise);
      return promise;
    },
    authRedirectPayloadFromContainer: (labels) => labels?.auth_payload || null,
    authRedirectRequested: (labels) => labels?.auth_requested === true,
    authUserFromRequest: () => ({ email: "owner@example.com" }),
    bindPayloadsFromForm: () => [],
    labelMapFromContainer: (container) => container?.labels || {},
    unregisterAuthRedirects: vi.fn(),
    canCreatePublicImage: () => true,
    currentEnrollmentUsage: async () => ({ reached: false }),
    currentUsage: async () => ({ reached: false }),
    deleteContainerVolumes: vi.fn(),
    deleteDnsRecord: vi.fn(),
    deleteVolumesEnabled: () => false,
    dockerHosts: async () => [],
    exactContainerNameMatches: (containers) => containers,
    hostIdQuery: async () => ({ host_id: 1 }),
    hostName: (item) => item?.host?.name || item?.host || "host",
    instanceShort: (value) => String(value || "").split(".")[0],
    isContainerRunning: () => false,
    logLine: (message) => logs.push(message),
    PaaShupClient: class {
      constructor() {
        this.list = async () => [];
        this.request = async () => ({ payload: {} });
      }
    },
    oidcAuth: { loginRequired: (_req, _res, next) => next() },
    recordEnrollment: vi.fn(),
    recreateContainers: vi.fn(),
    requestContainerOperation: vi.fn(),
    selectedProfileConfig: (body) => ({ ...body, profile: body.profile || "prod", profiles: { prod: { saashup_visible: true, domain: "example.com" } }, domain: "example.com", tag: body.tag || "prod" }),
    updateEnrollmentInstanceStatus: vi.fn(),
    validateEnrollmentTemplate: async () => true,
    validateOrderTemplate: async () => ({ name: 'demo', template: { image: 'demo', version: 'v1' } }),
    hasMounts: () => false,
    orderDataFromTemplate: (body, entry, config, email) => ({ ...body, ...config, image: entry.template.image, version: entry.template.version, saashup_owner: email }),
    valueText: (value) => String(value || ""),
    waitForContainerStopped: vi.fn(),
    waitForHostReady: vi.fn(),
    waitForRequest: (data) => data.wait === "true",
    createInstance: vi.fn().mockResolvedValue(true),
  };

  registerOperationRoutes(app, { ...defaultDependencies, ...overrides });
  return { asyncOperations, logs, routes };
}

test("create blocks public enrollment but allows orders when disabled for non-admin users", async () => {
  const { routes } = createRoutes({ canCreatePublicImage: () => false });

  const orderRes = mockResponse();
  await routes["/create"]({ body: { order_request: "true" } }, orderRes);
  expect(orderRes.statusCode).toBe(202);
  expect(orderRes.body).toEqual({ status: "requested" });

  const enrollRes = mockResponse();
  await routes["/create"]({ body: { enroll_request: "true" } }, enrollRes);
  expect(enrollRes.statusCode).toBe(403);
  expect(enrollRes.body).toEqual({
    code: "public_image_disabled",
    detail: "Only administrators can create or enroll images.",
  });
});

describe("api operation routes", () => {
  test('shared enrollment limit blocks orders across buyers and releases the lock', async () => {
    const release = vi.fn();
    const enrollmentInstanceLimit = { limit: () => 5, acquire: vi.fn(() => release), count: vi.fn().mockResolvedValue(5) };
    const createInstance = vi.fn();
    const { routes } = createRoutes({ enrollmentInstanceLimit, createInstance });
    const res = mockResponse();
    await routes['/create']({ body: { wait: 'true', order_request: 'true', order_template: 'demo', profile: 'prod' } }, res);
    expect(res.statusCode).toBe(429);
    expect(res.body).toMatchObject({ code: 'enrollment_instance_limit_reached', max_instances: 5, used_instances: 5 });
    expect(createInstance).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  test('shared enrollment limit fails closed when inventory is unavailable', async () => {
    const release = vi.fn();
    const enrollmentInstanceLimit = { limit: () => 5, acquire: () => release, count: vi.fn().mockRejectedValue(new Error('offline')) };
    const { routes } = createRoutes({ enrollmentInstanceLimit });
    const res = mockResponse();
    await routes['/create']({ body: { order_request: 'true', order_template: 'demo', profile: 'prod' } }, res);
    expect(res.statusCode).toBe(503);
    expect(res.body.code).toBe('enrollment_instance_limit_unavailable');
    expect(release).toHaveBeenCalledOnce();
  });

  test('shared limit remains locked while an asynchronous creation is pending', async () => {
    const release = vi.fn();
    let finish;
    const createInstance = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const enrollmentInstanceLimit = { limit: () => 5, acquire: () => release, count: vi.fn().mockResolvedValue(4) };
    const { routes, asyncOperations } = createRoutes({ enrollmentInstanceLimit, createInstance });
    const res = mockResponse();
    await routes['/create']({ body: { order_request: 'true', order_template: 'demo', profile: 'prod' } }, res);
    expect(res.statusCode).toBe(202);
    expect(release).not.toHaveBeenCalled();
    finish(true);
    await asyncOperations.at(-1);
    expect(release).toHaveBeenCalledOnce();
  });
  test('enrollment uses trusted profile resource limits instead of request values', async () => {
    const createInstance = vi.fn().mockResolvedValue(true);
    const selectedProfileConfig = (body) => ({ ...body, profile: body.profile || 'prod', profiles: { prod: { saashup_visible: true } }, netbox: 'https://paashup.test', token: 'token', cpu_limit: body.enroll_request ? body.cpu_limit : 0.25, memory_limit: body.enroll_request ? body.memory_limit : 268435456 });
    const { routes } = createRoutes({ createInstance, selectedProfileConfig });
    const res = mockResponse();
    await routes['/create']({ body: { wait: 'true', enroll_request: 'true', profile: 'prod', template_name: 'tile', cpu_limit: 4, memory_limit: 0 } }, res);
    expect(res.statusCode).toBe(200);
    expect(createInstance.mock.calls[0][1]).toMatchObject({ cpu_limit: 0.25, memory_limit: 268435456 });
  });
  test('waited recreation reports completion, incomplete work and errors', async () => {
    const recreateContainers = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('pull failed'));
    const { routes } = createRoutes({ recreateContainers, waitForRequest: (data) => data.wait === true });
    const body = { image: '127.0.0.1:3003/admin/app', version: 'v1', profile: 'local', wait: true };
    for (const [status, payload] of [[200, { status: 'finished' }], [422, { status: 'failed' }], [502, { status: 'failed', detail: 'pull failed' }]]) {
      const res = mockResponse();
      await routes['/recreate']({ body }, res);
      expect(res.statusCode).toBe(status);
      expect(res.body).toEqual(payload);
    }
    const invalid = mockResponse();
    await routes['/recreate']({ body: { wait: true } }, invalid);
    expect(invalid.statusCode).toBe(400);
    expect(recreateContainers).toHaveBeenCalledTimes(3);
  });

  test("waited instance restart reports verified completion and timeout", async () => {
    const requestContainerOperation = vi.fn()
      .mockImplementationOnce(async (_client, _container, _operation, _prefix, progress) => { progress('requested'); progress('ready'); return true; })
      .mockImplementationOnce(async (_client, _container, _operation, _prefix, progress) => { progress('requested'); progress('timeout'); return false; });
    const { routes } = createRoutes({
      requestContainerOperation,
      waitForRequest: (data) => data.wait === true,
      PaaShupClient: class { async list() { return [{ id: 'one', name: 'app' }]; } },
    });
    const body = { wait: true, restart_mode: 'instance', instance: 'app.example', operate_action: 'restart' };
    const success = mockResponse();
    await routes['/restart']({ body }, success);
    expect(success.statusCode).toBe(200);
    expect(success.body).toEqual({ status: 'finished', events: ['requested', 'ready'] });
    const timeout = mockResponse();
    await routes['/restart']({ body }, timeout);
    expect(timeout.statusCode).toBe(504);
    expect(timeout.body).toEqual({ status: 'timeout', code: 'operation_timeout', events: ['requested', 'timeout'] });
  });

  test('waited restart rejects ambiguous or missing instances', async () => {
    const requestContainerOperation = vi.fn();
    const { routes } = createRoutes({ requestContainerOperation, waitForRequest: (data) => data.wait === true });
    const badMode = mockResponse();
    await routes['/restart']({ body: { wait: true, restart_mode: 'image' } }, badMode);
    expect(badMode.statusCode).toBe(400);
    const missing = mockResponse();
    await routes['/restart']({ body: { wait: true, restart_mode: 'instance', instance: 'missing' } }, missing);
    expect(missing.statusCode).toBe(404);
    expect(requestContainerOperation).not.toHaveBeenCalled();
  });

  test('waited restart reports no instance when the profile has no matching hosts', async () => {
    const list = vi.fn();
    const { routes } = createRoutes({
      waitForRequest: () => true,
      hostIdQuery: async () => ({ host_id: '__none__' }),
      PaaShupClient: class { async list(...args) { return list(...args); } },
    });
    const response = mockResponse();
    await routes['/restart']({ body: { restart_mode: 'instance', instance: 'app.example' } }, response);
    expect(response.statusCode).toBe(404);
    expect(response.body).toEqual({ code: 'instance_not_found' });
    expect(list).not.toHaveBeenCalled();
  });

  test('waited restart still requires instance ownership', async () => {
    const requestContainerOperation = vi.fn(async (_client, _container, _operation, _prefix, progress) => { progress('requested'); progress('ready'); return true; });
    const authorization = { isAdmin: () => false, isProtectedAdmin: () => false, policy: () => ({ restart_instances: true }), trustedProfile: () => ({}), ownsContainer: (_req, container) => container.owner === 'alice' };
    const { routes } = createRoutes({
      oidcAuth: { enabled: true }, authorization, requestContainerOperation,
      waitForRequest: (data) => data.wait === true,
      PaaShupClient: class { async list(_path, query) { return [{ id: 'one', owner: query.name }]; } },
    });
    const owned = mockResponse();
    await routes['/restart']({ body: { wait: true, restart_mode: 'instance', instance: 'alice.example' } }, owned);
    expect(owned.statusCode).toBe(200);
    const other = mockResponse();
    await routes['/restart']({ body: { wait: true, restart_mode: 'instance', instance: 'bob.example' } }, other);
    expect(other.statusCode).toBe(404);
    expect(requestContainerOperation).toHaveBeenCalledTimes(1);
  });
  test("restart logs when no Docker hosts match the selected tag", async () => {
    const { asyncOperations, logs, routes } = createRoutes({
      hostIdQuery: async () => ({ host_id: "__none__" }),
    });
    const res = mockResponse();

    routes["/restart"]({ body: { tag: "missing" } }, res);
    await asyncOperations.at(-1);

    expect(res.statusCode).toBe(202);
    expect(logs).toContain("RESTART : no Docker hosts found with tag missing");
  });

  test("restart defaults invalid actions and restarts containers by image", async () => {
    const requestContainerOperation = vi.fn();
    class PaaShupClient {
      async list(path, query) {
        if (path.includes("/images/")) return [{ id: "image-1" }, { id: "image-2" }];
        if (query.image_id === "image-1") return [{ id: "container-1" }];
        return [{ id: "container-2" }];
      }
    }
    const { asyncOperations, logs, routes } = createRoutes({
      PaaShupClient,
      requestContainerOperation,
    });

    routes["/restart"]({ body: { image: "repo/app", restart_version: "1.0", operate_action: "bounce" } }, mockResponse());
    await asyncOperations.at(-1);

    expect(requestContainerOperation).toHaveBeenCalledTimes(2);
    expect(requestContainerOperation.mock.calls.map((call) => call[2])).toEqual(["restart", "restart"]);
    expect(logs).toContain("RESTART : finished restart loop");
  });

  test("create wait mode marks enrollments failed when create fails", async () => {
    const updateEnrollmentInstanceStatus = vi.fn();
    const error = Object.assign(new Error("create failed"), { statusCode: 503, payload: { id: "bad" } });
    const { routes } = createRoutes({
      createInstance: vi.fn().mockRejectedValue(error),
      updateEnrollmentInstanceStatus,
    });
    const res = mockResponse();

    await routes["/create"]({ body: { wait: "true", enroll_request: "true", template_name: "tile", profile: "prod" } }, res);

    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ detail: "create failed", payload: { id: "bad" } });
    expect(updateEnrollmentInstanceStatus).toHaveBeenCalledWith(expect.any(Object), "prod", "tile", "failed");
  });

  test("create returns singular max instance and enrollment limit messages", async () => {
    const orderRoutes = createRoutes({
      currentUsage: async () => ({ reached: true, max: 1, used: 1 }),
    }).routes;
    const orderRes = mockResponse();
    await orderRoutes["/create"]({ body: { order_request: "true" } }, orderRes);
    expect(orderRes.statusCode).toBe(429);
    expect(orderRes.body).toMatchObject({
      code: "max_instances_reached",
      detail: "You have reached your maximum of 1 instance for this config.",
      requester_email: "owner@example.com",
    });

    const enrollRoutes = createRoutes({
      currentEnrollmentUsage: async () => ({ reached: true, max: 1, used: 1 }),
    }).routes;
    const enrollRes = mockResponse();
    await enrollRoutes["/create"]({ body: { enroll_request: "true" } }, enrollRes);
    expect(enrollRes.statusCode).toBe(429);
    expect(enrollRes.body).toMatchObject({
      code: "enrollment_limit_reached",
      detail: "You have reached your maximum of 1 enrolled image for this config.",
    });
  });

  test("create returns plural max instance and enrollment limit messages", async () => {
    const orderRoutes = createRoutes({
      currentUsage: async () => ({ reached: true, max: 2, used: 2 }),
    }).routes;
    const orderRes = mockResponse();
    await orderRoutes["/create"]({ body: { order_request: "true" } }, orderRes);
    expect(orderRes.statusCode).toBe(429);
    expect(orderRes.body).toMatchObject({
      code: "max_instances_reached",
      detail: "You have reached your maximum of 2 instances for this config.",
      requester_email: "owner@example.com",
    });

    const enrollRoutes = createRoutes({
      currentEnrollmentUsage: async () => ({ reached: true, max: 2, used: 2 }),
    }).routes;
    const enrollRes = mockResponse();
    await enrollRoutes["/create"]({ body: { enroll_request: "true" } }, enrollRes);
    expect(enrollRes.statusCode).toBe(429);
    expect(enrollRes.body).toMatchObject({
      code: "enrollment_limit_reached",
      detail: "You have reached your maximum of 2 enrolled images for this config.",
    });
  });

  test("create wait mode uses fallback error details when an operation throws a non-error", async () => {
    const { routes } = createRoutes({
      createInstance: vi.fn().mockRejectedValue({ payload: { id: "opaque" } }),
    });
    const res = mockResponse();

    await routes["/create"]({ body: { wait: "true" } }, res);

    expect(res.statusCode).toBe(502);
    expect(res.body).toEqual({ detail: "operation failed", payload: { id: "opaque" } });
  });

  test("async create failures mark enrolled templates failed before bubbling", async () => {
    const updateEnrollmentInstanceStatus = vi.fn();
    const { asyncOperations, routes } = createRoutes({
      createInstance: vi.fn().mockRejectedValue(new Error("async create failed")),
      updateEnrollmentInstanceStatus,
    });
    const res = mockResponse();

    await routes["/create"]({ body: { enroll_request: "true", template_name: "tile", profile: "prod" } }, res);
    await expect(asyncOperations.at(-1)).rejects.toThrow("async create failed");

    expect(res.statusCode).toBe(202);
    expect(updateEnrollmentInstanceStatus).toHaveBeenCalledWith(expect.any(Object), "prod", "tile", "failed");
  });

  test("create failures use order template and instance fallbacks when marking enrollments failed", async () => {
    const waitUpdateEnrollmentInstanceStatus = vi.fn();
    const waitRoutes = createRoutes({
      createInstance: vi.fn().mockRejectedValue(new Error("wait failed")),
      updateEnrollmentInstanceStatus: waitUpdateEnrollmentInstanceStatus,
    }).routes;
    await waitRoutes["/create"]({ body: { wait: "true", enroll_request: "true", order_template: "order-template", profile: "prod" } }, mockResponse());
    expect(waitUpdateEnrollmentInstanceStatus).toHaveBeenCalledWith(expect.any(Object), "prod", "order-template", "failed");

    const waitInstanceUpdateEnrollmentInstanceStatus = vi.fn();
    const waitInstanceRoutes = createRoutes({
      createInstance: vi.fn().mockRejectedValue(new Error("wait failed")),
      updateEnrollmentInstanceStatus: waitInstanceUpdateEnrollmentInstanceStatus,
    }).routes;
    await waitInstanceRoutes["/create"]({ body: { wait: "true", enroll_request: "true", instance: "instance-template", profile: "prod" } }, mockResponse());
    expect(waitInstanceUpdateEnrollmentInstanceStatus).toHaveBeenCalledWith(expect.any(Object), "prod", "instance-template", "failed");

    const asyncUpdateEnrollmentInstanceStatus = vi.fn();
    const { asyncOperations, routes } = createRoutes({
      createInstance: vi.fn().mockRejectedValue(new Error("async failed")),
      updateEnrollmentInstanceStatus: asyncUpdateEnrollmentInstanceStatus,
    });
    await routes["/create"]({ body: { enroll_request: "true", instance: "instance-template", profile: "prod" } }, mockResponse());
    await expect(asyncOperations.at(-1)).rejects.toThrow("async failed");
    expect(asyncUpdateEnrollmentInstanceStatus).toHaveBeenCalledWith(expect.any(Object), "prod", "instance-template", "failed");
  });

  test("create rejects duplicate env vars before any side effect", async () => {
    const createInstance = vi.fn();
    const recordEnrollment = vi.fn();
    const { logs, routes } = createRoutes({ containerConfigConflict, createInstance, recordEnrollment });
    const res = mockResponse();

    await routes["/create"]({
      body: {
        enroll_request: "true",
        instance: "app",
        port_value: "8080",
        var_env_key: ["OIDC_ISSUER", "OIDC_ISSUER"],
        var_env_value: ["https://a", "https://b"],
      },
    }, res);

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({
      code: "duplicate_env_var",
      detail: "Duplicate environment variable: OIDC_ISSUER",
      keys: ["OIDC_ISSUER"],
    });
    expect(createInstance).not.toHaveBeenCalled();
    expect(recordEnrollment).not.toHaveBeenCalled();
    expect(logs).toContain("CREATE : rejected app Duplicate environment variable: OIDC_ISSUER");
  });

  test("create rejects duplicate labels", async () => {
    const createInstance = vi.fn();
    const { routes } = createRoutes({ containerConfigConflict, createInstance });
    const res = mockResponse();

    await routes["/create"]({ body: { instance: "app", port_value: "8080", label_key: ["custom", "custom"], label_value: ["a", "b"] } }, res);

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ code: "duplicate_label", detail: "Duplicate label: custom", keys: ["custom"] });
    expect(createInstance).not.toHaveBeenCalled();
  });

  test("create reports enrollment catalog sync failures before creating instances", async () => {
    const createInstance = vi.fn();
    const { routes } = createRoutes({
      createInstance,
      recordEnrollment: vi.fn().mockRejectedValue(new Error("sync failed")),
    });
    const res = mockResponse();

    await routes["/create"]({ body: { enroll_request: "true", image: "repo/app", version: "1.0" } }, res);

    expect(res.statusCode).toBe(502);
    expect(res.body).toEqual({ code: "template_catalog_sync_failed", detail: "sync failed" });
    expect(createInstance).not.toHaveBeenCalled();
  });

  test("create reports fallback enrollment catalog sync failures", async () => {
    const createInstance = vi.fn();
    const { routes } = createRoutes({
      createInstance,
      recordEnrollment: vi.fn().mockRejectedValue({}),
    });
    const res = mockResponse();

    await routes["/create"]({ body: { enroll_request: "true", image: "repo/app", version: "1.0" } }, res);

    expect(res.statusCode).toBe(502);
    expect(res.body).toEqual({ code: "template_catalog_sync_failed", detail: "Image catalog sync failed." });
    expect(createInstance).not.toHaveBeenCalled();
  });

  test("delete wait mode reports operation errors", async () => {
    class PaaShupClient {
      async list() {
        return [{ id: "container-1", name: "demo" }];
      }
      async request() {
        throw Object.assign(new Error("delete failed"), { statusCode: 504, payload: { id: "container-1" } });
      }
    }
    const { logs, routes } = createRoutes({
      PaaShupClient,
      exactContainerNameMatches: (containers) => containers,
      waitForRequest: () => true,
    });
    const res = mockResponse();

    await routes["/delete"]({ body: { instance: "demo.example.com", wait: "true" } }, res);

    expect(res.statusCode).toBe(504);
    expect(res.body).toMatchObject({ detail: "delete failed", payload: { id: "container-1" } });
    expect(logs[0]).toContain("ERROR : delete failed");
  });

  test("delete wait mode uses fallback details for opaque operation errors", async () => {
    class PaaShupClient {
      async list() {
        return [{ id: "container-1", name: "demo" }];
      }
      async request() {
        throw { payload: { id: "container-1" } };
      }
    }
    const { routes } = createRoutes({
      PaaShupClient,
      exactContainerNameMatches: (containers) => containers,
      waitForRequest: () => true,
    });
    const res = mockResponse();

    await routes["/delete"]({ body: { instance: "demo.example.com", wait: "true" } }, res);

    expect(res.statusCode).toBe(502);
    expect(res.body).toEqual({ detail: "operation failed", payload: { id: "container-1" } });
  });

  test("delete by image logs when no exact image records match", async () => {
    class PaaShupClient {
      async list() {
        return [{ id: "image-1", name: "repo/other", version: "1.0" }];
      }
    }
    const { logs, routes } = createRoutes({
      PaaShupClient,
      waitForRequest: () => true,
    });

    await routes["/delete"]({ body: { delete_mode: "image", image: "repo/app", wait: "true" } }, mockResponse());

    expect(logs).toContain("DELETE : cannot delete image repo/app, expected at least 1 image got 0");
  });

  test("delete by image logs empty requested image values", async () => {
    class PaaShupClient {
      async list() {
        return [];
      }
    }
    const { logs, routes } = createRoutes({
      PaaShupClient,
      waitForRequest: () => true,
    });

    await routes["/delete"]({ body: { delete_mode: "image", wait: "true" } }, mockResponse());

    expect(logs).toContain("DELETE : cannot delete image , expected at least 1 image got 0");
  });

  test("delete by image logs when matching images have no containers", async () => {
    class PaaShupClient {
      async list(path) {
        if (path.includes("/images/")) return [{ id: "image-1", name: "repo/app", version: "1.0" }];
        return [];
      }
    }
    const { logs, routes } = createRoutes({
      PaaShupClient,
      waitForRequest: () => true,
    });

    await routes["/delete"]({ body: { delete_mode: "image", image: "repo/app", wait: "true" } }, mockResponse());

    expect(logs).toContain("DELETE : no containers found for image repo/app");
  });

  test("delete by image logs singular container deletion counts", async () => {
    class PaaShupClient {
      async list(path) {
        if (path.includes("/images/")) return [{ id: "image-1", name: "repo/app", version: "1.0" }];
        return [{ id: "container-1", name: "demo", host: "host-a" }];
      }
      async request() {
        return { payload: {} };
      }
    }
    const { logs, routes } = createRoutes({
      PaaShupClient,
      deleteDnsRecord: vi.fn(),
      waitForRequest: () => true,
    });

    await routes["/delete"]({ body: { delete_mode: "image", image: "repo/app", wait: "true" } }, mockResponse());

    expect(logs).toContain("DELETE : container demo deleted id=container-1");
    expect(logs).toContain("DELETE : 1 container deleted for image repo/app");
  });

  test("delete by image matches tagged refs and logs image fallback names", async () => {
    class PaaShupClient {
      async list(path, query) {
        if (path.includes("/images/")) return [{ id: "image-1", display: "repo/app:1.0" }];
        if (query.image_id === "image-1") return [
          { id: "container-1", name: "demo-1", host: "host-a" },
          { id: "container-2", name: "demo-2", host: "host-a" },
        ];
        return [];
      }
      async request() {
        return { payload: {} };
      }
    }
    const { logs, routes } = createRoutes({
      PaaShupClient,
      deleteDnsRecord: vi.fn(),
      valueText: (value) => String(value || ""),
      waitForRequest: () => true,
    });

    await routes["/delete"]({ body: { delete_mode: "image", image: "repo/app:1.0", remove_image: "on", wait: "true" } }, mockResponse());

    expect(logs).toContain("DELETE : 2 containers deleted for image repo/app:1.0");
    expect(logs).toContain("DELETE : image repo/app:1.0: deleted id=image-1");
  });

  test("delete unregisters Keycloak redirect urls before removing the container", async () => {
    const authPayload = { url: "https://guide.curioo.city", callback_path: "/api/auth/callback" };
    const requests = [];
    class PaaShupClient {
      async list() {
        return [{ id: "container-1", name: "guide", host: "host-a", labels: { auth_payload: authPayload } }];
      }
      async request(method, apiPath) {
        requests.push(`${method} ${apiPath}`);
        return { payload: {} };
      }
    }
    const unregisterAuthRedirects = vi.fn(() => requests.push("UNREGISTER"));
    const { routes } = createRoutes({
      PaaShupClient,
      deleteDnsRecord: vi.fn(),
      unregisterAuthRedirects,
      waitForRequest: () => true,
    });

    await routes["/delete"]({ body: { delete_mode: "instance", instance: "guide", wait: "true" } }, mockResponse());

    expect(unregisterAuthRedirects).toHaveBeenCalledWith(expect.anything(), authPayload, "DELETE");
    expect(requests).toEqual(["UNREGISTER", "DELETE /api/plugins/docker/containers/container-1/"]);
  });

  test("delete reports a skipped unregistration when the router rule is gone", async () => {
    class PaaShupClient {
      async list() {
        return [{ id: "container-1", name: "guide", host: "host-a", labels: { auth_requested: true } }];
      }
      async request() {
        return { payload: {} };
      }
    }
    const unregisterAuthRedirects = vi.fn();
    const { logs, routes } = createRoutes({
      PaaShupClient,
      deleteDnsRecord: vi.fn(),
      unregisterAuthRedirects,
      waitForRequest: () => true,
    });

    await routes["/delete"]({ body: { delete_mode: "instance", instance: "guide", wait: "true" } }, mockResponse());

    expect(unregisterAuthRedirects).not.toHaveBeenCalled();
    expect(logs).toContain("DELETE : redirect urls skipped for guide reason=no-public-url");
  });
});

test('an owner can restart only a single owned instance using a trusted profile', async () => {
  const operation = vi.fn().mockResolvedValue();
  const trustedProfile = vi.fn(() => ({ profile: 'prod', token: 'stored', tag: 'trusted' }));
  const containers = [{ id: 1, owner: 'owner@example.com' }];
  const { routes } = createRoutes({
    oidcAuth: { enabled: true, loginRequired: (_req, _res, next) => next() },
    authorization: { isAdmin: () => false, isProtectedAdmin: () => false, requireAdmin: (_req, _res, next) => next(), policy: () => ({ restart_instances: true }), trustedProfile, ownsContainer: (_req, item) => item.owner === 'owner@example.com' },
    PaaShupClient: class { async list() { return containers; } },
    requestContainerOperation: operation,
  });
  const good = mockResponse();
  await routes['/restart']({ body: { restart_mode: 'instance', instance: 'app.example', profile: 'prod', token: 'attacker' } }, good);
  expect(good.statusCode).toBe(202);
  expect(operation).toHaveBeenCalledWith(expect.anything(), containers[0], 'restart', 'RESTART');
  for (const action of ['start', 'stop', 'kill']) {
    const response = mockResponse();
    await routes['/restart']({ body: { restart_mode: 'instance', instance: 'app.example', operate_action: action } }, response);
    expect(response.statusCode).toBe(202);
    expect(operation).toHaveBeenCalledWith(expect.anything(), containers[0], action, action.toUpperCase());
  }
  const bad = mockResponse();
  containers[0].owner = 'other@example.com';
  await routes['/restart']({ body: { restart_mode: 'instance', instance: 'other.example' } }, bad);
  expect(bad.statusCode).toBe(404);
  const broad = mockResponse();
  await routes['/restart']({ body: { restart_mode: 'image', image: 'app' } }, broad);
  expect(broad.statusCode).toBe(403);
  expect(operation).toHaveBeenCalledTimes(4);
});

test('owner deletion only targets one owned instance and its recorded DNS name', async () => {
  const remove = vi.fn().mockResolvedValue({});
  const deleteDnsRecord = vi.fn().mockResolvedValue();
  const deleteVolumesEnabled = vi.fn(() => false);
  const container = { id: 1, name: 'mine', owner: 'alice', labels: { dns_name: 'mine.example.com' } };
  const { routes } = createRoutes({
    oidcAuth: { enabled: true, loginRequired: (_req, _res, next) => next() },
    authorization: { isAdmin: () => false, isProtectedAdmin: () => false, requireAdmin: (_req, _res, next) => next(), policy: () => ({ delete_instances: true }), trustedProfile: () => ({ tag: 'trusted' }), ownsContainer: (_req, item) => item.owner === 'alice' },
    PaaShupClient: class { async list() { return [container]; } async request(...args) { return remove(...args); } },
    labelMapFromContainer: (item) => item.labels,
    templateLabelValue: (labels, key) => labels[key],
    deleteDnsRecord,
    deleteVolumesEnabled,
  });
  const mismatch = mockResponse();
  await routes['/delete']({ body: { instance: 'mine.attacker.example', wait: 'true' } }, mismatch);
  expect(mismatch.statusCode).toBe(404);
  expect(remove).not.toHaveBeenCalled();
  const listedName = mockResponse();
  await routes['/delete']({ body: { instance: 'mine', wait: 'true', dns_name: 'attacker.example', delete_volumes: true } }, listedName);
  expect(listedName.body).toEqual({ status: 'finished' });
  expect(deleteDnsRecord).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ instance: 'mine.example.com' }));
  const good = mockResponse();
  await routes['/delete']({ body: { instance: 'mine.example.com', wait: 'true' } }, good);
  expect(good.body).toEqual({ status: 'finished' });
  expect(deleteVolumesEnabled).toHaveBeenCalledWith(expect.objectContaining({ delete_volumes: false }));
  expect(deleteDnsRecord).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ instance: 'mine.example.com' }));
  container.owner = 'bob';
  const other = mockResponse();
  await routes['/delete']({ body: { instance: 'mine.example.com', wait: 'true' } }, other);
  expect(other.statusCode).toBe(404);
  const bulk = mockResponse();
  await routes['/delete']({ body: { delete_mode: 'image', instance: 'mine.example.com' } }, bulk);
  expect(bulk.statusCode).toBe(403);
  expect(remove).toHaveBeenCalledTimes(2);
});

test('owner deletion rejects ambiguous matches and skips DNS cleanup without a recorded label', async () => {
  const remove = vi.fn().mockResolvedValue({});
  const deleteDnsRecord = vi.fn();
  const containers = [{ id: 1, name: 'mine', owner: 'alice', labels: {} }];
  const { routes } = createRoutes({
    authorization: { isProtectedAdmin: () => false, trustedProfile: () => ({}), ownsContainer: (_req, item) => item.owner === 'alice' },
    PaaShupClient: class { async list() { return containers; } async request(...args) { return remove(...args); } },
    labelMapFromContainer: (item) => item.labels,
    templateLabelValue: (labels, key) => labels[key],
    deleteDnsRecord,
  });
  containers.push({ ...containers[0], id: 2 });
  const ambiguous = mockResponse();
  await routes['/delete']({ body: { instance: 'mine', wait: 'true' } }, ambiguous);
  expect(ambiguous.statusCode).toBe(404);
  expect(remove).not.toHaveBeenCalled();
  containers.pop();
  const result = mockResponse();
  await routes['/delete']({ body: { instance: 'mine', wait: 'true' } }, result);
  expect(result.body).toEqual({ status: 'finished' });
  expect(deleteDnsRecord).not.toHaveBeenCalled();
});

test('non-admin create uses stored upstream credentials instead of caller overrides', async () => {
  const createInstance = vi.fn().mockResolvedValue(true);
  const trustedProfile = vi.fn(() => ({ netbox: 'https://trusted.example', token: 'fixture-token', proxy: '', profiles: {} }));
  const { routes } = createRoutes({
    oidcAuth: { enabled: true },
    authorization: { isAdmin: () => false, trustedProfile },
    createInstance,
    selectedProfileConfig: () => ({ netbox: 'https://trusted.example', token: 'fixture-token', proxy: '' }),
    waitForRequest: () => true,
  });
  const res = mockResponse();
  await routes['/create']({ body: { order_request: 'true', netbox: 'https://attacker.example', proxy: 'http://attacker.example', image: 'demo' } }, res);
  expect(res.statusCode).toBe(200);
  expect(createInstance).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ netbox: 'https://trusted.example', token: 'fixture-token', proxy: '', image: 'demo' }), expect.anything());
});

test('payment-enabled orders require a verified payment setup using the stored profile', async () => {
  const createInstance = vi.fn().mockResolvedValue(true);
  let ready = false;
  const buyerPayments = { readyForOrder: vi.fn(async () => ready) };
  const { routes } = createRoutes({
    selectedProfileConfig: ({ profile }) => ({ profile: profile || 'paid', payment_required: true }),
    buyerPayments, createInstance, waitForRequest: () => true,
  });
  const req = { body: { order_request: 'true', profile: 'paid', payment_required: false }, paymentIdentity: { subject: 'buyer' } };
  const missing = mockResponse();
  await routes['/create'](req, missing);
  expect(missing.statusCode).toBe(402);
  expect(missing.body.code).toBe('payment_setup_required');
  expect(createInstance).not.toHaveBeenCalled();
  ready = true;
  const success = mockResponse();
  await routes['/create'](req, success);
  expect(success.statusCode).toBe(200);
  expect(createInstance).toHaveBeenCalledOnce();
  buyerPayments.readyForOrder.mockRejectedValueOnce(new Error('Stripe unavailable'));
  const unavailable = mockResponse();
  await routes['/create'](req, unavailable);
  expect(unavailable.statusCode).toBe(503);
  expect(unavailable.body.code).toBe('payment_check_unavailable');
  expect(createInstance).toHaveBeenCalledOnce();
});

test('orders cannot use a different profile to bypass the template payment requirement', async () => {
  const createInstance = vi.fn().mockResolvedValue(true);
  const buyerPayments = { readyForOrder: vi.fn(async () => false) };
  const { routes } = createRoutes({
    selectedProfileConfig: ({ profile }) => ({ profile: profile || 'paid', payment_required: (profile || 'paid') === 'paid' }),
    validateOrderTemplate: async () => ({ name: 'demo', template: { config_profile: 'paid', image: 'demo', version: 'v1' } }),
    buyerPayments, createInstance, waitForRequest: () => true,
  });
  const mismatch = mockResponse();
  await routes['/create']({ body: { order_request: 'true', profile: 'free' } }, mismatch);
  expect(mismatch.statusCode).toBe(403);
  expect(mismatch.body.code).toBe('template_profile_mismatch');
  const missing = mockResponse();
  await routes['/create']({ body: { order_request: 'true', profile: 'paid' } }, missing);
  expect(missing.statusCode).toBe(402);
  expect(createInstance).not.toHaveBeenCalled();
});

test('creation holds the shared payment guard through asynchronous provisioning', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const { createPaymentGuard } = require('../../lib/payment-guard');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payment-create-'));
  try {
    const paymentStore = { state: {}, async update(fn) { fn(this.state); } };
    const paymentGuard = createPaymentGuard(paymentStore);
    const identity = { issuer: 'https://id.test', subject: 'buyer', email: 'buyer@example.test' };
    let complete;
    const created = new Promise((resolve) => { complete = resolve; });
    const { routes, asyncOperations } = createRoutes({
      paymentGuard, paymentInventory: { hasObservedInstance: async () => true },
      createInstance: () => created,
    });
    const response = mockResponse();
    await routes['/create']({ body: { order_request: 'true', instance: 'app' }, paymentIdentity: identity }, response);
    expect(response.statusCode).toBe(202);
    await expect(paymentGuard.acquire(identity, 'remove-card')).rejects.toThrow('in progress');
    complete(true);
    await Promise.all(asyncOperations);
    const release = await paymentGuard.acquire(identity, 'remove-card');
    const blocked = mockResponse();
    await routes['/create']({ body: { order_request: 'true', instance: 'app' }, paymentIdentity: identity }, blocked);
    expect(blocked.statusCode).toBe(409);
    await release();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('uncertain creation keeps its durable guard', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const { createPaymentGuard } = require('../../lib/payment-guard');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'payment-create-'));
  try {
    const paymentStore = { state: {}, async update(fn) { fn(this.state); } };
    const paymentGuard = createPaymentGuard(paymentStore);
    const identity = { issuer: 'https://id.test', subject: 'buyer', email: 'buyer@example.test' };
    const { routes } = createRoutes({ paymentGuard, paymentInventory: { hasObservedInstance: async () => false }, waitForRequest: () => true, createInstance: async () => true });
    const response = mockResponse();
    await routes['/create']({ body: { order_request: 'true', instance: 'app' }, paymentIdentity: identity }, response);
    expect(response.statusCode).toBe(200);
    await expect(createPaymentGuard(paymentStore).acquire(identity, 'remove-card')).rejects.toThrow('in progress');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('asynchronous creation retains its guard when inventory verification fails', async () => {
  const identity = { issuer: 'issuer', subject: 'buyer', email: 'buyer@example.test' };
  const release = vi.fn();
  const { routes, asyncOperations } = createRoutes({
    paymentGuard: { acquire: () => release },
    paymentInventory: { hasObservedInstance: async () => { throw new Error('inventory offline'); } },
    createInstance: async () => true,
  });
  const response = mockResponse();
  await routes['/create']({ body: { order_request: 'true', instance: 'app' }, paymentIdentity: identity }, response);
  await Promise.all(asyncOperations);
  expect(response.statusCode).toBe(202);
  expect(release).not.toHaveBeenCalled();
});

test('creation verifies the DNS name before releasing the payment guard when no instance name is supplied', async () => {
  const identity = { issuer: 'issuer', subject: 'buyer', email: 'buyer@example.test' };
  for (const wait of [false, true]) {
    const release = vi.fn();
    const hasObservedInstance = vi.fn(async () => true);
    const { routes, asyncOperations } = createRoutes({
      paymentGuard: { acquire: () => release }, paymentInventory: { hasObservedInstance },
      waitForRequest: () => wait, createInstance: async () => true,
    });
    const response = mockResponse();
    await routes['/create']({ body: { order_request: true, dns_name: 'app.example.test' }, paymentIdentity: identity }, response);
    await Promise.all(asyncOperations);
    expect(response.statusCode).toBe(wait ? 200 : 202);
    expect(hasObservedInstance).toHaveBeenCalledWith([identity.email], 'app.example.test');
    expect(release).toHaveBeenCalledOnce();
  }
});

test.each([false, true])('creation releases its payment guard after observing the container name when DNS differs (wait: %s)', async (wait) => {
  const { createPaymentInventory } = require('../../lib/payment-inventory');
  const identity = { issuer: 'issuer', subject: 'buyer', email: 'buyer@example.test' };
  const inventory = createPaymentInventory({
    readState: () => ({ config: { profiles: { prod: {} } } }),
    parseProfiles: value => value,
    selectedProfileConfig: () => ({ netbox: 'http://paashup.test', token: 'token' }),
    PaaShupClient: class { async request() { return { payload: [{ status: 'running', name: 'container', display: 'website.example.test', labels: { dns_name: 'website.example.test', owner: identity.email } }] }; } },
    labelMapFromContainer: container => container.labels,
    templateLabelValue: (labels, key) => labels[key] || '',
    ownerEnvVarName: () => 'OWNER', containerEnvValue: () => '',
  });
  const release = vi.fn();
  const { routes, asyncOperations } = createRoutes({
    paymentGuard: { acquire: () => release }, paymentInventory: inventory,
    waitForRequest: () => wait, createInstance: async () => true,
  });
  const response = mockResponse();
  await routes['/create']({ body: { order_request: true, instance: 'container', dns_name: 'website.example.test' }, paymentIdentity: identity }, response);
  await Promise.all(asyncOperations);
  expect(response.statusCode).toBe(wait ? 200 : 202);
  expect(release).toHaveBeenCalledOnce();
});

test('creation returns a safe error if acquiring its payment guard fails', async () => {
  const identity = { issuer: 'issuer', subject: 'buyer', email: 'buyer@example.test' };
  for (const [error, status, detail] of [
    [Object.assign(new Error('already in progress'), { status: 409 }), 409, 'already in progress'],
    [new Error('private disk path'), 503, 'Unable to coordinate instance creation.'],
  ]) {
    const createInstance = vi.fn();
    const { routes } = createRoutes({ paymentGuard: { acquire: () => { throw error; } }, createInstance });
    const response = mockResponse();
    await routes['/create']({ body: { order_request: 'true', instance: 'app' }, paymentIdentity: identity }, response);
    expect(response.statusCode).toBe(status);
    expect(response.body).toEqual({ code: 'payment_operation_in_progress', detail });
    expect(createInstance).not.toHaveBeenCalled();
  }
});

test('creation requires verified identity when Stripe is configured and fails closed on configuration errors', async () => {
  const paymentGuard = { acquire: vi.fn() };
  for (const stripeConfigured of [() => true, () => { throw new Error('unavailable'); }]) {
    const { routes } = createRoutes({ oidcAuth: { enabled: true, loginRequired: (_req, _res, next) => next() }, stripeConfigured, paymentGuard });
    const res = mockResponse(); await routes['/create']({ body: { order_request: true } }, res);
    expect(res.statusCode).toBe(403); expect(res.body.code).toBe('payment_identity_required');
  }
  expect(paymentGuard.acquire).not.toHaveBeenCalled();
});

test('creation remains available without payment identity when Stripe is not configured', async () => {
  const paymentGuard = { acquire: vi.fn() };
  const { routes, asyncOperations } = createRoutes({ oidcAuth: { enabled: true }, paymentGuard });
  const res = mockResponse(); await routes['/create']({ body: { order_request: true } }, res); await Promise.all(asyncOperations);
  expect(res.statusCode).toBe(202);
  expect(paymentGuard.acquire).not.toHaveBeenCalled();
});

test('creation retains the guard when inventory verification fails and releases it after rejection', async () => {
  const identity = { issuer: 'issuer', subject: 'buyer', email: 'buyer@example.test' };
  const release = vi.fn();
  const guard = { acquire: () => release };
  const unavailable = createRoutes({ paymentGuard: guard, paymentInventory: { hasObservedInstance: async () => { throw new Error('offline'); } }, waitForRequest: () => true, createInstance: async () => true });
  const res = mockResponse(); await unavailable.routes['/create']({ paymentIdentity: identity, body: { order_request: true, instance: 'app' } }, res);
  expect(res.statusCode).toBe(200); expect(release).not.toHaveBeenCalled();
  const rejected = createRoutes({ paymentGuard: guard, hasMounts: () => true });
  const bad = mockResponse(); await rejected.routes['/create']({ paymentIdentity: identity, body: { order_request: true } }, bad);
  expect(bad.statusCode).toBe(400); expect(release).toHaveBeenCalledOnce();
});

test('deletion is blocked while another operation holds the customer guard', async () => {
  const identity = { issuer: 'issuer', subject: 'buyer', email: 'buyer@example.test' };
  const guard = { acquire: async () => { throw Object.assign(new Error('operation in progress'), { status: 409 }); } };
  const { routes } = createRoutes({ paymentGuard: guard });
  const response = mockResponse();
  await routes['/delete']({ paymentIdentity: identity, body: { instance: 'app' } }, response);
  expect(response.statusCode).toBe(409);
});

test.each([
  [Object.assign(new Error('operation in progress'), { status: 409 }), 409, 'operation in progress'],
  [new Error('private storage details'), 503, 'Unable to coordinate instance deletion.'],
])('deletion reports payment guard errors safely', async (error, status, detail) => {
  const { routes } = createRoutes({ paymentGuard: { acquire: async () => { throw error; } } });
  const res = mockResponse();
  await routes['/delete']({ paymentIdentity: { email: 'buyer@example.test' }, body: { instance: 'app' } }, res);
  expect(res.statusCode).toBe(status);
  expect(res.body).toEqual({ code: 'payment_operation_in_progress', detail });
});

test.each([true, false])('releases the deletion guard after administrator deletion (wait=%s)', async wait => {
  const release = vi.fn();
  const { routes, asyncOperations } = createRoutes({ paymentGuard: { acquire: async () => release }, waitForRequest: () => wait, PaaShupClient: class { async list() { return [{ id: 1, name: 'app' }]; } async request() { return { payload: {} }; } } });
  const res = mockResponse();
  await routes['/delete']({ paymentIdentity: { email: 'buyer@example.test' }, body: { instance: 'app', delete_mode: 'instance' } }, res);
  await Promise.all(asyncOperations);
  expect(res.statusCode).toBe(wait ? 200 : 202);
  expect(release).toHaveBeenCalledOnce();
});

test.each([true, false])('releases creation guard if no container was created and creation returns false (wait=%s)', async wait => {
  const release = vi.fn();
  const { routes, asyncOperations } = createRoutes({ paymentGuard: { acquire: async () => release }, waitForRequest: () => wait, createInstance: async req => { req.paymentGuardNoContainer = true; return false; } });
  const res = mockResponse();
  await routes['/create']({ paymentIdentity: { email: 'buyer@example.test' }, body: { order_request: true } }, res);
  await Promise.all(asyncOperations);
  expect(res.statusCode).toBe(wait ? 422 : 202);
  expect(release).toHaveBeenCalledOnce();
});

test('waited recreation validates the image version and masks errors without a message', async () => {
  const { routes, logs } = createRoutes({ recreateContainers: async () => { throw {}; } });
  const missing = mockResponse();
  await routes['/recreate']({ body: { wait: 'true', image: 'app' } }, missing);
  expect(missing.statusCode).toBe(400);
  const failed = mockResponse();
  await routes['/recreate']({ body: { wait: 'true', image: 'app', version: 'v1' } }, failed);
  expect(failed.statusCode).toBe(502);
  expect(failed.body).toEqual({ status: 'failed', detail: 'operation failed' });
  expect(logs).toContain('RECREATE : failed operation failed');
});

test.each([true, false])('releases customer guard when creation fails before requesting a container (wait=%s)', async (wait) => {
  const release = vi.fn();
  const { routes, asyncOperations } = createRoutes({
    paymentGuard: { acquire: async () => release },
    waitForRequest: () => wait,
    createInstance: async req => { req.paymentGuardNoContainer = true; throw new Error('network selection failed'); },
  });
  const response = mockResponse();
  await routes['/create']({ paymentIdentity: { issuer: 'issuer', subject: 'buyer', email: 'buyer@example.test' }, body: { order_request: true } }, response);
  await Promise.allSettled(asyncOperations);
  expect(release).toHaveBeenCalledOnce();
});

test('restart and delete fail safely when instance lookup is unavailable', async () => {
  const authorization = { isProtectedAdmin: () => false, trustedProfile: () => ({}), ownsContainer: () => true };
  const unavailable = createRoutes({ authorization, PaaShupClient: class { async list() { throw Object.assign(new Error('inventory offline'), { statusCode: 503 }); } } });
  const restart = mockResponse(); await unavailable.routes['/restart']({ body: { restart_mode: 'instance', instance: 'app' } }, restart); expect(restart.statusCode).toBe(503);
  const remove = mockResponse(); await unavailable.routes['/delete']({ body: { instance: 'app' } }, remove); expect(remove.statusCode).toBe(503);
  const noHosts = createRoutes({ authorization, hostIdQuery: async () => ({ host_id: '__none__' }) });
  const notFound = mockResponse(); await noHosts.routes['/restart']({ body: { restart_mode: 'instance', instance: 'app' } }, notFound); expect(notFound.statusCode).toBe(404);
  const invalid = mockResponse(); await noHosts.routes['/restart']({ body: { restart_mode: 'instance', instance: 'app', wait: 'true', operate_action: 'stop' } }, invalid); expect(invalid.statusCode).toBe(400);
  const deletion = mockResponse(); await noHosts.routes['/delete']({ body: { instance: 'app' } }, deletion); expect(deletion.statusCode).toBe(404);
});

test('waiting for deletion reports when no container was found', async () => {
  const { routes } = createRoutes({ waitForRequest: () => true });
  const response = mockResponse();
  await routes['/delete']({ body: { instance: 'missing.example.com' } }, response);
  expect(response.statusCode).toBe(404);
  expect(response.body.detail).toContain('expected 1 container got 0');
});

test('owned instance operations give useful errors for failures without messages', async () => {
  const authorization = { isProtectedAdmin: () => false, trustedProfile: () => ({}), ownsContainer: () => true };
  const { routes } = createRoutes({ authorization, PaaShupClient: class { async list() { throw {}; } } });
  const restart = mockResponse();
  await routes['/restart']({ body: { restart_mode: 'instance', instance: 'app' } }, restart);
  expect(restart.statusCode).toBe(502);
  expect(restart.body.detail).toBe('Instance lookup failed');
  const remove = mockResponse();
  await routes['/delete']({ body: { instance: 'app' } }, remove);
  expect(remove.statusCode).toBe(502);
  expect(remove.body.detail).toBe('Instance deletion failed');
});

test('administrator waited operations report upstream failures', async () => {
  const broken = createRoutes({ PaaShupClient: class { async list() { throw Object.assign(new Error('offline'), { statusCode: 503 }); } }, waitForRequest: () => true });
  const restart = mockResponse(); await broken.routes['/restart']({ body: { restart_mode: 'instance', instance: 'app' } }, restart); expect(restart.statusCode).toBe(503);
  const deletion = mockResponse(); await broken.routes['/delete']({ body: { instance: 'app' } }, deletion); expect(deletion.statusCode).toBe(503);
});

test('ordinary users cannot create arbitrary non-order instances', async () => {
  const { routes } = createRoutes({ oidcAuth: { enabled: true }, authorization: { isAdmin: () => false } });
  const res = mockResponse(); await routes['/create']({ body: { image: 'unapproved' } }, res);
  expect(res.statusCode).toBe(403);
  expect(res.body.detail).toContain('Administrator');
});

test('a waited restart reports upstream operation errors', async () => {
  const { routes } = createRoutes({ PaaShupClient: class { async list() { return [{ id: 1, name: 'app' }]; } }, waitForRequest: () => true, requestContainerOperation: async () => { throw Object.assign(new Error('offline'), { statusCode: 503 }); } });
  const res = mockResponse(); await routes['/restart']({ body: { restart_mode: 'instance', instance: 'app' } }, res);
  expect(res.statusCode).toBe(503); expect(res.body.code).toBe('operation_failed');
});

test('a waited restart gives a safe log message for an opaque upstream error', async () => {
  const { routes, logs } = createRoutes({ PaaShupClient: class { async list() { return [{ id: 1, name: 'app' }]; } }, waitForRequest: () => true, requestContainerOperation: async () => { throw {}; } });
  const res = mockResponse();
  await routes['/restart']({ body: { restart_mode: 'instance', instance: 'app' } }, res);
  expect(res.statusCode).toBe(502);
  expect(res.body.code).toBe('operation_failed');
  expect(logs).toContain('ERROR : operation failed');
});

test('owner deletion accepts a container display name and its recorded DNS name', async () => {
  const deleteDnsRecord = vi.fn();
  const { routes } = createRoutes({
    authorization: { isProtectedAdmin: () => false, trustedProfile: () => ({}), ownsContainer: () => true },
    PaaShupClient: class { async list() { return [{ id: 1, display: 'app', labels: { dns_name: 'app.example.test' } }]; } async request() { return {}; } },
    templateLabelValue: (labels, key) => labels[key],
    deleteDnsRecord,
    waitForRequest: () => true,
  });
  const res = mockResponse();
  await routes['/delete']({ body: { instance: 'app' } }, res);
  expect(res.body).toEqual({ status: 'finished' });
  expect(deleteDnsRecord).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ instance: 'app.example.test' }));
});

test('owner deletion uses the display name for a container without a DNS label', async () => {
  const authRedirectPayloadFromContainer = vi.fn();
  const { routes } = createRoutes({
    authorization: { isProtectedAdmin: () => false, trustedProfile: () => ({}), ownsContainer: () => true },
    PaaShupClient: class { async list() { return [{ id: 1, display: 'app', labels: {} }]; } async request() { return {}; } },
    templateLabelValue: () => '', authRedirectPayloadFromContainer,
    waitForRequest: () => true,
  });
  const res = mockResponse();
  await routes['/delete']({ body: { instance: 'app' } }, res);
  expect(res.body).toEqual({ status: 'finished' });
  expect(authRedirectPayloadFromContainer).toHaveBeenCalledWith({}, 'app');
});

test('owner deletion supports asynchronous requests after ownership validation', async () => {
  const remove = vi.fn(async () => ({}));
  const release = vi.fn();
  const { routes, asyncOperations } = createRoutes({
    authorization: { isProtectedAdmin: () => false, trustedProfile: () => ({}), ownsContainer: () => true },
    paymentGuard: { acquire: async () => release },
    PaaShupClient: class { async list() { return [{ id: 1, name: 'app', labels: {} }]; } async request(...args) { return remove(...args); } },
    templateLabelValue: () => '',
  });
  const res = mockResponse(); await routes['/delete']({ paymentIdentity: { email: 'buyer@example.test' }, body: { instance: 'app' } }, res); await Promise.all(asyncOperations);
  expect(res.statusCode).toBe(202); expect(remove).toHaveBeenCalledWith('DELETE', '/api/plugins/docker/containers/1/', expect.any(Object));
  expect(release).toHaveBeenCalledOnce();
});

test('enrollment chooses the sole profile, requires a selection for multiple profiles and derives DNS', async () => {
  const profiles = { first: { saashup_visible: true, domain: 'first.test' }, second: { saashup_visible: true, domain: 'second.test' } };
  const createInstance = vi.fn().mockResolvedValue(true);
  const selectedProfileConfig = ({ profile, ...body }) => ({ profiles, ...(profiles[profile] || {}), ...body, profile });
  const { routes } = createRoutes({ selectedProfileConfig, createInstance });
  const payload = { enroll_request: true, instance: 'nginx', wait: 'true' };
  const ambiguous = mockResponse();
  await routes['/create']({ body: { ...payload } }, ambiguous);
  expect(ambiguous.body).toMatchObject({ code: 'enrollment_profile_required', profiles: ['first', 'second'] });
  const selected = mockResponse();
  await routes['/create']({ body: { ...payload, profile: 'second' } }, selected);
  expect(selected.statusCode).toBe(200);
  expect(createInstance.mock.calls.at(-1)[1]).toMatchObject({ profile: 'second', dns_name: 'nginx.second.test' });
  delete profiles.first;
  const single = mockResponse();
  await routes['/create']({ body: { ...payload } }, single);
  expect(single.statusCode).toBe(200);
  expect(createInstance.mock.calls.at(-1)[1]).toMatchObject({ profile: 'second', dns_name: 'nginx.second.test' });
});

test('enrollment requires a DNS domain only when Traefik is enabled', async () => {
  const profiles = { worker: { saashup_visible: true } };
  const selectedProfileConfig = ({ profile, ...body }) => ({ profiles, ...profiles[profile], ...body, profile });
  const createInstance = vi.fn().mockResolvedValue(true);
  const { routes } = createRoutes({ selectedProfileConfig, createInstance });
  for (const traefik of [false, 'false', 'off', '0', 'no', ['true', 'off']]) {
    const response = mockResponse();
    await routes['/create']({ body: { enroll_request: true, instance: 'worker', wait: 'true', traefik } }, response);
    expect(response.statusCode).toBe(200);
    expect(createInstance.mock.calls.at(-1)[1].dns_name).toBeUndefined();
  }
  for (const traefik of [true, 'true', undefined]) {
    const response = mockResponse();
    await routes['/create']({ body: { enroll_request: true, instance: 'worker', wait: 'true', traefik } }, response);
    expect(response.statusCode).toBe(400);
    expect(response.body.code).toBe('enrollment_domain_required');
  }
});

test('enrollment rejects invalid DNS names before creating an instance', async () => {
  const createInstance = vi.fn();
  const { routes } = createRoutes({ createInstance });
  const res = mockResponse();
  await routes['/create']({ body: { enroll_request: true, profile: 'prod', traefik: true, instance: 'https://[' } }, res);
  expect(res.statusCode).toBe(400);
  expect(res.body.code).toBe('enrollment_dns_invalid');
  expect(createInstance).not.toHaveBeenCalled();
});

test('enrollment stops if permission is revoked while the request is being checked', async () => {
  const canCreatePublicImage = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  const createInstance = vi.fn();
  const { routes } = createRoutes({ canCreatePublicImage, createInstance });
  const res = mockResponse();
  await routes['/create']({ body: { enroll_request: true, profile: 'prod', instance: 'demo' } }, res);
  expect(res.statusCode).toBe(403);
  expect(res.body.code).toBe('public_image_disabled');
  expect(createInstance).not.toHaveBeenCalled();
});

test('enrollment rejects bind mounts inherited from profile configuration', async () => {
  const createInstance = vi.fn();
  const selectedProfileConfig = body => ({ ...body, profile: 'prod', domain: 'example.com', profiles: { prod: { saashup_visible: true, domain: 'example.com' } }, ...(body.enroll_request && { inheritedBind: true }) });
  const bindPayloadsFromForm = body => body.inheritedBind ? [{ host_path: '/private', container_path: '/data' }] : [];
  const { routes } = createRoutes({ selectedProfileConfig, bindPayloadsFromForm, createInstance });
  const res = mockResponse();
  await routes['/create']({ body: { enroll_request: true, profile: 'prod', instance: 'demo' } }, res);
  expect(res.statusCode).toBe(400);
  expect(res.body.code).toBe('bind_mount_not_allowed');
  expect(createInstance).not.toHaveBeenCalled();
});

test('enrollment derives names with paths and accepts absent DNS input', async () => {
  const createInstance = vi.fn().mockResolvedValue(true);
  const { routes } = createRoutes({ createInstance });
  for (const [dnsName, expected] of [['https://app/path?x=1#section', 'app.example.com/path?x=1#section'], ['https://app/', 'app.example.com'], ['app.other.test', 'app.other.test'], ['', undefined]]) {
    const response = mockResponse();
    const body = { enroll_request: true, profile: 'prod', traefik: true, wait: 'true', ...(dnsName && { dns_name: dnsName }) };
    await routes['/create']({ body }, response);
    expect(response.statusCode).toBe(200);
    expect(createInstance.mock.calls.at(-1)[1].dns_name).toBe(expected);
  }
});

test('administrator enrollment remains allowed when public enrollment is disabled', async () => {
  const createInstance = vi.fn().mockResolvedValue(true);
  const canCreatePublicImage = vi.fn(() => false);
  const isAdminAllowed = vi.fn(() => true);
  const { routes } = createRoutes({ createInstance, canCreatePublicImage, isAdminAllowed });
  const response = mockResponse();
  await routes['/create']({ body: { enroll_request: true, profile: 'prod', instance: 'demo', wait: 'true' } }, response);
  expect(response.statusCode).toBe(200);
  expect(canCreatePublicImage).toHaveBeenCalledTimes(2);
  expect(isAdminAllowed).toHaveBeenCalledTimes(2);
  expect(createInstance).toHaveBeenCalledOnce();
});

test('an order stops when its template is rejected', async () => {
  const createInstance = vi.fn();
  const validateOrderTemplate = vi.fn(async (_req, res) => { res.status(404).json({ code: 'template_not_found' }); return false; });
  const { routes } = createRoutes({ createInstance, validateOrderTemplate });
  const response = mockResponse();
  await routes['/create']({ body: { order_request: true, order_template: 'missing' } }, response);
  expect(response.statusCode).toBe(404);
  expect(response.body.code).toBe('template_not_found');
  expect(createInstance).not.toHaveBeenCalled();
});

test('an enrollment stops when template validation fails', async () => {
  const createInstance = vi.fn();
  const recordEnrollment = vi.fn();
  const validateEnrollmentTemplate = vi.fn(async (_req, res) => { res.status(400).json({ code: 'image_version_required' }); return false; });
  const { routes } = createRoutes({ createInstance, recordEnrollment, validateEnrollmentTemplate });
  const response = mockResponse();
  await routes['/create']({ body: { enroll_request: true, profile: 'prod', instance: 'demo' } }, response);
  expect(response.statusCode).toBe(400);
  expect(response.body.code).toBe('image_version_required');
  expect(recordEnrollment).not.toHaveBeenCalled();
  expect(createInstance).not.toHaveBeenCalled();
});

test('ordinary instance creation does not validate or record an enrollment', async () => {
  const validateEnrollmentTemplate = vi.fn();
  const recordEnrollment = vi.fn();
  const createInstance = vi.fn().mockResolvedValue(true);
  const { routes } = createRoutes({ validateEnrollmentTemplate, recordEnrollment, createInstance });
  const response = mockResponse();
  await routes['/create']({ body: { instance: 'demo', wait: 'true' } }, response);
  expect(response.statusCode).toBe(200);
  expect(createInstance).toHaveBeenCalledOnce();
  expect(validateEnrollmentTemplate).not.toHaveBeenCalled();
  expect(recordEnrollment).not.toHaveBeenCalled();
});

test('order limits identify users who have a username without an email', async () => {
  const { routes } = createRoutes({
    authUserFromRequest: () => ({ user: ' Buyer@Example.com ' }),
    currentUsage: async () => ({ reached: true, used: 1, max: 1 }),
  });
  const response = mockResponse();
  await routes['/create']({ body: { order_request: true } }, response);
  expect(response.statusCode).toBe(429);
  expect(response.body.requester_email).toBe('buyer@example.com');
});
