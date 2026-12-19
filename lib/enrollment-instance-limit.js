const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Locks are deliberately retained if the result of a create is uncertain.
function createEnrollmentInstanceLimit({ dataPath, PaaShupClient, hostIdQuery, labelMapFromContainer, templateLabelValue }) {
  function limit(config) {
    if (config.enrollment_instance_limit === undefined || config.enrollment_instance_limit === null || config.enrollment_instance_limit === '') return null;
    const value = Number(config.enrollment_instance_limit);
    if (!Number.isSafeInteger(value) || value < 0) throw Object.assign(new Error('Invalid instance limit for this profile.'), { status: 503 });
    return value;
  }
  async function count(config, template) {
    if (!config.netbox || !config.token || !template) throw Object.assign(new Error('Instance inventory is unavailable.'), { status: 503 });
    const client = new PaaShupClient(config);
    const hosts = await hostIdQuery(client, config.tag);
    if (hosts.host_id === '__none__') throw Object.assign(new Error('Instance inventory is unavailable.'), { status: 503 });
    let next = '/api/plugins/docker/containers/';
    let query = { limit: 1000, ...hosts };
    let containers = [];
    const seen = new Set();
    while (next) {
      if (seen.has(next)) throw new Error('Instance inventory pagination is invalid.');
      seen.add(next);
      const { payload } = await client.request('GET', next, { query });
      if (Array.isArray(payload)) { containers = containers.concat(payload); break; }
      if (!payload || !Array.isArray(payload.results)) throw new Error('Instance inventory is invalid.');
      containers = containers.concat(payload.results);
      next = payload.next || '';
      query = {};
    }
    return containers.filter(container => {
      const labels = labelMapFromContainer(container);
      const name = templateLabelValue(labels, 'name') || templateLabelValue(labels, 'template');
      return String(name || '').trim().toLowerCase() === String(template).trim().toLowerCase();
    }).length;
  }
  function acquire(config, profile, template) {
    if (limit(config) === null) return null;
    if (!profile || !template) throw Object.assign(new Error('Profile and enrollment are required for instance limits.'), { status: 503 });
    const root = path.join(dataPath, 'enrollment-instance-locks');
    const key = crypto.createHash('sha256').update(JSON.stringify([String(profile).trim().toLowerCase(), String(template).trim().toLowerCase()])).digest('hex');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const lock = path.join(root, key);
    try { fs.mkdirSync(lock, { mode: 0o700 }); }
    catch (error) {
      if (error.code === 'EEXIST') throw Object.assign(new Error('Another instance creation for this enrollment is in progress.'), { status: 409 });
      throw error;
    }
    let released = false;
    return () => { if (!released) { fs.rmdirSync(lock); released = true; } };
  }
  return { limit, count, acquire };
}
module.exports = { createEnrollmentInstanceLimit };
