const repositoryName = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;

async function ensureProjectWebhook({ name, version, url, token, baseUrl, username, fetchImpl = fetch }) {
  if (!repositoryName.test(String(name || '')) || name.length > 100) throw new Error('Invalid repository name.');
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(String(version || ''))) throw new Error('Invalid package version.');
  let target;
  try { target = new URL(url); } catch { throw new Error('Invalid webhook URL.'); }
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.hash || !target.pathname.startsWith('/registry-webhook/')) throw new Error('Invalid webhook URL.');
  const api = `${baseUrl}/api/v1/repos/${encodeURIComponent(username)}/${encodeURIComponent(name)}/hooks`;
  const headers = { authorization: `token ${token}`, 'content-type': 'application/json' };
  const request = (path, options = {}) => fetchImpl(path, { ...options, headers, signal: AbortSignal.timeout(15000) });
  // Repository hooks receive package events only when the package is linked.
  const packageApi = `${baseUrl}/api/v1/packages/${encodeURIComponent(username)}/container/${encodeURIComponent(name)}`;
  const packageResponse = await request(`${packageApi}/${encodeURIComponent(version)}`);
  if (!packageResponse.ok) throw new Error('Could not inspect the Forgejo package.');
  const pkg = await packageResponse.json();
  const linkedRepo = String(pkg.repository?.full_name || '').toLowerCase();
  if (linkedRepo && linkedRepo !== `${username}/${name}`.toLowerCase()) throw new Error('The Forgejo package is linked to a different repository.');
  if (!linkedRepo) {
    const linked = await request(`${packageApi}/-/link/${encodeURIComponent(name)}`, { method: 'POST' });
    if (!linked.ok) throw new Error('Could not link the Forgejo package to its repository.');
  }
  const response = await request(`${api}?limit=100`);
  if (!response.ok) throw new Error('Could not inspect Forgejo webhooks.');
  const hooks = await response.json();
  if (!Array.isArray(hooks)) throw new Error('Forgejo returned invalid webhooks.');
  const targetPrefix = target.pathname.slice(0, target.pathname.lastIndexOf('/') + 1);
  const existing = hooks.find(hook => {
    try { const current = new URL(hook.config?.url); return current.origin === target.origin && current.pathname.startsWith(targetPrefix); }
    catch { return false; }
  });
  const config = { url: target.href, content_type: 'json' };
  const body = { type: 'forgejo', config, events: ['package'], active: true };
  const saved = await request(existing ? `${api}/${encodeURIComponent(existing.id)}` : api, { method: existing ? 'PATCH' : 'POST', body: JSON.stringify(body) });
  if (!saved.ok) throw new Error('Could not configure the Forgejo webhook.');
  return { configured: true };
}
module.exports = { ensureProjectWebhook };
