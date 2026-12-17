const { test, expect } = require('@playwright/test');
const { randomBytes, createHash } = require('node:crypto');

const appUrl = process.env.INTEGRATION_APP_URL || 'http://127.0.0.1:3000';
const issuer = `http://localhost:${process.env.INTEGRATION_KEYCLOAK_PORT || '8083'}/realms/integration-realm`;
const clientId = 'saashup-mcp-integration';
const redirectUri = 'http://127.0.0.1:3000/mcp-test/callback';

for (const [username, admin] of [['admin', true], ['demo', false]]) {
  test(`MCP OAuth login and refresh preserves ${username} permissions`, async ({ page, request }) => {
    const resource = `${appUrl}/mcp`;
    const challenge = await request.post(resource, { data: {} });
    expect(challenge.status()).toBe(401);
    expect(challenge.headers()['www-authenticate']).toContain(`resource_metadata="${appUrl}/.well-known/oauth-protected-resource/mcp"`);
    const invalid = await request.post(resource, { headers: { Authorization: 'Bearer invalid' }, data: {} });
    expect(invalid.status()).toBe(401);
    expect(invalid.headers()['www-authenticate']).toContain('resource_metadata=');
    const metadata = await (await request.get(`${appUrl}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(metadata.resource).toBe(resource);
    expect(metadata.authorization_servers).toContain(issuer);
    const discovery = await (await request.get(`${issuer}/.well-known/openid-configuration`)).json();
    expect(discovery.issuer).toBe(issuer);
    const verifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(verifier).digest('base64url');
    const authorization = new URL(discovery.authorization_endpoint);
    for (const [key, value] of Object.entries({ client_id: clientId, response_type: 'code', redirect_uri: redirectUri, scope: 'openid email profile', state: 'test-state', code_challenge: codeChallenge, code_challenge_method: 'S256' })) authorization.searchParams.set(key, value);
    await page.goto(authorization.toString());
    await page.locator('#username').fill(username);
    await page.locator('#password').fill('saashup');
    await page.locator('#kc-login').click();
    await page.waitForURL(`${redirectUri}**`);
    const callback = new URL(page.url());
    expect(callback.searchParams.get('state')).toBe('test-state');
    const tokenResponse = await request.post(discovery.token_endpoint, { form: { grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirectUri, code: callback.searchParams.get('code'), code_verifier: verifier } });
    expect(tokenResponse.status()).toBe(200);
    const tokens = await tokenResponse.json();
    expect(tokens.refresh_token).toBeTruthy();
    const refresh = await request.post(discovery.token_endpoint, { form: { grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token } });
    expect(refresh.status()).toBe(200);
    const refreshed = await refresh.json();
    for (const accessToken of [tokens.access_token, refreshed.access_token]) {
      const rpc = await request.post(resource, { headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json, text/event-stream' }, data: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } });
      expect(rpc.status()).toBe(admin ? 200 : 403);
      if (admin) {
        const names = (await rpc.json()).result.tools.map(tool => tool.name);
        expect(names).toContain('get_admin_config');
        expect(names).toContain('get_instances');
      } else {
        expect((await rpc.json()).detail).toMatch(/administrator/i);
      }
    }
    const revoke = await request.post(discovery.revocation_endpoint, { form: { client_id: clientId, token: refreshed.refresh_token, token_type_hint: 'refresh_token' } });
    expect(revoke.status()).toBe(200);
    const afterRevocation = await request.post(discovery.token_endpoint, { form: { grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshed.refresh_token } });
    expect(afterRevocation.status()).toBe(400);
  });
}
