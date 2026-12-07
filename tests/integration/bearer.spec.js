const { test, expect } = require('@playwright/test');

// Use the same Keycloak realm and SaaShup instance as the full integration suite.
const appUrl = process.env.INTEGRATION_APP_URL || 'http://127.0.0.1:3000';
const keycloakUrl = process.env.INTEGRATION_KEYCLOAK_HOST_URL || `http://127.0.0.1:${process.env.INTEGRATION_KEYCLOAK_PORT || '8083'}`;
const tokenUrl = `${keycloakUrl}/realms/integration-realm/protocol/openid-connect/token`;

async function getTokens(request, username, clientId = 'bearer-test-client') {
  const response = await request.post(tokenUrl, { form: { grant_type: 'password', client_id: clientId, username, password: 'saashup', scope: 'openid email profile' } });
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}

test.describe('bearer authentication with real Keycloak', () => {
  test.beforeAll(async ({ request }) => {
    await expect.poll(async () => {
      try { return (await request.get(`${keycloakUrl}/realms/integration-realm/.well-known/openid-configuration`)).status(); } catch { return 0; }
    }, { timeout: 120_000 }).toBe(200);
  });

  test('accepts a user token and applies administrator permissions', async ({ request }) => {
    const admin = await getTokens(request, 'admin');
    const user = await getTokens(request, 'demo');
    const auth = (token) => ({ Authorization: `Bearer ${token}`, Accept: 'application/json' });
    const adminResponse = await request.get(`${appUrl}/admin/config`, { headers: auth(admin.access_token) });
    expect(adminResponse.status()).toBe(200);
    const userResponse = await request.get(`${appUrl}/admin/config`, { headers: auth(user.access_token) });
    expect(userResponse.status()).toBe(403);
    const identity = await request.get(`${appUrl}/session/user`, { headers: auth(user.access_token) });
    expect((await identity.json()).email).toBe('demo@local.test');
  });

  test('rejects missing, invalid, wrong-audience and ID tokens on protected routes', async ({ request }) => {
    const good = await getTokens(request, 'admin');
    const wrongAudience = await getTokens(request, 'admin', 'wrong-audience-client');
    expect((await request.get(`${appUrl}/admin/config`, { headers: { Accept: 'application/json' } })).status()).toBe(401);
    for (const token of ['invalid', wrongAudience.access_token, good.id_token]) {
      const headers = { Accept: 'application/json', Authorization: `Bearer ${token}` };
      expect((await request.get(`${appUrl}/admin/config`, { headers })).status()).toBe(401);
    }
  });

  test('leaves unprotected routes accessible with an invalid token', async ({ request }) => {
    const response = await request.get(`${appUrl}/version`, { headers: { Authorization: 'Bearer invalid' } });
    expect(response.status()).toBe(200);
  });
});
