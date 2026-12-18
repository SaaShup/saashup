const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const invalid = message => Object.assign(new Error(message), { status: 400 });
const keys = ['FORGEJO_URL', 'FORGEJO_REGISTRY', 'FORGEJO_PUBLISHER_USERNAME', 'FORGEJO_API_TOKEN'];
function createForgeSettings({ dataPath, env = process.env }) {
  const file = path.join(dataPath, 'forge-settings.json');
  function read() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
  }
  function effective() { return { ...env, ...read() }; }
  function status() {
    const config = effective();
    return Object.fromEntries(keys.map(key => [key, key === 'FORGEJO_API_TOKEN' ? Boolean(config[key]) : String(config[key] || '')]));
  }
  function save(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !keys.includes(key))) throw invalid('Invalid settings.');
    const saved = read();
    for (const [key, raw] of Object.entries(input)) {
      if (typeof raw !== 'string' || raw.length > 2048) throw invalid('Invalid setting value.');
      const value = raw.trim();
      if (key === 'FORGEJO_API_TOKEN' && !value) continue;
      if (key === 'FORGEJO_URL' && value) {
        let url; try { url = new URL(value); } catch { throw invalid('Enter a valid Forge URL.'); }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw invalid('Enter a valid Forge URL.');
      }
      if (key === 'FORGEJO_REGISTRY' && value && !/^[a-z0-9][a-z0-9.:-]*$/i.test(value)) throw invalid('Enter a registry host, optionally with a port.');
      if (key === 'FORGEJO_PUBLISHER_USERNAME' && value && !/^[a-z0-9][a-z0-9._-]*$/i.test(value)) throw invalid('Enter a valid Forge username.');
      saved[key] = value;
    }
    fs.mkdirSync(dataPath, { recursive: true });
    const temp = path.join(dataPath, `.forge-settings-${crypto.randomUUID()}.tmp`);
    try { fs.writeFileSync(temp, JSON.stringify(saved), { mode: 0o600, flag: 'wx' }); fs.renameSync(temp, file); }
    finally { try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
    return status();
  }
  return { effective, status, save };
}
function registerForgeSettingsRoutes(app, { authorization, settings, publicBaseUrl }) {
  const admin = authorization.requireProtectedAdmin;
  app.get('/admin/forge-settings', admin, (_req, res) => { res.set('Cache-Control', 'no-store'); try { res.json(settings.status()); } catch { res.status(500).json({ detail: 'Unable to read Forge settings.' }); } });
  app.post('/admin/forge-settings', admin, (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!req.is('application/json')) return res.status(415).json({ detail: 'JSON is required.' });
    if (!publicBaseUrl || req.get('origin') !== publicBaseUrl || req.get('sec-fetch-site') !== 'same-origin') return res.status(403).json({ detail: 'Same-origin request required.' });
    try { return res.json(settings.save(req.body)); } catch (error) { return res.status(error.status === 400 ? 400 : 500).json({ detail: error.status === 400 ? error.message : 'Unable to save Forge settings.' }); }
  });
}
module.exports = { createForgeSettings, registerForgeSettingsRoutes };
