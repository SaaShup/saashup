const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const plain = x => x && typeof x === 'object' && !Array.isArray(x) ? x : {};
function contextName(config) {
  const profile = String(config.profile || config.config_profile || '').trim();
  const url = String(config.netbox || '').trim().replace(/\/+$/, '').toLowerCase();
  const tag = String(config.tag || '').trim();
  const id = crypto.createHash('sha1').update(`${profile}\n${url}\n${tag}`).digest('hex').slice(0, 12);
  return `saashup-branding-${profile.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'default'}-${id}`;
}
function createBrandingStore({ selectedProfileConfig, PaaShupClient, dataPath }) {
  const lock = path.join(dataPath, 'branding-context-write.lock');
  function connection() {
    const config = selectedProfileConfig({});
    if (!config.netbox || !config.token) throw Object.assign(new Error('Default PaaShup profile is not configured.'), { status: 503 });
    return { client: new PaaShupClient(config), name: contextName(config) };
  }
  async function find(client, name) {
    const matches = (await client.list('/api/extras/config-contexts/', { q: name, limit: 1000 })).filter(x => x.name === name);
    if (matches.length > 1) throw new Error('Duplicate branding contexts.');
    const context = matches[0];
    if (context && (!context.id || context.data?.saashup_branding_version !== 1)) throw new Error('Invalid branding context.');
    return context;
  }
  function unpack(context) {
    const data = plain(context?.data);
    return { brandings: plain(data.brandings), assets: plain(data.assets), error_page_branding: String(data.error_page_branding || '') };
  }
  async function read() { const { client, name } = connection(); return unpack(await find(client, name)); }
  async function update(fn) {
    fs.mkdirSync(dataPath, { recursive: true });
    let acquired = false;
    for (let i = 0; i < 200; i++) {
      try { fs.mkdirSync(lock, { mode: 0o700 }); acquired = true; break; }
      catch (error) { if (error.code !== 'EEXIST') throw error; await new Promise(resolve => setTimeout(resolve, 50)); }
    }
    if (!acquired) throw Object.assign(new Error('Branding is busy or requires recovery.'), { status: 503 });
    let uncertain = false;
    try {
      const { client, name } = connection();
      const context = await find(client, name);
      const state = unpack(context);
      const next = fn(state) || state;
      const body = { name, is_active: false, weight: 1000, data: { saashup_branding_version: 1, brandings: plain(next.brandings), assets: plain(next.assets), error_page_branding: String(next.error_page_branding || '') } };
      if (Buffer.byteLength(JSON.stringify(body)) > 10 * 1024 * 1024) throw Object.assign(new Error('Branding exceeds the 10 MB PaaShup limit.'), { status: 413 });
      uncertain = true;
      if (context) await client.request('PATCH', `/api/extras/config-contexts/${context.id}/`, { body });
      else await client.request('POST', '/api/extras/config-contexts/', { body, expected: [200, 201, 202] });
      uncertain = false;
      return next;
    } finally { if (!uncertain) fs.rmdirSync(lock); }
  }
  return { read, update };
}
module.exports = { createBrandingStore, contextName };
