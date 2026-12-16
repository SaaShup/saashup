const fs = require('node:fs');
const path = require('node:path');
const { parseProfiles } = require('./state');
const { customerContextName } = require('./customer-context-name');
const { contextName: brandingContextName } = require('./branding-store');

// Only the locator is local; customer, branding and billing records stay in PaaShup.
function createSharedStorage({ dataPath, readState, selectedProfileConfig, PaaShupClient }) {
  const file = path.join(dataPath, 'shared-storage-scope.json');
  let initializationError;
  let initializing;
  const normalize = value => String(value || '').trim().replace(/\/+$/, '').toLowerCase();
  const scopeFor = config => ({ profile: String(config.profile || config.config_profile || ''), netbox: String(config.netbox || '').trim().replace(/\/+$/, ''), tag: String(config.tag || '') });
  function readScope() {
    if (!fs.existsSync(file)) return null;
    const scope = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (scope.version !== 1 || typeof scope.profile !== 'string' || !scope.netbox || typeof scope.tag !== 'string') throw new Error('Invalid shared storage scope.');
    return scope;
  }
  function pin(config) {
    if (!config.netbox || !config.token) return null;
    const scope = { version: 1, ...scopeFor(config) };
    fs.mkdirSync(dataPath, { recursive: true, mode: 0o700 });
    try { fs.writeFileSync(file, JSON.stringify(scope), { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    return readScope();
  }
  function resolve() {
    if (initializing) throw new Error('Shared storage discovery is still in progress.');
    if (initializationError) throw initializationError;
    const scope = readScope() || pin(selectedProfileConfig({}));
    if (!scope) return {};
    const profiles = parseProfiles(readState().config?.profiles);
    if (scope.profile && !profiles[scope.profile] && Object.keys(profiles).length) throw new Error('The shared storage profile is missing; restore it to access shared data.');
    const config = selectedProfileConfig({ profile: scope.profile, config_profile: scope.profile });
    if (!config.token || normalize(config.netbox) !== normalize(scope.netbox)) throw new Error('The shared storage PaaShup connection changed; restore it to access shared data.');
    return { ...config, profile: scope.profile, config_profile: scope.profile, netbox: scope.netbox, tag: scope.tag };
  }
  async function discover() {
    if (readScope()) return;
    const profiles = parseProfiles(readState().config?.profiles);
    const selected = selectedProfileConfig({});
    if (!selected.netbox || !selected.token) return;
    const candidates = Object.keys(profiles).map(profile => selectedProfileConfig({ profile, config_profile: profile })).filter(config => config.netbox && config.token);
    if (!candidates.length) candidates.push(selected);
    const byConnection = new Map();
    const found = new Map();
    for (const config of candidates) {
      const connection = `${normalize(config.netbox)}\n${config.token}\n${config.proxy || ''}`;
      if (!byConnection.has(connection)) byConnection.set(connection, await new PaaShupClient(config).list('/api/extras/config-contexts/', { q: 'saashup-', limit: 1000 }));
      const contexts = byConnection.get(connection);
      const customer = customerContextName(config);
      const branding = brandingContextName(config);
      const billingPrefix = customer.replace(/^saashup-customer-data-/, 'saashup-billing-') + '-';
      const label = String(config.profile || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'default';
      const historicalName = new RegExp(`^saashup-(?:customer-data|branding)-${label}-[a-f0-9]{12}$|^saashup-billing-${label}-[a-f0-9]{12}-\\d{4}-(?:0[1-9]|1[0-2])$`);
      const belongsToCurrentScope = name => name === customer || name === branding || (name.startsWith(billingPrefix) && /^\d{4}-(0[1-9]|1[0-2])$/.test(name.slice(billingPrefix.length)));
      if (contexts.some(context => historicalName.test(String(context.name || '')) && !belongsToCurrentScope(String(context.name || '')))) {
        throw new Error('Shared data has an older or conflicting profile scope; restore the shared storage locator or reconcile the PaaShup contexts.');
      }
      if (contexts.some(context => context.name === customer || context.name === branding || (String(context.name || '').startsWith(billingPrefix) && /^\d{4}-(0[1-9]|1[0-2])$/.test(context.name.slice(billingPrefix.length))))) {
        found.set(JSON.stringify(scopeFor(config)), config);
      }
      if (contexts.some(context => context.name === 'saashup-customer-data') && normalize(config.netbox) === normalize(selected.netbox) && config.profile === selected.profile) found.set(JSON.stringify(scopeFor(config)), config);
    }
    if (found.size > 1) throw new Error('Shared data exists under multiple profile scopes; reconcile the PaaShup contexts before starting.');
    pin(found.values().next().value || selected);
  }
  async function initialize() {
    if (initializing) return initializing;
    initializing = (async () => {
      try { await discover(); initializationError = undefined; }
      catch (error) { initializationError = error; throw error; }
    })();
    try { await initializing; } finally { initializing = undefined; }
  }
  return { resolve, initialize, readScope, pendingError: () => initializationError, isInitializing: () => !!initializing };
}
module.exports = { createSharedStorage };
