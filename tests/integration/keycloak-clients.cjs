// Configure local-only OIDC clients on every startup, including an existing realm.
const base = `http://integration-keycloak:${process.env.KEYCLOAK_PORT || '8083'}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  let token;
  for (let attempt = 0; attempt < 90; attempt++) {
    try {
      const response = await fetch(`${base}/realms/master/protocol/openid-connect/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: 'admin', password: 'admin' })
      });
      if (response.ok) { token = (await response.json()).access_token; break; }
    } catch { /* Keycloak is still starting. */ }
    await sleep(2000);
  }
  if (!token) throw new Error('Keycloak did not become ready');
  const endpoint = `${base}/admin/realms/integration-realm/clients`;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const realm = `${base}/admin/realms/integration-realm`;
  const groupsResponse = await fetch(`${realm}/groups?search=SaasHup-Admins`, { headers });
  if (!groupsResponse.ok) throw new Error('Could not list admin groups');
  let group = (await groupsResponse.json()).find(item => item.name === 'SaasHup-Admins');
  if (!group) {
    const created = await fetch(`${realm}/groups`, { method: 'POST', headers, body: JSON.stringify({ name: 'SaasHup-Admins' }) });
    if (!created.ok) throw new Error(`Could not create admin group: ${created.status}`);
    group = { id: created.headers.get('location').split('/').pop() };
  }
  const usersResponse = await fetch(`${realm}/users?username=admin&exact=true`, { headers });
  if (!usersResponse.ok) throw new Error('Could not find integration administrator');
  const admin = (await usersResponse.json()).find(user => user.username === 'admin');
  if (!admin) throw new Error('Integration administrator is missing');
  const membership = await fetch(`${realm}/users/${admin.id}/groups/${group.id}`, { method: 'PUT', headers });
  if (!membership.ok) throw new Error(`Could not add integration administrator to group: ${membership.status}`);
  for (const [clientId, port, callback] of [
    ['integration-grafana', process.env.GRAFANA_PORT || '3002', '/login/generic_oauth'],
    ['integration-forge', process.env.FORGE_PORT || '3003', '/forge/user/oauth2/keycloak/callback']
  ]) {
    const query = await fetch(`${endpoint}?clientId=${encodeURIComponent(clientId)}`, { headers });
    if (!query.ok) throw new Error(`Could not find ${clientId}: ${query.status}`);
    const existing = (await query.json()).find(client => client.clientId === clientId);
    const client = { ...(existing || {}), clientId, enabled: true, publicClient: false, secret: 'integration-only', protocol: 'openid-connect', standardFlowEnabled: true, redirectUris: [`http://127.0.0.1:${port}${callback}`], defaultClientScopes: ['basic', 'profile', 'email'] };
    const response = await fetch(existing ? `${endpoint}/${existing.id}` : endpoint, { method: existing ? 'PUT' : 'POST', headers, body: JSON.stringify(client) });
    if (!response.ok) throw new Error(`Could not configure ${clientId}: ${response.status} ${await response.text()}`);
    const clientIdInternal = existing?.id || new URL(response.headers.get('location')).pathname.split('/').pop();
    const mapperUrl = `${endpoint}/${clientIdInternal}/protocol-mappers/models`;
    const mapperResponse = await fetch(mapperUrl, { headers });
    if (!mapperResponse.ok) throw new Error(`Could not list group mappers for ${clientId}`);
    const mapper = (await mapperResponse.json()).find(item => item.name === 'integration-groups');
    const mapping = { name: 'integration-groups', protocol: 'openid-connect', protocolMapper: 'oidc-group-membership-mapper', config: { 'claim.name': 'groups', 'full.path': 'true', 'id.token.claim': 'true', 'access.token.claim': 'true', 'userinfo.token.claim': 'true' } };
    const savedMapper = await fetch(mapper ? `${mapperUrl}/${mapper.id}` : mapperUrl, { method: mapper ? 'PUT' : 'POST', headers, body: JSON.stringify({ ...mapping, ...(mapper ? { id: mapper.id } : {}) }) });
    if (!savedMapper.ok) throw new Error(`Could not configure group mapper for ${clientId}: ${savedMapper.status}`);
    console.log(`Configured ${clientId}`);
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
