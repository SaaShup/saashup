const { request: apiRequest, test: base, expect } = require("@playwright/test");
const test = base.extend({
  request: async ({}, use) => {
    const context = await apiRequest.newContext({ baseURL: integrationAppUrl, extraHTTPHeaders: defaultUserHeaders });
    await use(context);
    await context.dispose();
  },
  page: async ({ page }, use) => {
    await page.goto("/login");
    await page.locator("#username").fill("admin");
    await page.locator("#password").fill("saashup");
    await page.locator("#kc-login").click();
    await page.waitForURL(`${integrationAppUrl}/`);
    await use(page);
  },
});
// Request traces can include the sandbox key and Checkout session URLs.
test.use({ trace: process.env.STRIPE_INTEGRATION_TEST_KEY ? 'off' : 'on-first-retry' });
if (process.env.STRIPE_CAPTCHA_INTERACTIVE === '1') test.use({ headless: false });

const crypto = require("crypto");
const dns = require("dns").promises;
const fs = require("fs");
const path = require("path");

const profile = process.env.INTEGRATION_PROFILE || "integration";
const appPaashupUrl = process.env.INTEGRATION_APP_PAASHUP_URL || process.env.INTEGRATION_NETBOX_URL || "http://integration-paashup:8000";
const paashupToken = process.env.INTEGRATION_PAASHUP_TOKEN || process.env.INTEGRATION_NETBOX_TOKEN || "integration";
const paashupUrl = process.env.INTEGRATION_PAASHUP_URL || "http://localhost:8001";
const agentInspectUrl = String(process.env.INTEGRATION_AGENT_INSPECT_URL || `http://127.0.0.1:${process.env.INTEGRATION_AGENT_PORT || '1881'}`).replace(/\/+$/, '');
const integrationAppUrl = process.env.INTEGRATION_APP_URL || "http://127.0.0.1:3000";
const imageName = process.env.INTEGRATION_IMAGE || "nginx";
const imageVersion = process.env.INTEGRATION_IMAGE_VERSION || "1.30.8";
const defaultWebhookImageVersion = imageName === "nginx" && imageVersion === "1.30.8" ? "1.30.9" : "";
const webhookImageVersion = String(process.env.INTEGRATION_WEBHOOK_IMAGE_VERSION || defaultWebhookImageVersion).trim();
const defaultImagePort = imageName === "saashup/curioo-tiles" ? "3000" : "80";
const imagePort = process.env.INTEGRATION_IMAGE_PORT || defaultImagePort;
const deleteDelayMs = Number.parseInt(process.env.INTEGRATION_DELETE_DELAY_MS || "10000", 10);
const containerVersionCheckDelayMs = 5_000;
const dnsDeleteCheckDelayMs = 5_000;
const containerVersionPath = imageName === 'nginx' ? '/' : '/api/version';
const integrationTraefikUrl = String(process.env.INTEGRATION_TRAEFIK_URL || `http://127.0.0.1:${process.env.INTEGRATION_TRAEFIK_PORT || "80"}`).replace(/\/+$/, "");
const integrationLogDriver = process.env.INTEGRATION_LOG_DRIVER || "syslog";
const integrationLogDriverOptions = {
  "syslog-address": process.env.INTEGRATION_SYSLOG_ADDRESS || "udp://127.0.0.1:5514",
  tag: process.env.INTEGRATION_SYSLOG_TAG || "{{.Name}}",
};
const smtpOutputDir = process.env.INTEGRATION_SMTP_OUTPUT_DIR || path.join(__dirname, "smtp-out");
const smtpMessagesFile = path.join(smtpOutputDir, "messages.jsonl");
const smtpLatestFile = path.join(smtpOutputDir, "latest.eml");
const integrationKeycloakUrl = String(process.env.INTEGRATION_KEYCLOAK_URL || `http://integration-keycloak:${process.env.INTEGRATION_KEYCLOAK_PORT || "8083"}`).trim().replace(/\/+$/, "");
const integrationKeycloakServerName = String(process.env.INTEGRATION_KEYCLOAK_SERVER_NAME || "keycloak-integration").trim();
const integrationKeycloakAdmin = String(process.env.INTEGRATION_KEYCLOAK_ADMIN || "admin").trim();
const integrationKeycloakPassword = String(process.env.INTEGRATION_KEYCLOAK_PASSWORD || "admin").trim();
const integrationKeycloakRealm = String(process.env.INTEGRATION_KEYCLOAK_REALM || "integration-realm").trim();
const integrationKeycloakClient = String(process.env.INTEGRATION_KEYCLOAK_CLIENT || "integration-client").trim();
const integrationKeycloakCallbackPath = String(process.env.INTEGRATION_KEYCLOAK_CALLBACK_PATH || "/api/auth/callback").trim();
const integrationKeycloakPostlogoutPath = String(process.env.INTEGRATION_KEYCLOAK_POSTLOGOUT_PATH || "/logout").trim();
let keycloakRealmId = "";
let keycloakClientId = "";
const integrationCloudflareZone = String(process.env.INTEGRATION_CLOUDFLARE_ZONE || "").trim().toLowerCase();
const integrationCloudflareZoneId = String(process.env.INTEGRATION_CLOUDFLARE_ZONE_ID || "").trim().toLowerCase();
const integrationCloudflareApiSecret = String(process.env.INTEGRATION_CLOUDFLARE_API_TOKEN || process.env.INTEGRATION_CLOUDFLARE_SECRET_KEY || "").trim();
const configuredIntegrationDomain = String(process.env.INTEGRATION_DOMAIN || "").trim().toLowerCase();
const integrationDomain = configuredIntegrationDomain || integrationCloudflareZone || "integration.localhost";
const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const flow = {
  templateName: `it-template-${suffix}`,
  templateInstance: `it-enroll-${suffix}`,
  duplicateTemplateInstance: `it-enroll-dup-${suffix}`,
  orderInstance: `it-order-${suffix}`,
  orderInstanceOtherUser: `it-order-other-${suffix}`,
};
let resolvedTemplateName = flow.templateName;
let resolvedTemplateInstanceName = integrationInstanceName(flow.templateInstance);
flow.templateInstanceName = integrationInstanceName(flow.templateInstance);
flow.orderInstanceName = integrationInstanceName(flow.orderInstance);
flow.orderInstanceOtherUserName = integrationInstanceName(flow.orderInstanceOtherUser);
const defaultUserEmail = String(process.env.INTEGRATION_DEFAULT_USER || "admin@local.test").trim().toLowerCase();
const defaultUserHeaders = {};
const otherUserEmail = String(process.env.INTEGRATION_OTHER_USER || "demo@local.test").trim().toLowerCase();
const otherUserHeaders = {};

test.skip(!paashupToken, "Set INTEGRATION_PAASHUP_TOKEN to a PaaShup API token before running integration tests.");
test.describe.configure({ mode: "serial" });

async function responseText(response) {
  return response.text().catch(() => "");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function expectOk(response, label) {
  if (response.ok()) return;
  throw new Error(`${label} failed with HTTP ${response.status()}: ${await responseText(response)}`);
}

async function requestSessionUser(request, headers = {}) {
  const response = await request.get("/session/user", { headers });
  await expectOk(response, "session user");
  return response.json();
}

async function orderLimitPayload(request, templateName, headers = {}) {
  const params = { profile };
  if (templateName) params.template = templateName;
  const response = await request.get("/order/limit", { params, headers });
  await expectOk(response, "order limit");
  return response.json();
}

async function postForm(request, path, fields, headers = {}) {
  return request.post(path, {
    headers: { Accept: "application/json", ...headers },
    data: fields,
  });
}

async function postPairedForm(request, path, pairs, headers = {}) {
  const body = new URLSearchParams();
  pairs.forEach(([key, value]) => body.append(key, String(value)));
  return request.post(path, {
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", ...headers },
    data: body.toString(),
  });
}

async function appLogText(request) {
  const response = await request.get("/logs", { headers: { Accept: "text/html" } });
  await expectOk(response, "read app logs");
  return responseText(response);
}

async function findKeycloakServer(request) {
  const response = await request.get(`${paashupUrl}/api/plugins/keycloak/servers/`);
  if (!response.ok()) return null;
  const servers = (await response.json()).results || [];
  return servers.find((item) => String(item?.name || "") === integrationKeycloakServerName) || null;
}

function keycloakAuthLabelPairs() {
  return [
    ["saashup.auth.callback.path", integrationKeycloakCallbackPath],
    ["saashup.auth.postlogout.path", integrationKeycloakPostlogoutPath],
    ["saashup.auth.client", integrationKeycloakClient],
    ["saashup.auth.realm", integrationKeycloakRealm],
  ];
}

function withAuthLabels(fields) {
  const pairs = Object.entries(fields).map(([key, value]) => [key, value]);
  if (!keycloakRealmId) return pairs;
  keycloakAuthLabelPairs().forEach(([key, value]) => {
    pairs.push(["label_key", key]);
    pairs.push(["label_value", value]);
  });
  return pairs;
}

async function keycloakRedirectUris(request) {
  const response = await request.get(`${paashupUrl}/api/plugins/keycloak/redirect-urls/from-keycloak/`, {
    params: { realm_id: keycloakRealmId, client: keycloakClientId },
  });
  await expectOk(response, "read redirect urls from keycloak");
  const payload = await response.json();
  return {
    redirect: Array.isArray(payload.redirect_uris) ? payload.redirect_uris : [],
    postLogout: Array.isArray(payload.post_logout_uris) ? payload.post_logout_uris : [],
  };
}

async function expectKeycloakKnowsInstance(request, instanceName, known) {
  if (!keycloakRealmId || !keycloakClientId) return;

  let seen = { redirect: [], postLogout: [] };
  try {
    await expect.poll(async () => {
      seen = await keycloakRedirectUris(request);
      return [...seen.redirect, ...seen.postLogout].some((uri) => String(uri).includes(instanceName));
    }, {
      message: `keycloak redirect uris for ${instanceName} should be ${known ? "present" : "absent"}`,
      timeout: 30_000,
    }).toBe(known);
  } catch (error) {
    throw new Error(`${error.message}\nkeycloak uris in realm ${integrationKeycloakRealm}: ${JSON.stringify(seen)}`);
  }
}

async function createUserRequestContext(emailOrHeaders) {
  const headers = typeof emailOrHeaders === "string"
    ? requestHeaders(emailOrHeaders)
    : emailOrHeaders || {};
  return apiRequest.newContext({
    baseURL: integrationAppUrl,
    extraHTTPHeaders: headers,
  });
}

function requestHeaders(email) {
  return String(email || "").trim().toLowerCase() === otherUserEmail ? otherUserHeaders : defaultUserHeaders;
}

test.beforeAll(async () => {
  const context = await apiRequest.newContext();
  const keycloak = process.env.INTEGRATION_KEYCLOAK_HOST_URL || `http://127.0.0.1:${process.env.INTEGRATION_KEYCLOAK_PORT || "8083"}`;
  const discovery = `${keycloak}/realms/integration-realm/.well-known/openid-configuration`;
  try {
    let discoveryFailure = "no response";
    try {
      await expect.poll(async () => {
        try {
          const response = await context.get(discovery, { timeout: 3000 });
          discoveryFailure = `HTTP ${response.status()}`;
          return response.status();
        } catch (error) {
          discoveryFailure = error.message.split("\n")[0];
          return 0;
        }
      }, { timeout: 60_000, message: `Keycloak discovery at ${discovery} should be available` }).toBe(200);
    } catch (error) {
      throw new Error(`Keycloak discovery failed at ${discovery}: ${discoveryFailure}. Start the integration stack with npm run integration:up and check docker compose -f tests/integration/docker-compose.yml logs keycloak. Set INTEGRATION_KEYCLOAK_HOST_URL if Keycloak is exposed at another address.`, { cause: error });
    }
    for (const [username, headers] of [["admin", defaultUserHeaders], ["demo", otherUserHeaders]]) {
      const response = await context.post(`${keycloak}/realms/integration-realm/protocol/openid-connect/token`, {
        form: { grant_type: "password", client_id: "bearer-test-client", username, password: "saashup", scope: "openid email profile" },
      });
      await expectOk(response, `obtain ${username} Keycloak token`);
      headers.Authorization = `Bearer ${(await response.json()).access_token}`;
    }
  } finally { await context.dispose(); }
});

async function firstResult(response, label) {
  await expectOk(response, label);
  const payload = await response.json();
  return Array.isArray(payload.results) ? payload.results[0] : null;
}

function instanceShort(name) {
  return String(name || "").split(".")[0];
}

function integrationInstanceName(name) {
  return `${name}.${integrationDomain}`;
}

function expectedContainerVersion(version) {
  return String(version || "").trim().replace(/^v/i, "");
}

function objectLabelValue(labels, wantedKey) {
  if (!labels) return "";
  if (Array.isArray(labels)) {
    const match = labels.find((item) => String(item?.key || "").trim().toLowerCase() === wantedKey);
    return String(match?.value || "").trim();
  }
  return String(labels[wantedKey] || "").trim();
}

function normalizedContainerInstance(item) {
  return String(item?.dns_name || item?.display || item?.name || "").trim();
}

function splitImageRef(value) {
  const raw = String(value || "").trim();
  if (!raw) return ["", ""];
  const withoutDigest = raw.split("@")[0];
  const slashIndex = withoutDigest.lastIndexOf("/");
  const colonIndex = withoutDigest.lastIndexOf(":");
  if (colonIndex > slashIndex) return [withoutDigest.slice(0, colonIndex).toLowerCase(), withoutDigest.slice(colonIndex + 1).toLowerCase()];
  return [withoutDigest.toLowerCase(), ""];
}

function containerImageMatch(item, expectedImage, expectedVersion) {
  const expectedName = String(expectedImage || "").trim().toLowerCase();
  const expectedTag = String(expectedVersion || "").trim().toLowerCase();
  const candidates = new Set([
    item?.image,
    item?.image_name,
    item?.image_display,
    item?.image?.name,
    `${item?.image?.name || ""}:${item?.image?.tag || ""}`,
  ].filter(Boolean).map((value) => String(value).trim()));
  for (const candidate of candidates) {
    const [name, tag] = splitImageRef(candidate);
    if (!name || name !== expectedName) continue;
    if (!expectedTag) return true;
    if (tag && tag === expectedTag) return true;
  }
  return false;
}

function templateCatalogContextName() {
  const normalizedPaaShupUrl = String(appPaashupUrl || "").trim().replace(/\/+$/, "").toLowerCase();
  const tag = "integration";
  const scopeKey = crypto.createHash("sha1").update(`${profile}\n${normalizedPaaShupUrl}\n${tag}`).digest("hex").slice(0, 12);
  const profilePart = String(profile || "default").trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "default";
  return `saashup-template-catalog-${profilePart}-${scopeKey}`;
}

test("authenticates API and browser users with Keycloak", async ({ request, page }) => {
  const user = await requestSessionUser(request);
  expect(user.email).toBe(defaultUserEmail);
  expect(user.admin).toBe(true);
  await expect(page).toHaveURL(`${integrationAppUrl}/`);
  const cookies = await page.context().cookies();
  expect(cookies.some((cookie) => cookie.name === "saashup_session" && cookie.value)).toBe(true);
});

test("signs in when SaaShup is opened using localhost", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const app = new URL(integrationAppUrl);
    app.hostname = "localhost";
    await page.goto(app.origin + "/login");
    await page.locator("#username").fill("admin");
    await page.locator("#password").fill("saashup");
    await page.locator("#kc-login").click();
    await page.waitForURL(`${integrationAppUrl}/`);
    expect((await context.cookies()).some((cookie) => cookie.name === "saashup_session" && cookie.value)).toBe(true);
  } finally {
    await context.close();
  }
});

test('create docker host', async ({ request }) => {
  test.setTimeout(60000);
  let tag = await firstResult(
    await request.get(`${paashupUrl}/api/extras/tags/`, { params: { slug: "integration" } }),
    "lookup integration tag",
  );
  if (!tag) {
    const tagResponse = await request.post(
      `${paashupUrl}/api/extras/tags/`,
      {
        data: {
          name: "integration",
          slug: "integration",
        }
      }
    );
    await expectOk(tagResponse, "create integration tag");
    tag = await tagResponse.json();
  }

  let host = await firstResult(
    await request.get(`${paashupUrl}/api/plugins/docker/hosts/`, { params: { name: "integration-agent" } }),
    "lookup integration host",
  );
  if (!host) {
    const hostResponse = await request.post(
      `${paashupUrl}/api/plugins/docker/hosts/`,
      {
        data: {
          endpoint: "http://admin:saashup@integration-agent:1880",
          name: "integration-agent",
          tags: [tag.id],
          netbox_base_url: 'http://integration-paashup:8000'
        }
      }
    );

    await expectOk(hostResponse, "create integration host");
    host = await hostResponse.json();
  }

  await expect.poll(async () => {
    const containersResponse = await request.get(`${paashupUrl}/api/plugins/docker/containers/`, {
      params: { limit: 1000 },
    });
    await expectOk(containersResponse, "lookup integration containers");
    const containersPayload = await containersResponse.json();
    const containerNames = (Array.isArray(containersPayload.results) ? containersPayload.results : [])
      .map((item) => item.name || item.display || "");
    return containerNames
      .filter((name) => [
        "integration-agent",
        "integration-paashup",
        "integration-saashup",
      ].includes(name))
      .sort();
  }, {
    timeout: 45000,
    intervals: [3000],
    message: "integration agent should report the three stack containers",
  }).toEqual([
    "integration-agent",
    "integration-paashup",
    "integration-saashup",
  ]);

  await expect.poll(async () => {
    const response = await request.get(`${paashupUrl}/api/plugins/docker/containers/`, { params: { limit: 1000 } });
    await expectOk(response, 'lookup infrastructure images');
    const payload = await response.json();
    const containers = Array.isArray(payload) ? payload : payload.results || [];
    const services = ['integration-agent', 'integration-paashup', 'integration-saashup', 'integration-keycloak', 'integration-traefik', 'integration-smtp'];
    return services.filter(name => {
      const container = containers.find(item => item.name === name);
      const image = typeof container?.image === 'string' ? container.image : container?.image?.name || container?.image?.display || '';
      return !/(?:^|\/)saashup\//i.test(image);
    });
  }, { timeout: 45_000, intervals: [3000], message: 'all integration infrastructure images should use the saashup namespace' }).toEqual([]);
});

test("create cloudflare in paashup", async ({ request }) => {
  if (!integrationCloudflareZone || !integrationCloudflareZoneId || !integrationCloudflareApiSecret) {
    throw new Error("Set INTEGRATION_CLOUDFLARE_ZONE, INTEGRATION_CLOUDFLARE_ZONE_ID and INTEGRATION_CLOUDFLARE_API_TOKEN (or INTEGRATION_CLOUDFLARE_SECRET_KEY) before running the cloudflare provisioning test.");
  }
  const account = await ensureCloudflareAccountInPaashup(request);
  expect(account).not.toBeNull();
  expect(account).toMatchObject({
    zone_name: integrationCloudflareZone,
    zone_id: integrationCloudflareZoneId,
  });
});

test("create keycloak server in paashup", async ({ request }) => {
  const listResponse = await request.get(`${paashupUrl}/api/plugins/keycloak/servers/`);
  test.skip(listResponse.status() === 404, "This Paashup build does not serve the keycloak plugin.");
  await expectOk(listResponse, "list keycloak servers");

  let server = null;
  await expect.poll(async () => {
    const existing = await findKeycloakServer(request);
    if (existing) {
      server = existing;
      return "ready";
    }

    const createResponse = await request.post(`${paashupUrl}/api/plugins/keycloak/servers/`, {
      data: {
        name: integrationKeycloakServerName,
        server_url: integrationKeycloakUrl,
        admin_username: integrationKeycloakAdmin,
        admin_password: integrationKeycloakPassword,
      },
    });
    if (createResponse.ok()) {
      server = await createResponse.json();
      return "ready";
    }
    return `HTTP ${createResponse.status()} ${(await responseText(createResponse)).slice(0, 160)}`;
  }, {
    timeout: 90_000,
    intervals: [3000],
    message: `paashup should reach keycloak at ${integrationKeycloakUrl}`,
  }).toBe("ready");

  expect(server?.id).toBeTruthy();

  await expect.poll(async () => {
    const realmsResponse = await request.get(`${paashupUrl}/api/plugins/keycloak/realms/`, {
      params: { server: server.id },
    });
    if (!realmsResponse.ok()) return [];
    const realms = (await realmsResponse.json()).results || [];
    const match = realms.find((item) => String(item?.name || item?.realm || "") === integrationKeycloakRealm);
    keycloakRealmId = match?.id ? String(match.id) : "";
    return realms.map((item) => String(item?.name || item?.realm || ""));
  }, {
    timeout: 60_000,
    intervals: [3000],
    message: `keycloak realm ${integrationKeycloakRealm} should be synced from ${integrationKeycloakUrl}`,
  }).toContain(integrationKeycloakRealm);

  expect(keycloakRealmId).toBeTruthy();

  await expect.poll(async () => {
    const clientsResponse = await request.get(`${paashupUrl}/api/plugins/keycloak/clients/`, {
      params: { realm: keycloakRealmId },
    });
    if (!clientsResponse.ok()) return [];
    const clients = (await clientsResponse.json()).results || [];
    const match = clients.find((item) => String(item?.name || item?.display || "") === integrationKeycloakClient);
    keycloakClientId = match?.id ? String(match.id) : "";
    return clients.map((item) => String(item?.name || item?.display || ""));
  }, {
    timeout: 60_000,
    intervals: [3000],
    message: `keycloak client ${integrationKeycloakClient} should be synced from realm ${integrationKeycloakRealm}`,
  }).toContain(integrationKeycloakClient);

  expect(keycloakClientId).toBeTruthy();
});

async function saveIntegrationConfig(request, extraProfileFields = {}, options = {}) {
  const profileConfig = {
    netbox: appPaashupUrl,
    token: paashupToken,
    tag: "integration",
    domain: integrationDomain,
    max_instances: 5,
    enrollment_limit: 5,
    owner_env_var: "SAASHUP_OWNER",
    cloudflare_filter: false,
    saashup_visible: true,
    smtp_config: "integration-smtp:587",
    ...extraProfileFields,
  };
  const response = await request.get("/webhook", {
    ...options,
    params: {
      profile,
      config_profile: profile,
      customer_name: "Integration",
      netbox: appPaashupUrl,
      token: paashupToken,
      tag: "integration",
      domain: integrationDomain,
      max_instances: "5",
      enrollment_limit: "5",
      owner_env_var: "SAASHUP_OWNER",
      cloudflare_filter: "false",
      smtp_config: "integration-smtp:587",
      profiles: JSON.stringify({ [profile]: profileConfig }),
    },
  });
  await expectOk(response, "save integration config");
}

async function expectAppAndPaaShupReady(request) {
  await expect.poll(async () => (await request.get("/version")).status(), {
    timeout: 60_000,
    message: "app should answer /version",
  }).toBe(200);

  await saveIntegrationConfig(request);

  await expect.poll(async () => {
    const response = await request.get("/test", { params: { profile } });
    return response.status();
  }, {
    timeout: 10_000,
    intervals: [2_000],
    message: "configured Paashup/PaaShup profile should be reachable",
  }).toBe(200);
}

function createFields(name, extra = {}) {
  return {
    wait: "true",
    profile,
    config_profile: profile,
    instance: integrationInstanceName(name),
    image: imageName,
    network: "integration_default",
    version: imageVersion,
    port_value: imagePort,
    log_driver: integrationLogDriver,
    log_driver_options: JSON.stringify(integrationLogDriverOptions),
    max_instances: "1",
    traefik: "true",
    cloudflare_filter: "false",
    saashup_enabled: "true",
    ...(extra.enroll_request === "true" ? { volume_source: "/integration-data", volume_name: `${instanceShort(name)}-data` } : {}),
    ...extra,
  };
}

function firstMatchField(schema = {}, candidates = []) {
  for (const candidate of candidates) {
    if (Object.prototype.hasOwnProperty.call(schema, candidate)) return candidate;
  }
  return "";
}

function pickCloudflareField(schema, candidates) {
  return firstMatchField(schema || {}, candidates);
}

function buildCloudflareAccountPayload(zoneName, zoneId, secret) {
  const payload = {
    zone_name: zoneName,
    zone_id: zoneId,
  };
  if (secret) payload.token = secret;
  return payload;
}

function normalizeCloudflareAccount(payload) {
  if (!payload || typeof payload !== "object") return null;
  const normalizedZoneName = String(payload.zone_name || payload.name || "").trim();
  return {
    id: String(payload.id || "").trim(),
    zone_name: normalizedZoneName,
    name: String(payload.name || "").trim(),
    zone_id: String(payload.zone_id || "").trim().toLowerCase(),
    zone: String(payload.zone || "").trim().toLowerCase(),
  };
}

function cloudflareAccountMatch(item, zoneName, zoneId) {
  if (!item) return false;
  const normalizedZoneName = String(zoneName || "").trim().toLowerCase();
  const normalizedZoneId = String(zoneId || "").trim().toLowerCase();
  const name = String(item.zone_name || "").trim().toLowerCase();
  const itemZone = String(item.zone_id || item.zone || "").trim().toLowerCase();
  if (normalizedZoneId && itemZone === normalizedZoneId) return true;
  if (normalizedZoneName && name === normalizedZoneName) return true;
  return false;
}

async function listCloudflareAccounts(request, nameLike = "") {
  const endpoint = `${paashupUrl}/api/plugins/cloudflare/dns/accounts/`;
  const response = await request.get(endpoint, {
    params: { zone_name: nameLike || integrationCloudflareZone, limit: 1000 },
  });
  await expectOk(response, "cloudflare account list");
  const payload = await response.json();
  return Array.isArray(payload?.results) ? payload.results : [];
}

async function tryCreateCloudflareAccount(request, postBody) {
  const endpoint = `${paashupUrl}/api/plugins/cloudflare/dns/accounts/`;
  const createResponse = await request.post(endpoint, { data: postBody });
  if (createResponse.ok()) {
    return {
      ok: true,
      status: createResponse.status(),
      payload: await createResponse.json(),
    };
  }

  const createStatus = createResponse.status();
  const bodyText = await createResponse.text();
  if (createStatus === 400 || createStatus === 409) {
    return {
      ok: false,
      status: createStatus,
      bodyText,
    };
  }

  throw new Error(`cloudflare account create failed with HTTP ${createStatus}: ${bodyText}`);
}

function cloudflareCreatePayloadFromSchema(schema, fallbackZoneName, fallbackZoneId, fallbackSecret) {
  const zoneField = pickCloudflareField(schema || {}, ["zone_name", "name", "zone", "zone_name"]);
  const zoneIdField = pickCloudflareField(schema || {}, ["zone_id", "zone", "cloudflare_zone_id"]);
  const secretField = pickCloudflareField(schema || {}, ["token", "api_token", "access_token"]);

  const postBody = {};
  const resolvedZoneField = zoneField || "zone_name";
  const resolvedZoneIdField = zoneIdField || "zone_id";
  const resolvedSecretField = secretField || "token";

  postBody[resolvedZoneField] = fallbackZoneName;
  postBody[resolvedZoneIdField] = fallbackZoneId;
  postBody[resolvedSecretField] = fallbackSecret;
  return postBody;
}

async function ensureCloudflareAccountInPaashup(request) {
  if (!integrationCloudflareZone || !integrationCloudflareZoneId || !integrationCloudflareApiSecret) return null;
  const endpoint = `${paashupUrl}/api/plugins/cloudflare/dns/accounts/`;

  const existing = (await listCloudflareAccounts(request, integrationCloudflareZone))
    .find((item) => cloudflareAccountMatch(item, integrationCloudflareZone, integrationCloudflareZoneId));

  if (existing) {
    return normalizeCloudflareAccount(existing);
  }

  let postBody = buildCloudflareAccountPayload(
    integrationCloudflareZone,
    integrationCloudflareZoneId,
    integrationCloudflareApiSecret,
  );

  const optionsResponse = await request.fetch(endpoint, { method: "OPTIONS" });
  if (optionsResponse.ok()) {
    const optionsPayload = await optionsResponse.json();
    const postSchema = optionsPayload?.actions?.POST || {};
    postBody = cloudflareCreatePayloadFromSchema(
      postSchema,
      integrationCloudflareZone,
      integrationCloudflareZoneId,
      integrationCloudflareApiSecret,
    );
  }

  const createResult = await tryCreateCloudflareAccount(request, postBody);
  if (createResult.ok) {
    const created = normalizeCloudflareAccount(createResult.payload);
    expect([200, 201]).toContain(createResult.status);
    expect(created).toMatchObject({
      zone_name: integrationCloudflareZone,
    });
    return created;
  }

  // Keep idempotent behaviour when create is denied because account already exists.
  const reread = (await listCloudflareAccounts(request, integrationCloudflareZone))
    .find((item) => cloudflareAccountMatch(item, integrationCloudflareZone, integrationCloudflareZoneId));
  if (reread) {
    return normalizeCloudflareAccount(reread);
  }

  if (createResult.status === 400 || createResult.status === 409) {
    await expect.poll(async () => {
      const pollAccounts = await listCloudflareAccounts(request, integrationCloudflareZone);
      return pollAccounts.some((item) => cloudflareAccountMatch(item, integrationCloudflareZone, integrationCloudflareZoneId));
    }, {
      timeout: 10_000,
      intervals: [2_000],
      message: `cloudflare account ${integrationCloudflareZone} should be created in Paashup`,
    }).toBe(true);
    const account = (await listCloudflareAccounts(request, integrationCloudflareZone))
      .find((item) => cloudflareAccountMatch(item, integrationCloudflareZone, integrationCloudflareZoneId));
    if (account) return normalizeCloudflareAccount(account);
  }

  throw new Error(`Failed to ensure Cloudflare account for zone ${integrationCloudflareZone}`);
}

async function deleteTemplate(request, name) {
  if (!name) return;
  const response = await request.delete(`/enroll/template/${encodeURIComponent(name)}`, {
    params: { profile },
  });
  await expectOk(response, `delete template ${name}`);
  return response.json();
}

async function deleteInstance(request, name, options = {}) {
  if (!name) return;
  const headers = options.headers || defaultUserHeaders;
  const response = await postForm(request, "/delete", {
    wait: "true",
    profile,
    config_profile: profile,
    instance: name,
  }, headers);
  await expectOk(response, `delete instance ${name}`);
  await expect(await response.json()).toMatchObject({ status: "finished" });
}

async function expectOrderInstanceListed(request, instance, listed, expected = {}, options = {}) {
  const headers = options.headers || defaultUserHeaders;
  const payload = await orderLimitPayload(request, undefined, headers);
  const matcher = expect.objectContaining({ instance, ...expected });
  if (listed) {
    expect(payload.instances).toEqual(expect.arrayContaining([matcher]));
  } else {
    expect(payload.instances || []).not.toEqual(expect.arrayContaining([matcher]));
  }
}

function containerImageVersion(item) {
  return String(item?.image?.version || item?.image?.tag || item?.image_version || "").trim();
}

function logDriverOptionsMap(value) {
  if (!value) return {};
  if (typeof value === "string") {
    try {
      return logDriverOptionsMap(JSON.parse(value));
    } catch {
      const [key, ...rest] = value.split("=");
      return key ? { [key]: rest.join("=") } : {};
    }
  }
  if (Array.isArray(value)) {
    return value.reduce((options, item) => ({ ...options, ...logDriverOptionsMap(item) }), {});
  }
  if (typeof value === "object") {
    if (value.option_name || value.name || value.key) {
      const key = value.option_name || value.name || value.key;
      const optionValue = value.value ?? value.option_value ?? "";
      return { [key]: String(optionValue) };
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, String(item)]));
  }
  return {};
}

function containerLogDriverOptions(item) {
  return logDriverOptionsMap(item?.log_driver_options || item?.log_options || item?.logging_options);
}

async function expectPaaShupContainerLogging(request, instance) {
  await expect.poll(async () => {
    const containers = await netBoxContainersByInstance(request, instance);
    return containers.map((item) => ({
      log_driver: String(item?.log_driver || "").trim(),
      log_driver_options: containerLogDriverOptions(item),
    }));
  }, {
    timeout: 45_000,
    intervals: [3_000],
    message: `Paashup container ${instance} should have ${integrationLogDriver} logging configured`,
  }).toContainEqual(expect.objectContaining({
    log_driver: integrationLogDriver,
    log_driver_options: expect.objectContaining(integrationLogDriverOptions),
  }));
}

async function expectOrderedContainersLogging(request) {
  await expectPaaShupContainerLogging(request, flow.orderInstanceName);
  await expectPaaShupContainerLogging(request, flow.orderInstanceOtherUserName);
}

async function expectPaaShupContainerImageVersion(request, instance, version) {
  await expect.poll(async () => {
    const containers = await netBoxContainersByInstance(request, instance);
    return containers.map(containerImageVersion).filter(Boolean);
  }, {
    timeout: 60_000,
    intervals: [3_000],
    message: `Paashup container ${instance} should use image version ${version}`,
  }).toContain(version);
}

async function expectOrderedContainersImageVersion(request, version) {
  await expectPaaShupContainerImageVersion(request, flow.orderInstanceName, version);
  await expectPaaShupContainerImageVersion(request, flow.orderInstanceOtherUserName, version);
}

async function dnsCnameRecords(instance) {
  try {
    return (await dns.resolveCname(instance)).map(normalizeDnsName);
  } catch (error) {
    return [];
  }
}

async function dnsAddressRecords(instance) {
  try {
    const [ipv4, ipv6] = await Promise.all([
      dns.resolve4(instance).catch(() => []),
      dns.resolve6(instance).catch(() => []),
    ]);
    return [...ipv4, ...ipv6].map((item) => String(item || "").trim()).filter(Boolean);
  } catch (error) {
    return [];
  }
}

async function dnsRecords(instance) {
  const [cnames, addresses] = await Promise.all([
    dnsCnameRecords(instance),
    dnsAddressRecords(instance),
  ]);
  return { cnames, addresses };
}

function normalizeDnsName(name) {
  return String(name || "").trim().toLowerCase().replace(/\.+$/, "");
}

async function expectDnsRecordPresent(instance) {
  const expectedTarget = normalizeDnsName(`integration-agent.${integrationDomain}`);
  await expect.poll(async () => {
    const records = await dnsRecords(instance);
    return records.cnames.includes(expectedTarget) || records.addresses.length > 0;
  }, {
    timeout: 60_000,
    intervals: [3_000],
    message: `${instance} should resolve through Cloudflare DNS`,
  }).toBe(true);
}

async function cloudflareDnsRecordsByName(request, instance) {
  const response = await request.get(`${paashupUrl}/api/plugins/cloudflare/dns/records/`, {
    params: { name: instance, limit: 1000 },
  });
  await expectOk(response, `lookup Cloudflare DNS record ${instance}`);
  const payload = await response.json();
  const records = Array.isArray(payload?.results) ? payload.results : [];
  const expectedName = normalizeDnsName(instance);
  return records.filter((item) => {
    const names = [item?.name, item?.display, item?.dns_name]
      .filter(Boolean)
      .map(normalizeDnsName);
    return names.includes(expectedName);
  });
}

async function expectCloudflareDnsRecordRemoved(request, instance) {
  await expect.poll(async () => (await cloudflareDnsRecordsByName(request, instance)).length, {
    timeout: 60_000,
    intervals: [3_000],
    message: `${instance} Cloudflare DNS record should be removed from Paashup`,
  }).toBe(0);
}

async function expectOrderedDnsRecordsPresent() {
  await expectDnsRecordPresent(flow.orderInstanceName);
  await expectDnsRecordPresent(flow.orderInstanceOtherUserName);
}

async function expectOrderedDnsRecordsRemoved(request) {
  await expectCloudflareDnsRecordRemoved(request, flow.orderInstanceName);
  await expectCloudflareDnsRecordRemoved(request, flow.orderInstanceOtherUserName);
}

async function expectEnrollmentListed(request, templateName, listed) {
  const headers = defaultUserHeaders;
  const response = await request.get("/enroll/limit", {
    params: { profile, owner_only: "false" },
    headers,
  });
  await expectOk(response, "enroll limit");
  const payload = await response.json();
  const matcher = expect.objectContaining({ instance: templateName });
  if (listed) {
    expect(payload.instances).toEqual(expect.arrayContaining([matcher]));
  } else {
    expect(payload.instances || []).not.toEqual(expect.arrayContaining([matcher]));
  }
}

async function netBoxContainersByInstance(request, instance) {
  const shortName = instanceShort(instance);
  const response = await request.get(`${paashupUrl}/api/plugins/docker/containers/`, {
    params: { name: shortName, limit: 1000 },
  });
  await expectOk(response, `lookup Paashup container ${instance}`);
  const payload = await response.json();
  const containers = Array.isArray(payload.results) ? payload.results : [];
  return containers.filter((item) => {
    const names = [item.name, item.display, item.dns_name, item.instance]
      .filter(Boolean)
      .map((value) => String(value).trim().toLowerCase());
    return names.includes(shortName.toLowerCase()) || names.includes(String(instance).trim().toLowerCase());
  });
}

async function expectDockerResourceLimits(request, instance) {
  await expect.poll(async () => {
    const response = await request.get(`${agentInspectUrl}/api/containers`, {
      headers: { Authorization: `Basic ${Buffer.from('admin:saashup').toString('base64')}` },
    });
    await expectOk(response, 'inspect agent containers');
    const containers = await response.json();
    const container = containers.find((item) => String(item.Name || '').replace(/^\//, '') === instanceShort(instance));
    return container ? { cpu: container.HostConfig?.NanoCpus, memory: container.HostConfig?.Memory } : null;
  }, { timeout: 45_000, intervals: [2_000], message: `Docker limits for ${instance}` }).toEqual({ cpu: 250000000, memory: 268435456 });
}

async function netBoxContainersForTemplate(request, templateName, ownerEmail = "") {
  const response = await request.get(`${paashupUrl}/api/plugins/docker/containers/`, {
    params: { limit: 1000 },
  });
  await expectOk(response, "lookup Paashup containers");
  const payload = await response.json();
  const containers = Array.isArray(payload.results) ? payload.results : [];
  const normalizedTemplate = String(templateName || "").trim().toLowerCase();
  const normalizedOwner = String(ownerEmail || "").trim().toLowerCase();
  const byTemplate = containers.filter((item) => {
    const templateLabel = objectLabelValue(item?.labels, "saashup.template.name").toLowerCase();
    if (normalizedTemplate && templateLabel !== normalizedTemplate) return false;
    return true;
  });
  if (!normalizedOwner) return byTemplate;

  const byOwner = byTemplate.filter((item) => {
    const ownerLabel = objectLabelValue(item?.labels, "saashup.template.owner").toLowerCase();
    if (!ownerLabel) return true;
    return ownerLabel === normalizedOwner;
  });
  return byOwner.length ? byOwner : byTemplate;
}

async function resolveTemplateInstanceContainer(request, templateName, ownerEmail = "") {
  const labeledContainers = await netBoxContainersForTemplate(request, templateName, ownerEmail);
  if (labeledContainers.length) {
    const enrollMatch = labeledContainers.find((item) => normalizedContainerInstance(item).toLowerCase().startsWith("it-enroll-"));
    return normalizedContainerInstance(enrollMatch || labeledContainers[0]);
  }

  const response = await request.get(`${paashupUrl}/api/plugins/docker/containers/`, {
    params: { limit: 1000 },
  });
  await expectOk(response, "lookup Paashup containers");
  const payload = await response.json();
  const containers = Array.isArray(payload.results) ? payload.results : [];
  const normalizedTemplate = String(templateName || "").trim().toLowerCase();
  const normalizedOwner = String(ownerEmail || "").trim().toLowerCase();
  const byTemplate = containers.filter((item) => {
    const templateLabel = objectLabelValue(item?.labels, "saashup.template.name").toLowerCase();
    return !templateLabel || templateLabel === normalizedTemplate;
  });
  const imageMatched = byTemplate.filter((item) => containerImageMatch(item, imageName, imageVersion));
  const ownerMatched = normalizedOwner ? imageMatched.filter((item) => {
    const ownerLabel = objectLabelValue(item?.labels, "saashup.template.owner").toLowerCase();
    return !ownerLabel || ownerLabel === normalizedOwner;
  }) : imageMatched;
  const templateMatched = ownerMatched.filter((item) => {
    const templateLabel = objectLabelValue(item?.labels, "saashup.template.name").toLowerCase();
    return !templateLabel || templateLabel === normalizedTemplate;
  });
  const itEnrollMatch = templateMatched.find((item) => normalizedContainerInstance(item).toLowerCase().startsWith("it-enroll-"));
  const fallbackContainer = itEnrollMatch || templateMatched[0] || ownerMatched[0] || imageMatched[0];

  const fallbackShort = normalizedContainerInstance(fallbackContainer || {});
  if (!fallbackShort) return "";
  if (fallbackShort.includes(".")) return fallbackShort;
  if (normalizedTemplate.includes(".")) return integrationInstanceName(normalizedTemplate);
  return fallbackShort;
}

async function expectPaaShupContainerListed(request, instance, listed) {
  const containerCount = expect.poll(async () => (await netBoxContainersByInstance(request, instance)).length, {
    timeout: 45_000,
    intervals: [2_000],
    message: `Paashup container ${instance} should ${listed ? "exist" : "be deleted"}`,
  });
  if (listed) {
    await containerCount.toBeGreaterThan(0);
  } else {
    await containerCount.toBe(0);
  }
}

async function netBoxTemplateNames(request) {
  const contextName = templateCatalogContextName();
  const response = await request.get(`${paashupUrl}/api/extras/config-contexts/`, {
    params: { q: contextName, limit: 20 },
  });
  await expectOk(response, "lookup Paashup template catalog config context");
  const payload = await response.json();
  const contexts = Array.isArray(payload.results) ? payload.results : [];
  const context = contexts.find((item) => String(item?.name || "") === contextName);
  const templates = context?.data?.saashup_templates || {};
  return Object.keys(templates);
}

async function expectPaaShupTemplateListed(request, templateName, listed) {
  await expect.poll(async () => {
    const names = await netBoxTemplateNames(request);
    return names.some((name) => name.toLowerCase() === templateName.toLowerCase());
  }, {
    timeout: 45_000,
    intervals: [2_000],
    message: `Paashup template ${templateName} should ${listed ? "exist" : "be deleted"}`,
  }).toBe(listed);
}

async function expectContainerVersion(instance, version) {
  const context = await apiRequest.newContext({
    baseURL: integrationTraefikUrl,
    extraHTTPHeaders: { Host: instance },
  });
  const expectedVersion = expectedContainerVersion(version);
  try {
    await expect.poll(async () => {
      const response = await context.get(containerVersionPath);
      const body = await responseText(response);
      if (!response.ok()) {
        return { ok: false, status: response.status(), version: "", body };
      }
      if (imageName === 'nginx') {
        const server = response.headers().server || '';
        return { ok: true, status: response.status(), version: server.match(/^nginx\/([^\s]+)/i)?.[1] || '', body };
      }
      try {
        const payload = JSON.parse(body);
        return {
          ok: true,
          status: response.status(),
          version: String(payload?.version || ""),
          body,
        };
      } catch {
        return { ok: false, status: response.status(), version: "", body };
      }
    }, {
      timeout: 30_000,
      intervals: [5_000],
      message: `${instance}${containerVersionPath} through ${integrationTraefikUrl} should report ${expectedVersion}`,
    }).toMatchObject({
      ok: true,
      version: expectedVersion,
    });
  } finally {
    await context.dispose();
  }
}

async function expectOrderedContainersVersion(version) {
  await expectContainerVersion(flow.orderInstanceName, version);
  await expectContainerVersion(flow.orderInstanceOtherUserName, version);
}

function clearSmtpMessages() {
  fs.rmSync(smtpMessagesFile, { force: true });
  fs.rmSync(smtpLatestFile, { force: true });
}

function smtpMessages() {
  if (!fs.existsSync(smtpMessagesFile)) return [];
  return fs.readFileSync(smtpMessagesFile, "utf8")
    .split(/\n+/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function smtpMessageMatches(message, recipient, instance = "") {
  const recipients = Array.isArray(message.recipients) ? message.recipients.join(" ").toLowerCase() : "";
  const data = String(message.data || "").toLowerCase();
  return fs.existsSync(smtpLatestFile)
    && recipients.includes(String(recipient || "").toLowerCase())
    && (!instance || data.includes(String(instance).toLowerCase()))
    && data.includes("is ready")
    && data.includes(imageName.toLowerCase());
}

function smtpUpgradeMessageMatches(message, recipient) {
  const recipients = Array.isArray(message.recipients) ? message.recipients.join(" ").toLowerCase() : "";
  const data = String(message.data || "").toLowerCase();
  return fs.existsSync(smtpLatestFile)
    && recipients.includes(String(recipient || "").toLowerCase())
    && data.includes("your image has now been upgraded")
    && data.includes(`from image: ${imageName.toLowerCase()}:${imageVersion.toLowerCase()}`)
    && data.includes(`to image: ${imageName.toLowerCase()}:${webhookImageVersion.toLowerCase()}`);
}

test("enrolls an image, creates an instance from it", async ({ request }) => {
  test.slow();
  clearSmtpMessages();
  await expectAppAndPaaShupReady(request);
  await saveIntegrationConfig(request, { cpu_limit: 0.25, memory_limit: 268435456, enrollment_instance_limit: 2 });

  const defaultUserRequest = await createUserRequestContext(defaultUserHeaders);
  const otherUserRequest = await createUserRequestContext(otherUserHeaders);

  try {
    const sessionDefault = await requestSessionUser(defaultUserRequest);
    const sessionOther = await requestSessionUser(otherUserRequest);
    const defaultIdentity = String(sessionDefault.email || sessionDefault.user || "").trim().toLowerCase();
    const otherIdentity = String(sessionOther.email || sessionOther.user || "").trim().toLowerCase();
    expect(otherIdentity).toBeTruthy();
    expect(otherIdentity).not.toBe(defaultIdentity);

    const enrollResponse = await postPairedForm(defaultUserRequest, "/create", withAuthLabels(createFields(flow.templateInstance, {
      enroll_request: "true",
      template_name: resolvedTemplateName,
      order_template: resolvedTemplateName,
    })));
    if (enrollResponse.status() === 409) {
      const enrollError = await enrollResponse.json();
      const existingTemplate = String(enrollError.existing_template || "").trim();
      if (!existingTemplate) {
        throw new Error(`enroll image create returned ${enrollResponse.status()} without existing_template: ${await enrollResponse.text()}`);
      }
      resolvedTemplateName = existingTemplate;
      resolvedTemplateInstanceName = await resolveTemplateInstanceContainer(defaultUserRequest, resolvedTemplateName);
    } else {
      await expectOk(enrollResponse, "enroll image create");
      await expect(await enrollResponse.json()).toMatchObject({ status: "finished" });
      resolvedTemplateInstanceName = flow.templateInstanceName;
      await expectDockerResourceLimits(request, flow.templateInstanceName);

      if (keycloakRealmId) {
        expect(await appLogText(defaultUserRequest)).toContain(`redirect urls registered for https://${flow.templateInstanceName}`);
        await expectKeycloakKnowsInstance(request, flow.templateInstanceName, true);
      }
    }

    const duplicateEnrollResponse = await postForm(defaultUserRequest, "/create", createFields(flow.duplicateTemplateInstance, {
      enroll_request: "true",
      template_name: resolvedTemplateName,
      order_template: resolvedTemplateName,
    }));
    expect(duplicateEnrollResponse.status()).toBe(409);
    expect(await duplicateEnrollResponse.json()).toMatchObject({
      code: "template_already_enrolled",
      existing_template: resolvedTemplateName,
    });

    const enrollLimit = await request.get("/enroll/limit", {
      params: { profile, owner_only: "false" },
      headers: defaultUserHeaders,
    });
    await expectOk(enrollLimit, "enroll limit");
    const enrollPayload = await enrollLimit.json();
    expect(enrollPayload.instances).toEqual(expect.arrayContaining([
      expect.objectContaining({
        instance: resolvedTemplateName,
        image: imageName,
        version: imageVersion,
        config_profile: profile,
        status: "ready",
      }),
    ]));

    const preOrderPayloadDefaultUser = await orderLimitPayload(defaultUserRequest, undefined, defaultUserHeaders);
    let enrolledInstanceRemoved = false;
    if (preOrderPayloadDefaultUser.instances?.length) {
      for (const item of preOrderPayloadDefaultUser.instances) {
        await deleteInstance(defaultUserRequest, item.instance, { headers: defaultUserHeaders });
        await expectPaaShupContainerListed(request, item.instance, false);
        if (item.instance === flow.templateInstanceName) enrolledInstanceRemoved = true;
      }
    }

    if (keycloakRealmId && enrolledInstanceRemoved) {
      expect(await appLogText(defaultUserRequest)).toContain(`redirect urls removed for https://${flow.templateInstanceName}`);
      await expectKeycloakKnowsInstance(request, flow.templateInstanceName, false);
    }

    const preOrderPayloadOtherUser = await orderLimitPayload(otherUserRequest, undefined, otherUserHeaders);
    if (preOrderPayloadOtherUser.instances?.length) {
      for (const item of preOrderPayloadOtherUser.instances) {
        await deleteInstance(otherUserRequest, item.instance, { headers: otherUserHeaders });
        await expectPaaShupContainerListed(request, item.instance, false);
      }
    }

    clearSmtpMessages();

    const orderResponse = await postForm(defaultUserRequest, "/create", createFields(flow.orderInstance, {
      order_request: "true",
      order_template: resolvedTemplateName,
      template_name: resolvedTemplateName,
    }));
    await expectOk(orderResponse, "order instance create");
    await expect(await orderResponse.json()).toMatchObject({ status: "finished" });
    await expectDockerResourceLimits(request, flow.orderInstanceName);
    await expect.poll(async () => {
      const containers = await netBoxContainersByInstance(request, flow.orderInstanceName);
      return containers.some((container) => (container.mounts || []).some((mount) =>
        mount.source === "/integration-data" && mount.volume?.name === `${flow.orderInstance}-data`));
    }, { timeout: 45_000, intervals: [2_000], message: "ordered container should have the template volume" }).toBe(true);

    const orderResponseOtherUser = await postForm(otherUserRequest, "/create", createFields(flow.orderInstanceOtherUser, {
      order_request: "true",
      order_template: resolvedTemplateName,
      template_name: resolvedTemplateName,
    }));
    await expectOk(orderResponseOtherUser, "order instance create (other user)");
    await expect(await orderResponseOtherUser.json()).toMatchObject({ status: "finished" });

    const sharedLimit = await postForm(defaultUserRequest, '/create', createFields(`${flow.orderInstance}-overflow`, {
      order_request: 'true', order_template: resolvedTemplateName, template_name: resolvedTemplateName,
    }));
    expect(sharedLimit.status()).toBe(429);
    expect(await sharedLimit.json()).toMatchObject({ code: 'enrollment_instance_limit_reached', max_instances: 2, used_instances: 2 });
    await saveIntegrationConfig(request, { cpu_limit: 0.25, memory_limit: 268435456, enrollment_instance_limit: 5 });

    const orderResponseOtherUserSecond = await postForm(otherUserRequest, "/create", createFields(flow.orderInstanceOtherUser, {
      order_request: "true",
      order_template: resolvedTemplateName,
      template_name: resolvedTemplateName,
    }));
    expect(orderResponseOtherUserSecond.status()).toBe(429);
    await expect(await orderResponseOtherUserSecond.json()).toMatchObject({
      code: "max_instances_reached",
      max_instances: 1,
      used_instances: 1,
      requester_email: otherUserEmail,
    });

    await expectOrderInstanceListed(request, flow.orderInstanceName, true, {
      image: imageName,
      version: imageVersion,
    }, { headers: defaultUserHeaders });

    await expectOrderInstanceListed(request, flow.orderInstanceOtherUserName, true, {
      image: imageName,
      version: imageVersion,
    }, { headers: otherUserHeaders });

    await expectOrderInstanceListed(request, flow.orderInstanceOtherUserName, false);

    await expect.poll(() => {
      const messages = smtpMessages();
      return [
        messages.some((message) => smtpMessageMatches(message, defaultUserEmail, flow.orderInstanceName)),
        messages.some((message) => smtpMessageMatches(message, otherUserEmail, flow.orderInstanceOtherUserName)),
      ];
    }, {
      timeout: 45_000,
      intervals: [2_000],
      message: "SMTP sink should receive both order ready emails",
    }).toEqual([true, true]);

  } finally {
    await defaultUserRequest.dispose();
    await otherUserRequest.dispose();
  }
});


test("shows both in the app", async ({ page }) => {
  await page.goto("/catalog");
  await expect(page.locator("#catalogList")).toContainText(resolvedTemplateName);
  await expect(page.locator("#catalogList")).toContainText(profile);

  await page.goto("/enroll");
  await expect(page.locator("#enrollInstances")).toBeVisible();
  await expect(page.locator("#enrollInstances")).toContainText(resolvedTemplateName);

  await page.goto(`/order?template=${encodeURIComponent(resolvedTemplateName)}`);
  await expect(page.locator("#config_profile")).toHaveValue(profile);
  await expect(page.locator("#image")).toHaveValue(imageName);
  await expect(page.locator("#version")).toHaveValue(imageVersion);
});

test("ordered containers report the initial image version", async ({ request }) => {
  await delay(containerVersionCheckDelayMs);
  await expectOrderedDnsRecordsPresent();
  await expectOrderedContainersLogging(request);
  await expectOrderedContainersImageVersion(request, imageVersion);
  await expectOrderedContainersVersion(imageVersion);
});

test("registry webhook updates enrolled image and writes ready email to SMTP sink", async ({ request, page }) => {
  test.skip(!webhookImageVersion || webhookImageVersion === imageVersion, "Set INTEGRATION_WEBHOOK_IMAGE_VERSION to a different pullable tag for INTEGRATION_IMAGE.");
  const upgradeMessageCountBeforeWebhook = smtpMessages()
    .filter((message) => String(message.data || "").toLowerCase().includes("your image has now been upgraded"))
    .length;

  await delay(containerVersionCheckDelayMs);

  const secretResponse = await page.request.get('/enroll/limit', { params: { profile, owner_only: 'false' } });
  await expectOk(secretResponse, 'read template webhook password');
  const catalog = await secretResponse.json();
  const secret = catalog.instances.find(entry => entry.instance === resolvedTemplateName)?.registry_webhook_secret;
  expect(secret).toBeTruthy();
  const webhookPath = `/registry-webhook/${encodeURIComponent(profile)}/${encodeURIComponent(resolvedTemplateName)}/${encodeURIComponent(secret)}`;
  const response = await request.post(webhookPath, {
    params: { delay: '1s' },
    data: {
      push_data: { tag: webhookImageVersion },
      repository: { repo_name: imageName },
    },
  });
  await expectOk(response, "registry webhook");

  await expect.poll(() => smtpMessages()
    .filter((message) => smtpUpgradeMessageMatches(message, defaultUserEmail))
    .length, {
    timeout: 120_000,
    intervals: [3_000],
    message: "SMTP sink should receive the webhook image upgrade email",
  }).toBeGreaterThan(0);

  await expect.poll(() => smtpMessages()
    .filter((message) => String(message.data || "").toLowerCase().includes("your image has now been upgraded"))
    .length, {
    timeout: 120_000,
    intervals: [3_000],
    message: "SMTP sink should receive one additional image upgrade email from the webhook",
  }).toBeGreaterThan(upgradeMessageCountBeforeWebhook);
});

test("ordered containers report the upgraded image version", async ({ request }) => {
  test.skip(!webhookImageVersion || webhookImageVersion === imageVersion, "Set INTEGRATION_WEBHOOK_IMAGE_VERSION to a different pullable tag for INTEGRATION_IMAGE.");
  await delay(containerVersionCheckDelayMs);
  await expectOrderedContainersImageVersion(request, webhookImageVersion);
  await expectOrderedContainersVersion(webhookImageVersion);
});

test("deletes them", async ({ request }) => {
  test.slow();

  if (deleteDelayMs > 0) await delay(deleteDelayMs);

  await expectPaaShupContainerListed(request, flow.orderInstanceName, true);
  await deleteInstance(request, flow.orderInstanceName);
  await expectPaaShupContainerListed(request, flow.orderInstanceName, false);
  await expectOrderInstanceListed(request, flow.orderInstanceName, false);
  await expectPaaShupContainerListed(request, flow.orderInstanceOtherUserName, true);
  await deleteInstance(request, flow.orderInstanceOtherUserName, { headers: otherUserHeaders });
  await expectPaaShupContainerListed(request, flow.orderInstanceOtherUserName, false);
  await expectOrderInstanceListed(request, flow.orderInstanceOtherUserName, false, {}, { headers: otherUserHeaders });

  await delay(dnsDeleteCheckDelayMs);
  await expectOrderedDnsRecordsRemoved(request);

  await deleteTemplate(request, resolvedTemplateName);
  await expectPaaShupTemplateListed(request, resolvedTemplateName, false);
  await expectEnrollmentListed(request, resolvedTemplateName, false);
});


test.describe("branding", () => {
  const brandingName = `it-brand-${suffix}`;
  const brandPrimary = "#e11d48";
  const brandWelcome = "Bienvenue Integration";
  let savedBranding = null;

  test("creates a branding with an uploaded logo through the admin UI", async ({ page, request }) => {
    await page.goto("/admin");
    await page.waitForLoadState("networkidle");

    const pngBuffer = await page.screenshot();

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.click("#menu_branding");
    await page.fill("#branding_name", brandingName);
    await page.setInputFiles("#brandLogoFile", { name: "logo.png", mimeType: "image/png", buffer: pngBuffer });

    await expect(page.locator("#brandLogoPreviewImg")).toBeVisible();
    await page.click("#submitBtn");
    await expect(page.locator("#notif")).toContainText(`Branding "${brandingName}" saved`);

    const listed = await (await request.get("/admin/brandings", { headers: defaultUserHeaders })).json();
    savedBranding = listed.brandings[brandingName];
    expect(savedBranding).toBeTruthy();
    expect(savedBranding.id).toMatch(/^[a-f0-9]{12}$/);
    expect(savedBranding.brand_logo).toMatch(new RegExp(`^/branding-assets/${savedBranding.id}-logo\\.webp\\?v=\\d+$`));

    const asset = await request.get(savedBranding.brand_logo);
    await expectOk(asset, "fetch uploaded logo");
    expect(asset.headers()["content-type"]).toContain("image/webp");
    expect(asset.headers()["x-content-type-options"]).toBe("nosniff");
  });

  test("rejects unsafe branding asset paths", async ({ request }) => {
    for (const file of ["..%2F..%2Fetc%2Fpasswd", "abc-logo.webp", "aaaaaaaaaaaa-logo.png", "aaaaaaaaaaaa-logo.webp"]) {
      const response = await request.get(`/branding-assets/${file}`);
      expect(response.status(), `asset path ${file}`).toBe(404);
    }
  });

  test("applies the branding attached to the integration profile on the order page", async ({ page, request }) => {
    const update = await request.post("/admin/brandings", {
      headers: defaultUserHeaders,
      data: { name: brandingName, brand_primary: brandPrimary, brand_secondary: "#7c3aed", brand_welcome: brandWelcome },
    });
    await expectOk(update, "update branding");
    expect((await update.json()).branding.brand_logo).toBe(savedBranding.brand_logo);

    await saveIntegrationConfig(request, { branding: brandingName });

    await page.goto("/order");
    await page.waitForLoadState("networkidle");

    await expect(page.locator("#brandWelcome")).toHaveText(brandWelcome);
    await expect.poll(async () => page.evaluate(() => (
      getComputedStyle(document.documentElement).getPropertyValue("--primary").trim()
    ))).toBe(brandPrimary);
    const watermark = await page.evaluate(() => ({
      active: document.body.classList.contains("brand-watermark"),
      value: document.body.style.getPropertyValue("--brand-watermark"),
    }));
    expect(watermark.active).toBe(true);
    expect(watermark.value).toContain(savedBranding.id);
  });

  test("deleting the branding removes the asset, detaches the profile and restores the default look", async ({ page, request }) => {
    const deletion = await request.delete(`/admin/brandings/${encodeURIComponent(brandingName)}`, { headers: defaultUserHeaders });
    await expectOk(deletion, "delete branding");

    const asset = await request.get(savedBranding.brand_logo);
    expect(asset.status()).toBe(404);

    const publicConfig = await (await request.get("/config")).json();
    expect(publicConfig.profiles[profile].brand_primary).toBeUndefined();

    await page.goto("/order");
    await page.waitForLoadState("networkidle");
    await expect.poll(async () => page.evaluate(() => (
      getComputedStyle(document.documentElement).getPropertyValue("--primary").trim()
    ))).toBe("#246bfe");
    expect(await page.evaluate(() => document.body.classList.contains("brand-watermark"))).toBe(false);

    await saveIntegrationConfig(request);
  });
});

test.describe('Stripe sandbox payment integration', () => {
  test.skip(!process.env.STRIPE_INTEGRATION_TEST_KEY, 'Set STRIPE_INTEGRATION_TEST_KEY to run the real Stripe sandbox payment test.');
  if (process.env.STRIPE_CAPTCHA_INTERACTIVE === '1') {
    test.skip(Boolean(process.env.CI), 'Interactive CAPTCHA verification requires a human and cannot run in CI.');
  }
  test('buyer sets up a card and orders a paid instance', async ({ browser, page }) => {
    const key = String(process.env.STRIPE_INTEGRATION_TEST_KEY || '').trim();
    const captchaInteractive = process.env.STRIPE_CAPTCHA_INTERACTIVE === '1';
    const cardNumber = captchaInteractive ? '4000000000001208' : '4242424242424242';
    const last4 = cardNumber.slice(-4);
    test.setTimeout(captchaInteractive ? 480_000 : 300_000);
    if (!/^(sk|rk)_test_[A-Za-z0-9]+$/.test(key)) throw new Error('STRIPE_INTEGRATION_TEST_KEY must be a Stripe test-mode secret or restricted key.');
    if (captchaInteractive && process.env.CI) throw new Error('STRIPE_CAPTCHA_INTERACTIVE requires a human and a headed browser; do not run it in CI.');
    const admin = page.request;
    const stripeStatus = await admin.get('/admin/payment-settings');
    await expectOk(stripeStatus, 'read Stripe settings');
    const currentAccount = await stripeStatus.json();
    const configResult = await admin.post(currentAccount.configured ? '/admin/payment-settings/test' : '/admin/payment-settings', { data: { secret_key: key } });
    expect(configResult.status(), 'verify Stripe test account').toBe(200);
    const verifiedAccount = await configResult.json();
    expect(verifiedAccount.mode).toBe('test');
    if (currentAccount.configured && (currentAccount.mode !== 'test' || currentAccount.account_id !== verifiedAccount.account_id)) {
      throw new Error('The configured Stripe account differs from the integration sandbox; refusing to replace it.');
    }

    const templateName = `it-payment-${suffix}`;
    const instanceShortName = `it-payment-${suffix}`;
    const instanceName = integrationInstanceName(instanceShortName);
    const paymentImage = 'nginx';
    const paymentImageVersion = '1.30.8';
    const buyerName = `payment-${suffix}`;
    const buyerEmail = `${buyerName}@example.test`;
    const keycloakHost = String(process.env.INTEGRATION_KEYCLOAK_HOST_URL || `http://127.0.0.1:${process.env.INTEGRATION_KEYCLOAK_PORT || '8083'}`).replace(/\/$/, '');
    const tokenResponse = await admin.post(`${keycloakHost}/realms/master/protocol/openid-connect/token`, {
      form: { grant_type: 'password', client_id: 'admin-cli', username: integrationKeycloakAdmin, password: integrationKeycloakPassword },
    });
    expect(tokenResponse.status(), 'authenticate to local test Keycloak').toBe(200);
    const keycloakHeaders = { Authorization: `Bearer ${(await tokenResponse.json()).access_token}` };
    const createBuyer = await admin.post(`${keycloakHost}/admin/realms/${encodeURIComponent(integrationKeycloakRealm)}/users`, {
      headers: keycloakHeaders,
      data: { username: buyerName, email: buyerEmail, firstName: 'Integration', lastName: 'Buyer', emailVerified: true, enabled: true, credentials: [{ type: 'password', value: 'integration-only', temporary: false }] },
    });
    expect(createBuyer.status(), 'create isolated integration buyer').toBe(201);
    const buyerLocation = createBuyer.headers().location;
    const buyerId = new URL(buyerLocation).pathname.split('/').at(-1);
    const buyerContext = await browser.newContext();
    const buyer = await buyerContext.newPage();
    buyer.setDefaultTimeout(30_000);
    let catalog; let customerCreated = false; let instanceRequested = false; let mainError;
    try {
      await saveIntegrationConfig(admin, { payment_required: true });
      if (process.env.INTEGRATION_FRESH_STACK === '1') {
        const { execFileSync } = require('node:child_process');
        execFileSync('docker', ['compose', '-f', 'tests/integration/docker-compose.yml', 'exec', '-T', 'saashup', 'node', '-'], { input: fs.readFileSync(path.join(__dirname, 'seed-billing-snapshots.cjs')), stdio: ['pipe', 'inherit', 'inherit'], timeout: 120_000 });
      }
      const catalogResponse = await admin.get('/templates', { params: { profile, include_workflows: 'true' } });
      await expectOk(catalogResponse, 'read integration template catalog');
      catalog = await catalogResponse.json();
      const template = {
        config_profile: profile, image: paymentImage, version: paymentImageVersion,
        ports: [{ value: '80' }], traefik: true, saashup_enabled: true, max_instances: 1,
        monthly_price_cents: 1000, log_driver: integrationLogDriver, log_driver_options: integrationLogDriverOptions,
      };
      const saved = await admin.post('/templates', { params: { profile }, timeout: 30_000, data: { templates: { ...catalog.templates, [templateName]: template }, workflows: catalog.workflows || {} } });
      await expectOk(saved, 'save paid integration template');

      await buyer.goto('/login');
      await buyer.locator('#username').fill(buyerName);
      await buyer.locator('#password').fill('integration-only');
      await buyer.locator('#kc-login').click();
      await expect(buyer).toHaveURL(`${integrationAppUrl}/`);
      const buyerApi = buyer.request;
      const existing = await buyerApi.get('/payment/customer');
      await expectOk(existing, 'check buyer payment association');
      if ((await existing.json()).linked) throw new Error('Payment integration requires a fresh buyer without an existing Stripe association.');
      const fields = { ...createFields(instanceShortName), image: paymentImage, version: paymentImageVersion, port_value: '80', order_request: 'true', order_template: templateName, template_name: templateName };
      const blocked = await postForm(buyerApi, '/create', fields);
      expect(blocked.status()).toBe(402);
      expect((await blocked.json()).code).toBe('payment_setup_required');

      await buyer.goto('/payment-methods');
      if (process.env.INTEGRATION_FRESH_STACK === '1' && !captchaInteractive) {
        // Set up a real sandbox card through Stripe's API; hosted Checkout is
        // covered separately because its CAPTCHA can require human input.
        const linked = await buyerApi.post('/payment/customer', { data: {} });
        await expectOk(linked, 'create sandbox customer');
        const customer = (await linked.json()).customer_id;
        customerCreated = true;
        const setup = await fetch('https://api.stripe.com/v1/setup_intents', {
          method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Stripe-Version': '2025-03-31.basil' },
          body: new URLSearchParams({ customer, payment_method: 'pm_card_visa', confirm: 'true', 'payment_method_types[0]': 'card' }), signal: AbortSignal.timeout(20000),
        });
        expect(setup.ok, 'create and confirm a Stripe test SetupIntent').toBe(true);
        const intent = await setup.json();
        expect(intent).toMatchObject({ customer, status: 'succeeded', livemode: false });
        const cardId = intent.payment_method;
        expect(cardId).toMatch(/^pm_[A-Za-z0-9]+$/);
        const defaultCard = await fetch(`https://api.stripe.com/v1/customers/${encodeURIComponent(customer)}`, {
          method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ 'invoice_settings[default_payment_method]': cardId }), signal: AbortSignal.timeout(20000),
        });
        expect(defaultCard.ok, 'set sandbox default card').toBe(true);
        const fixture = `const fs=require('fs');const scope=JSON.parse(fs.readFileSync('/data/shared-storage-scope.json'));const state=JSON.parse(fs.readFileSync('/data/app-state.json'));let profiles=state.config.profiles;if(typeof profiles==='string')profiles=JSON.parse(profiles);const config={...profiles[scope.profile],...scope};const {createCustomerStore}=require('./lib/customer-store');const {PaaShupClient}=require('./lib/paashup');const store=createCustomerStore({selectedProfileConfig:()=>config,PaaShupClient,dataPath:'/data'});store.update(s=>{const entries=Object.values(s.stripe_customers||{}).filter(v=>v.customer_id===process.argv[1]&&v.email===process.argv[2]&&v.mode==='test');if(entries.length!==1)throw Error('Sandbox customer association not unique');entries[0].verified_cards=[...new Set([...(entries[0].verified_cards||[]),process.argv[3]])]}).catch(()=>{process.exitCode=1});`;
        const { execFileSync } = require('node:child_process');
        execFileSync('docker', ['compose', '-f', 'tests/integration/docker-compose.yml', 'exec', '-T', 'saashup', 'node', '-e', fixture, customer, buyerEmail, cardId], { stdio: 'ignore', timeout: 30000 });
        await buyer.reload();
        await expect(buyer.locator('#payment-cards')).toContainText(last4);
      } else {
      const addCard = buyer.getByRole('button', { name: 'Add a card' });
      await expect(addCard).toBeEnabled({ timeout: 25_000 });
      customerCreated = true;
      await addCard.click();
      await expect(buyer).toHaveURL(/^https:\/\/checkout\.stripe\.com\//, { timeout: 60_000 });
      let cardFrame;
      await expect.poll(async () => {
        for (const frame of buyer.frames()) {
          try {
            if (await frame.locator('input[autocomplete="cc-number"]').count()) {
              cardFrame = frame;
              return true;
            }
          } catch (error) {
            // Checkout can replace an iframe between listing frames and inspecting it.
            if (!frame.isDetached()) throw error;
          }
        }
        return false;
      }, { timeout: 30_000, message: 'Stripe Checkout should display the card form' }).toBe(true);
      const checkoutEmail = cardFrame.locator('input[autocomplete="email"]');
      if (await checkoutEmail.isVisible() && await checkoutEmail.isEditable()) await checkoutEmail.fill(buyerEmail);
      await cardFrame.locator('input[autocomplete="cc-number"]').fill(cardNumber);
      await cardFrame.locator('input[autocomplete="cc-exp"]').fill('1234');
      await cardFrame.locator('input[autocomplete="cc-csc"]').fill('123');
      const name = cardFrame.locator('input[autocomplete="cc-name"]');
      if (await name.isVisible()) await name.fill('Integration Buyer');
      await cardFrame.locator('[autocomplete="billing name"]').fill('Integration Buyer');
      await cardFrame.locator('select[autocomplete="billing country"]').selectOption('BE');
      await cardFrame.locator('[autocomplete="billing address-line1"]').fill('Test Street 1');
      await cardFrame.locator('[autocomplete="billing postal-code"]').fill('1000');
      await cardFrame.locator('[autocomplete="billing address-level2"]').fill('Brussels');
      await cardFrame.getByTestId('payment-form-submit-button').click();
      if (captchaInteractive) {
        console.log('Complete the Stripe CAPTCHA in the headed browser, then resume the test in the Playwright Inspector. Stop the test if no CAPTCHA appears.');
        await buyer.pause();
      }
      await expect(buyer).toHaveURL(new RegExp(`^${integrationAppUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/payment-methods`), { timeout: 90_000 });
      await expect(buyer.locator('#payment-message')).toHaveText('Card verified and saved.');
      await expect(buyer.locator('#payment-cards')).toContainText(last4);
      await expect(buyer.locator('#payment-billing [name="line1"]')).toHaveValue('Test Street 1');
      await expect(buyer.locator('#payment-billing [name="city"]')).toHaveValue('Brussels');
      await expect(buyer.locator('#payment-billing [name="country"]')).toHaveValue('BE');
      }

      for (const [field, value] of Object.entries({ name: 'Integration Buyer', email: buyerEmail, line1: 'Test Street 1', city: 'Brussels', postal_code: '1000', country: 'BE' })) {
        await buyer.locator(`#payment-billing [name="${field}"]`).fill(value);
      }
      await buyer.getByRole('button', { name: 'Save billing details' }).click();
      await expect(buyer.locator('#payment-message')).toHaveText('Billing details saved.');
      const cards = await (await buyerApi.get('/payment/cards')).json();
      expect(cards.cards).toHaveLength(1);
      expect(cards.cards[0]).toMatchObject({ last4, default: true });
      const users = await (await admin.get('/admin/users')).json();
      expect(users.payment_statuses[buyerEmail]).toBe('ready');

      const beforeOrder = await buyerApi.get('/payment/upcoming');
      await expectOk(beforeOrder, 'read monthly price before ordering');
      expect(await beforeOrder.json()).toMatchObject({ total_cents: 0, has_instances: false });
      instanceRequested = true;
      const ordered = await postForm(buyerApi, '/create', fields);
      await expectOk(ordered, 'create paid instance');
      expect(await ordered.json()).toMatchObject({ status: 'finished' });
      await expectPaaShupContainerListed(admin, instanceName, true);
      const afterOrder = await buyerApi.get('/payment/upcoming');
      await expectOk(afterOrder, 'read monthly price after ordering');
      expect(await afterOrder.json()).toMatchObject({ total_cents: 1000, lines: [{ profile, template: templateName, count: 1, monthly_price_cents: 1000, amount_cents: 1000 }] });
      await buyer.reload();
      await expect(buyer.locator('#upcoming-bill')).toHaveText('€10.00');
      await expect(buyer.getByRole('button', { name: 'Pay now' })).toBeDisabled();
      await expect(buyer.locator('#payment-billing-warning')).toContainText('Delete all your instances');
      await buyerApi.post('/payment/pay-now', { data: {} }).then(response => expect(response.status()).toBe(409));
      const denied = await buyerApi.post('/payment/cards/remove', { data: { id: cards.cards[0].id } });
      expect(denied.status()).toBe(409);
      await deleteInstance(buyerApi, instanceName, { headers: {} });
      await expectPaaShupContainerListed(admin, instanceName, false);
      instanceRequested = false;
      const removed = await buyerApi.post('/payment/cards/remove', { data: { id: cards.cards[0].id } });
      expect(removed.status(), 'keep final card for unpaid usage after instance deletion').toBe(409);
      expect((await (await buyerApi.get('/payment/cards')).json()).cards).toHaveLength(1);
      const upcoming = await buyerApi.get('/payment/upcoming');
      await expectOk(upcoming, 'read upcoming usage');
      const upcomingData = await upcoming.json();
      expect(upcomingData).toMatchObject({ scheduled: false, total_cents: 1000, has_instances: false, lines: [{ profile, template: templateName, count: 1, amount_cents: 1000 }] });
      expect(upcomingData.review_required, `Billing snapshots require review; missing dates: ${(upcomingData.missing_dates || []).join(', ')}`).toBe(false);
      await buyer.reload();
      await expect(buyer.locator('#upcoming-bill')).toHaveText('€10.00');
      await expect(buyer.getByRole('button', { name: 'Pay now' })).toBeEnabled();
      const payNowResponse = buyer.waitForResponse(response => response.url().endsWith('/payment/pay-now') && response.request().method() === 'POST');
      await buyer.getByRole('button', { name: 'Pay now' }).click();
      const payNow = await payNowResponse;
      await expectOk(payNow, 'create the Pay now invoice');
      await expect(buyer).toHaveURL(/^https:\/\/invoice\.stripe\.com\//, { timeout: 60_000 });
      const invoiceList = await buyerApi.get('/payment/invoices');
      await expectOk(invoiceList, 'list the Pay now invoice');
      const invoice = (await invoiceList.json()).invoices.find(item => item.status === 'open' && item.total === 1000);
      expect(invoice, 'Pay now created an open invoice for the monthly peak').toBeTruthy();
      const paid = await fetch(`https://api.stripe.com/v1/invoices/${encodeURIComponent(invoice.id)}/pay`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Stripe-Version': '2025-03-31.basil' },
        body: new URLSearchParams({ payment_method: cards.cards[0].id }),
        signal: AbortSignal.timeout(20000),
      });
      expect(paid.ok, 'pay the sandbox invoice with the saved test card').toBe(true);
      expect((await paid.json()).status).toBe('paid');
      await buyer.goto('/payment-methods');
      await expect(buyer.locator('#upcoming-bill')).toHaveText('€0.00');
      const released = await buyerApi.post('/payment/cards/remove', { data: { id: cards.cards[0].id } });
      await expectOk(released, 'remove final card after the invoice is paid');
    } catch (error) {
      mainError = error;
      if (buyer.url().startsWith('https://checkout.stripe.com/')) {
        const title = await buyer.title().catch(() => 'unavailable');
        console.error(`Stripe Checkout page title: ${title}; browser frames: ${buyer.frames().length}.`);
        for (const frame of buyer.frames()) {
          const inputs = await frame.locator('input').evaluateAll(nodes => nodes.map(node => ({ id: node.id, type: node.type, autocomplete: node.autocomplete, placeholder: node.placeholder }))).catch(() => []);
          if (inputs.length) console.error(`Stripe Checkout input fields: ${JSON.stringify(inputs)}.`);
          const buttons = await frame.locator('button').evaluateAll(nodes => nodes.map(node => ({ type: node.type, text: /^[a-z ]{1,40}$/i.test(node.textContent.trim()) ? node.textContent.trim() : '' }))).catch(() => []);
          if (buttons.length) console.error(`Stripe Checkout buttons: ${JSON.stringify(buttons)}.`);
        }
      }
      throw error;
    } finally {
      // Allow bounded cleanup even if the main test has reached its timeout.
      test.info().setTimeout(test.info().timeout + 90_000);
      const cleanupErrors = [];
      try { if (instanceRequested) await deleteInstance(buyer.request, instanceName, { headers: {} }); } catch { cleanupErrors.push('instance'); }
      try {
        if (catalog) {
          const restored = await admin.post('/templates', { params: { profile }, timeout: 30_000, data: { templates: catalog.templates || {}, workflows: catalog.workflows || {} } });
          await expectOk(restored, 'restore integration template catalog');
        }
      } catch { cleanupErrors.push('template catalog'); }
      try { await saveIntegrationConfig(admin, {}, { timeout: 30_000 }); } catch { cleanupErrors.push('profile'); }
      await buyerContext.close();
      try {
        const freshToken = await admin.post(`${keycloakHost}/realms/master/protocol/openid-connect/token`, {
          form: { grant_type: 'password', client_id: 'admin-cli', username: integrationKeycloakAdmin, password: integrationKeycloakPassword }, timeout: 15_000,
        });
        if (!freshToken.ok()) throw new Error('Keycloak authentication failed');
        const deletion = await admin.delete(`${keycloakHost}/admin/realms/${encodeURIComponent(integrationKeycloakRealm)}/users/${encodeURIComponent(buyerId)}`, { headers: { Authorization: `Bearer ${(await freshToken.json()).access_token}` }, timeout: 15_000 });
        if (![204, 404].includes(deletion.status())) cleanupErrors.push('Keycloak test buyer');
      } catch { cleanupErrors.push('Keycloak test buyer'); }
      if (customerCreated) console.log('Stripe sandbox customer created; it remains in the sandbox for inspection.');
      if (cleanupErrors.length) {
        const message = `Payment test cleanup failed for: ${cleanupErrors.join(', ')}. Inspect the integration stack before rerunning.`;
        if (mainError) console.error(message);
        else throw new Error(message);
      }
    }
  });
});
