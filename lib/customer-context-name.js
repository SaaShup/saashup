const crypto = require('node:crypto');

// Match the template catalog's scope convention while retaining a distinct prefix.
function customerContextName(config = {}) {
  const profile = String(config.profile || config.config_profile || '').trim();
  const netbox = String(config.netbox || '').trim().replace(/\/+$/, '').toLowerCase();
  const tag = String(config.tag || '').trim();
  const id = crypto.createHash('sha1').update(`${profile}\n${netbox}\n${tag}`).digest('hex').slice(0, 12);
  const label = profile.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'default';
  return `saashup-customer-data-${label}-${id}`;
}
module.exports = { customerContextName };
