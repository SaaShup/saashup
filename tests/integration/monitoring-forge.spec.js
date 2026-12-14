const { test, expect } = require('@playwright/test');

const local = (variable, fallback) => `http://127.0.0.1:${process.env[variable] || fallback}`;

async function waitForReady(request, url, options = {}) {
  await expect.poll(async () => {
    try {
      return (await request.get(url, { ...options, timeout: 5000 })).status();
    } catch (error) {
      if (/\b(?:ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT)\b/.test(error.message)) return 0;
      throw error;
    }
  }, { timeout: 60_000, message: `${url} should become ready` }).toBe(200);
}

test('local monitoring and Forge services are ready and connected', async ({ request }) => {
  const cadvisor = local('INTEGRATION_CADVISOR_PORT', '8084');
  const prometheus = local('INTEGRATION_PROMETHEUS_PORT', '9090');
  const grafana = local('INTEGRATION_GRAFANA_PORT', '3002');
  const forge = local('INTEGRATION_FORGE_PORT', '3003');
  const basic = (user, password) => ({ Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` });
  await waitForReady(request, `${cadvisor}/healthz`);
  await waitForReady(request, `${prometheus}/-/ready`);
  await waitForReady(request, `${grafana}/api/health`);
  await waitForReady(request, `${forge}/api/healthz`);
  await waitForReady(request, `${forge}/api/v1/user`, { headers: basic('integration-admin', 'integration-only') });
  const repository = `integration-check-${Date.now()}`;
  const headers = basic('integration-admin', 'integration-only');
  const created = await request.post(`${forge}/api/v1/user/repos`, { headers, data: { name: repository, private: false } });
  expect(created.status()).toBe(201);
  try {
    expect((await request.get(`${forge}/api/v1/repos/integration-admin/${repository}`)).status()).toBe(200);
  } finally {
    expect((await request.delete(`${forge}/api/v1/repos/integration-admin/${repository}`, { headers })).status()).toBe(204);
  }
  const datasource = await request.get(`${grafana}/api/datasources/uid/paashup-prometheus/health`, { headers: basic('admin', 'integration-only') });
  expect(datasource.status()).toBe(200);
  expect((await datasource.json()).status).toBe('OK');
  await expect.poll(async () => {
    const response = await request.get(`${prometheus}/api/v1/query`, { params: { query: 'up{job="docker"}' } });
    const payload = await response.json();
    return Object.fromEntries(payload.data.result.map(item => [item.metric.container, item.value[1]]));
  }, { timeout: 90_000, intervals: [3000] }).toMatchObject({ 'integration-cadvisor': '1', 'integration-forgejo': '1', 'integration-grafana': '1' });
});

test('Grafana and Forgejo accept Keycloak single sign-on', async ({ page }) => {
  const grafana = local('INTEGRATION_GRAFANA_PORT', '3002');
  const forge = local('INTEGRATION_FORGE_PORT', '3003');
  await page.goto(`${grafana}/login/generic_oauth`);
  await page.locator('#username').fill('admin');
  await page.locator('#password').fill('saashup');
  await page.locator('#kc-login').click();
  await expect.poll(async () => page.evaluate(async () => (await fetch('/api/user')).status), { timeout: 30000 }).toBe(200);
  expect((await page.evaluate(async () => (await (await fetch('/api/user')).json()).email))).toBe('admin@local.test');
  await page.goto(`${forge}/user/oauth2/keycloak`);
  await expect(page.getByRole('link', { name: 'Notifications' })).toBeVisible({ timeout: 30000 });
});

test('non-administrators cannot sign in to Grafana or Forgejo', async ({ browser }) => {
  for (const [service, start] of [
    ['Grafana', `${local('INTEGRATION_GRAFANA_PORT', '3002')}/login/generic_oauth`],
    ['Forgejo', `${local('INTEGRATION_FORGE_PORT', '3003')}/user/oauth2/keycloak`],
  ]) {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(start);
      await page.locator('#username').fill('demo');
      await page.locator('#password').fill('saashup');
      await page.locator('#kc-login').click();
      if (service === 'Grafana') {
        await expect(page.getByRole('alert')).toContainText('Login failed', { timeout: 30000 });
      } else {
        await expect(page.getByRole('link', { name: 'Notifications' })).toHaveCount(0, { timeout: 30000 });
        await expect(page.getByText(/access denied|not authorized|unauthorized|forbidden|internal server error|account is suspended/i).first()).toBeVisible({ timeout: 30000 });
      }
    } finally {
      await context.close();
    }
  }
});
