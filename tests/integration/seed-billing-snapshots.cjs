// Run only inside the freshly reset integration container, before test usage.
const fs = require('node:fs');
const { createBillingSnapshotStore } = require(`${process.cwd()}/lib/billing-snapshot-store`);
const { PaaShupClient } = require(`${process.cwd()}/lib/paashup`);

async function seed(store, now = new Date()) {
  const date = now.toISOString().slice(0, 10);
  const month = date.slice(0, 7);
  const existing = await store.read(month);
  for (let day = 1; day <= Number(date.slice(8, 10)); day++) {
    const snapshotDate = `${month}-${String(day).padStart(2, '0')}`;
    if (existing[snapshotDate]) {
      if (existing[snapshotDate].instance_policy !== 'owned') throw new Error(`Billing fixture cannot replace an incompatible snapshot for ${snapshotDate}.`);
      continue;
    }
    await store.save({ date: snapshotDate, sampled_at: `${snapshotDate}T00:00:00.000Z`, instance_policy: 'owned', records: [] });
  }
}

if (require.main === module || process.argv[1] === '-') {
  const scope = JSON.parse(fs.readFileSync('/data/shared-storage-scope.json'));
  const state = JSON.parse(fs.readFileSync('/data/app-state.json'));
  const profiles = typeof state.config.profiles === 'string' ? JSON.parse(state.config.profiles) : state.config.profiles;
  const config = { ...profiles[scope.profile], ...scope };
  const store = createBillingSnapshotStore({ selectedProfileConfig: () => config, PaaShupClient, dataPath: '/data' });
  seed(store).catch(error => { console.error(`Could not prepare billing test fixtures: ${error.message}`); process.exitCode = 1; });
}
module.exports = { seed };
