const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const keys = ['ASSISTANT_AI_PROVIDER', 'ASSISTANT_AI_MODEL', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ASSISTANT_OPENAI_BASE_URL', 'ASSISTANT_DAILY_REQUEST_LIMIT', 'ASSISTANT_MAX_OUTPUT_TOKENS'];
const secrets = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'];
function createAssistantSettings({ dataPath, env = process.env }) {
  const file = path.join(dataPath, 'assistant-settings.json');
  function read() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
  }
  function effective() { return { ...env, ...read() }; }
  function status() {
    const config = effective();
    return Object.fromEntries(keys.map(key => [key, secrets.includes(key) ? Boolean(config[key]) : String(config[key] || (key === 'ASSISTANT_DAILY_REQUEST_LIMIT' ? '100' : key === 'ASSISTANT_MAX_OUTPUT_TOKENS' ? '1024' : ''))]));
  }
  function save(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !keys.includes(k))) throw new Error('Invalid settings.');
    const saved = read();
    for (const [key, raw] of Object.entries(input)) {
      if (typeof raw !== 'string' || raw.length > 2048) throw new Error('Invalid setting value.');
      const value = raw.trim();
      if (secrets.includes(key) && !value) continue;
      if (key === 'ASSISTANT_AI_PROVIDER' && !['', 'openai', 'anthropic'].includes(value)) throw new Error('Select a valid AI provider.');
      if (['ASSISTANT_DAILY_REQUEST_LIMIT', 'ASSISTANT_MAX_OUTPUT_TOKENS'].includes(key) && (!/^[1-9]\d*$/.test(value) || Number(value) > (key === 'ASSISTANT_MAX_OUTPUT_TOKENS' ? 8192 : 100000))) throw new Error('Enter a valid usage limit.');
      if (key === 'ASSISTANT_OPENAI_BASE_URL' && value) { let url; try { url = new URL(value); } catch { throw new Error('Enter a valid OpenAI base URL.'); } if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Enter a valid OpenAI base URL.'); }
      saved[key] = value;
    }
    fs.mkdirSync(dataPath, { recursive: true });
    const temp = path.join(dataPath, `.assistant-settings-${crypto.randomUUID()}.tmp`);
    try { fs.writeFileSync(temp, JSON.stringify(saved), { mode: 0o600, flag: 'wx' }); fs.renameSync(temp, file); }
    finally { try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
    return status();
  }
  return { effective, status, save };
}
function registerAssistantSettingsRoutes(app, { authorization, settings, publicBaseUrl }) {
  const admin = authorization.requireProtectedAdmin;
  app.get('/admin/assistant-settings', admin, (_req, res) => { res.set('Cache-Control', 'no-store'); try { res.json(settings.status()); } catch { res.status(500).json({ detail: 'Unable to read settings.' }); } });
  app.post('/admin/assistant-settings', admin, (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!req.is('application/json')) return res.status(415).json({ detail: 'JSON is required.' });
    if (!publicBaseUrl || req.get('origin') !== publicBaseUrl || req.get('sec-fetch-site') !== 'same-origin') return res.status(403).json({ detail: 'Same-origin request required.' });
    try { return res.json(settings.save(req.body)); } catch (error) { return res.status(400).json({ detail: error.message }); }
  });
}
module.exports = { createAssistantSettings, registerAssistantSettingsRoutes };
