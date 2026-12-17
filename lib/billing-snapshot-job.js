const crypto = require('node:crypto');
async function strictList(client, endpoint, query = {}) {
  const items = []; const visited = new Set(); let next = endpoint; let params = { limit: 1000, ...query };
  while (next) {
    if (visited.has(next)) throw new Error('Billing inventory pagination loop.');
    visited.add(next);
    const { payload } = await client.request('GET', next, { query: params });
    if (Array.isArray(payload)) { items.push(...payload); break; }
    if (!Array.isArray(payload?.results)) throw new Error('Incomplete billing inventory.');
    items.push(...payload.results); next = payload.next || ''; params = {};
  }
  return items;
}
function createBillingSnapshotJob({ readState, parseProfiles, selectedProfileConfig, PaaShupClient, hostMatchesTag, labelMapFromContainer, templateLabelValue, containerEnvValue, ownerEnvVarName, templateEntriesFromConfigContext, templateCatalogScope, store, now = () => new Date() }) {
  async function collect() {
    const state = readState();
    const profiles = Object.entries(parseProfiles(state.config?.profiles)).filter(([, profile]) => profile.payment_required === true);
    if (!profiles.length) return null;
    const candidates = new Map();
    for (const [profile] of profiles) {
      const config = selectedProfileConfig({ profile, config_profile: profile });
      if (!config.netbox || !config.token) throw new Error(`Billing inventory is unavailable for profile ${profile}.`);
      const client = new PaaShupClient(config);
      const contexts = await strictList(client, '/api/extras/config-contexts/');
      const templates = contexts.filter(c => c.is_active !== false).flatMap(c => templateEntriesFromConfigContext(c, profile, templateCatalogScope(profile, config), state));
      const byName = new Map(templates.map(e => [e.name.toLowerCase(), e]));
      let hostQuery = {};
      if (config.tag) {
        const hosts = (await strictList(client, '/api/plugins/docker/hosts/')).filter(h => hostMatchesTag(h, config.tag));
        if (!hosts.length) continue;
        hostQuery = { host_id: hosts.map(h => h.id) };
      }
      const containers = await strictList(client, '/api/plugins/docker/containers/', hostQuery);
      for (const container of containers) {
        const labels = labelMapFromContainer(container);
        const templateName = String(templateLabelValue(labels, 'name') || templateLabelValue(labels, 'template') || '').trim();
        if (!templateName) continue;
        const id = String(container.id || '');
        if (!id) throw new Error('A billing instance has no stable ID.');
        const base = String(config.netbox).trim().replace(/\/+$/, '').toLowerCase();
        const key = crypto.createHash('sha256').update(`${base}\n${id}`).digest('hex');
        const candidate = candidates.get(key) || { matches: [], templateName };
        const entry = byName.get(templateName.toLowerCase());
        if (entry && (!entry.template.config_profile || entry.template.config_profile === profile)) {
          const ownerKey = templateLabelValue(labels, 'owner_env_var') || ownerEnvVarName(config);
          const owner = String(templateLabelValue(labels, 'owner') || templateLabelValue(labels, 'creator') || labels.owner || labels.creator || containerEnvValue(container, ownerKey) || '').trim().toLowerCase();
          const price = entry.template.monthly_price_cents;
          if (!owner || !Number.isSafeInteger(price) || price < 0) throw new Error(`Billing owner or price is missing for template ${templateName}.`);
          candidate.matches.push({ instance_id: key, owner, profile, template: entry.name, monthly_price_cents: price });
        }
        candidates.set(key, candidate);
      }
    }
    const records = [];
    for (const candidate of candidates.values()) {
      if (candidate.matches.length !== 1) throw new Error(`Billing profile or template is ambiguous for ${candidate.templateName}.`);
      records.push(candidate.matches[0]);
    }
    return records.sort((a, b) => a.instance_id.localeCompare(b.instance_id));
  }
  async function run() {
    const profiles = parseProfiles(readState().config?.profiles);
    if (!Object.values(profiles).some(profile => profile.payment_required === true)) return false;
    const started = now(); const date = started.toISOString().slice(0, 10);
    const existing = await store.read(date.slice(0, 7));
    if (existing[date]) return false;
    const records = await collect();
    if (records === null) return false;
    const sampledAt = now().toISOString();
    if (sampledAt.slice(0, 10) !== date) throw new Error('Billing scan crossed a UTC day boundary; retry.');
    return store.save({ date, sampled_at: sampledAt, instance_policy: 'owned', records });
  }
  async function recordCreation(owner, containerId, config) {
    const email = String(owner || '').trim().toLowerCase();
    if (!email || !containerId || !config.netbox) throw new Error('Billing creation identity is missing.');
    const key = crypto.createHash('sha256').update(`${String(config.netbox).trim().replace(/\/+$/, '').toLowerCase()}\n${containerId}`).digest('hex');
    let records;
    for (let attempt = 0; attempt < 10; attempt++) {
      records = (await collect() || []).filter(record => record.owner === email);
      if (records.some(record => record.instance_id === key)) break;
      if (attempt < 9) await new Promise(resolve => setTimeout(resolve, 500));
    }
    if (!records.some(record => record.instance_id === key)) throw new Error('Created instance is not visible in billing inventory.');
    const sampled_at = now().toISOString();
    await store.saveEvent({ sampled_at, instance_policy: 'owned', records });
  }
  return { collect, run, recordCreation };
}
module.exports = { createBillingSnapshotJob, strictList };
