const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { customerContextName } = require('./customer-context-name');

// A month has its own context so billing history is not overwritten by
// customer-account edits and the context remains bounded over time.
function createBillingSnapshotStore({ selectedProfileConfig, PaaShupClient, dataPath }) {
  const lock = path.join(dataPath, 'billing-snapshot-write.lock');
  function connection(month) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month))) throw new Error('Invalid billing month.');
    const config = selectedProfileConfig({});
    if (!config.netbox || !config.token) throw new Error('Default PaaShup profile is not configured.');
    const scope = customerContextName(config).replace(/^saashup-customer-data-/, '');
    return { client: new PaaShupClient(config), name: `saashup-billing-${scope}-${month}` };
  }
  async function find(client, name) {
    const entries = (await client.list('/api/extras/config-contexts/', { q: name, limit: 1000 })).filter(item => item.name === name);
    if (entries.length > 1) throw new Error('Duplicate billing contexts.');
    const context = entries[0];
    if (context && (!context.id || context.data?.saashup_billing_version !== 1 || !context.data.days || typeof context.data.days !== 'object' || Array.isArray(context.data.days))) throw new Error('Invalid billing context.');
    return context;
  }
  async function read(month) {
    const { client, name } = connection(month);
    return (await find(client, name))?.data?.days || {};
  }
  async function months() {
    const { client, name } = connection('2000-01');
    const prefix = name.slice(0, -7);
    const entries = await client.list('/api/extras/config-contexts/', { q: prefix, limit: 1000 });
    return [...new Set(entries.map(entry => String(entry.name || '')).filter(name => name.startsWith(prefix) && /^\d{4}-(0[1-9]|1[0-2])$/.test(name.slice(prefix.length))).map(name => name.slice(prefix.length)))].sort().reverse();
  }
  async function save(snapshot, { event = false } = {}) {
    const { date, sampled_at: sampledAt, records } = snapshot || {};
    if (!(event ? /^\d{4}-\d{2}-\d{2}T[a-f0-9-]{36}$/.test(String(date)) : /^\d{4}-\d{2}-\d{2}$/.test(String(date))) || !Array.isArray(records) || !Number.isFinite(Date.parse(sampledAt)) || new Date(sampledAt).toISOString().slice(0, 10) !== date.slice(0, 10)) throw new Error('Invalid billing snapshot.');
    fs.mkdirSync(dataPath, { recursive: true });
    let acquired = false;
    for (let i = 0; i < 200; i++) {
      try { fs.mkdirSync(lock, { mode: 0o700 }); acquired = true; break; }
      catch (error) { if (error.code !== 'EEXIST') throw error; await new Promise(resolve => setTimeout(resolve, 50)); }
    }
    if (!acquired) throw new Error('Billing snapshot is busy or requires recovery.');
    let uncertain = false;
    try {
      const { client, name } = connection(date.slice(0, 7));
      const existing = await find(client, name);
      const days = { ...(existing?.data?.days || {}) };
      if (days[date]) {
        if (!isDeepStrictEqual(days[date], snapshot)) throw new Error('A different billing snapshot already exists for this day.');
        return false;
      }
      days[date] = snapshot;
      const body = { name, is_active: false, weight: 1000, data: { saashup_billing_version: 1, days } };
      if (Buffer.byteLength(JSON.stringify(body)) > 10 * 1024 * 1024) throw new Error('Billing context exceeds the PaaShup size limit.');
      uncertain = true;
      if (existing) await client.request('PATCH', `/api/extras/config-contexts/${existing.id}/`, { body });
      else await client.request('POST', '/api/extras/config-contexts/', { body, expected: [200, 201, 202] });
      uncertain = false;
      return true;
    } finally { if (!uncertain) fs.rmdirSync(lock); }
  }
  async function saveEvent(sample) {
    const date = `${sample.sampled_at.slice(0, 10)}T${require("node:crypto").randomUUID()}`;
    return save({ ...sample, date }, { event: true });
  }
  return { read, save, saveEvent, months };
}
module.exports = { createBillingSnapshotStore };
