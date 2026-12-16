const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

// The addto directory is temporary and can be removed in a later release.
async function runStartupMigrations({ appPath, dataPath, readState, writeState, customerStore, brandingStore, selectedProfileConfig, PaaShupClient, log = console }) {
  const migrationFile = path.join(appPath, 'addto', '001-customer-context.js');
  if (!fs.existsSync(migrationFile)) return 'not-installed';
  const markerDir = path.join(dataPath, 'migrations');
  const marker = path.join(markerDir, '001-customer-context.done');
  const alreadyApplied = fs.existsSync(marker);
  const state = readState();
  const hasData = Object.keys(state.users || {}).length || Object.keys(state.stripe_customers || {}).length;
  if (!alreadyApplied && hasData) {
    const config = selectedProfileConfig({});
    if (!config.netbox || !config.token) throw new Error('The default profile needs a PaaShup URL and token for customer migration.');
    const { migrateCustomerContext } = require(migrationFile);
    await migrateCustomerContext({ client: new PaaShupClient(config), state });
  }
  if (!alreadyApplied) {
    fs.mkdirSync(markerDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(marker, 'completed\n', { mode: 0o600, flag: 'wx' });
    log.info?.('Customer context migration completed.');
  }
  if (hasData && customerStore && writeState) {
    const remote = await customerStore.read();
    if (!isDeepStrictEqual(remote.users || {}, state.users || {}) || !isDeepStrictEqual(remote.stripe_customers || {}, state.stripe_customers || {})) {
      throw new Error('Local customer records differ from the PaaShup copy; reconcile them before startup.');
    }
    writeState(current => { delete current.users; delete current.stripe_customers; return current; });
    log.info?.('Verified local customer records removed.');
  }
  const idMigration = path.join(appPath, 'addto', '002-customer-context-id.js');
  const idMarker = path.join(markerDir, '002-customer-context-id.done');
  if (fs.existsSync(idMigration) && !fs.existsSync(idMarker) && selectedProfileConfig && PaaShupClient) {
    const config = selectedProfileConfig({});
    if (config.netbox && config.token) {
      const { addCustomerContextId } = require(idMigration);
      await addCustomerContextId({ client: new PaaShupClient(config), config });
      fs.mkdirSync(markerDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(idMarker, 'completed\n', { mode: 0o600, flag: 'wx' });
      log.info?.('Customer context ID migration completed.');
    }
  }
  const brandingMigration = path.join(appPath, 'addto', '003-branding-context.js');
  const brandingMarker = path.join(markerDir, '003-branding-context.done');
  if (brandingStore && fs.existsSync(brandingMigration) && !fs.existsSync(brandingMarker)) {
    const current = readState();
    if (Object.keys(current.brandings || {}).length || current.error_page_branding) {
      const { migrateBranding } = require(brandingMigration);
      await migrateBranding({ store: brandingStore, state: current, dataPath, writeState });
    }
    fs.mkdirSync(markerDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(brandingMarker, 'completed\n', { mode: 0o600, flag: 'wx' });
    log.info?.('Branding context migration completed.');
  }
  return alreadyApplied ? 'already-applied' : 'applied';
}
module.exports = { runStartupMigrations };
