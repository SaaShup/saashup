const fs = require('node:fs');
const path = require('node:path');
const { customerContextName } = require('./customer-context-name');
const LEGACY_NAME = 'saashup-customer-data';
const plain = x => x && typeof x === 'object' && !Array.isArray(x) ? x : {};

function createCustomerStore({ selectedProfileConfig, PaaShupClient, dataPath }) {
  const lock = path.join(dataPath, 'customer-context-write.lock');
  function connection() {
    const config = selectedProfileConfig({});
    if (!config.netbox || !config.token) throw Object.assign(new Error('Default PaaShup profile is not configured.'), { status: 503 });
    return { api: new PaaShupClient(config), name: customerContextName(config) };
  }
  async function find(api, name) {
    const contexts = (await api.list('/api/extras/config-contexts/', { q: LEGACY_NAME, limit: 1000 })).filter(x => x.name === name || x.name === LEGACY_NAME);
    if (contexts.length > 1) throw new Error('Duplicate customer contexts.');
    const context = contexts[0];
    if (context && (context.data?.saashup_customer_data_version !== 1 || !context.id)) throw new Error('Invalid customer context.');
    return context;
  }
  function content(context) {
    const data = plain(context?.data);
    return { users: plain(data.users), stripe_customers: plain(data.stripe_customers), ...(data.payment_locks ? { payment_locks: plain(data.payment_locks) } : {}), ...(data.payment_global_lock ? { payment_global_lock: plain(data.payment_global_lock) } : {}) };
  }
  async function read() { const { api, name } = connection(); return content(await find(api, name)); }
  async function update(mutator) {
    fs.mkdirSync(dataPath, { recursive: true });
    let acquired = false;
    for (let i = 0; i < 200; i++) {
      try { fs.mkdirSync(lock, { mode: 0o700 }); acquired = true; break; }
      catch (error) { if (error.code !== 'EEXIST') throw error; await new Promise(resolve => setTimeout(resolve, 50)); }
    }
    if (!acquired) throw Object.assign(new Error('Customer data is busy or requires recovery.'), { status: 503 });
    let uncertain = false;
    try {
      const { api, name } = connection();
      const context = await find(api, name);
      const state = content(context);
      const next = mutator(state) || state;
      const body = { name, weight: 1000, is_active: false, data: { saashup_customer_data_version: 1, users: plain(next.users), stripe_customers: plain(next.stripe_customers), ...(next.payment_locks ? { payment_locks: plain(next.payment_locks) } : {}), ...(next.payment_global_lock ? { payment_global_lock: plain(next.payment_global_lock) } : {}) } };
      uncertain = true;
      if (context) await api.request('PATCH', `/api/extras/config-contexts/${context.id}/`, { body });
      else await api.request('POST', '/api/extras/config-contexts/', { body, expected: [200, 201, 202] });
      uncertain = false;
      return next;
    } finally { if (!uncertain) fs.rmdirSync(lock); }
  }
  return { read, update };
}
module.exports = { createCustomerStore };
