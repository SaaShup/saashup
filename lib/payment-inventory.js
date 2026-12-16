// Payment decisions must not use the normal order listing: it deliberately
// returns an empty list when PaaShup cannot be reached.
function createPaymentInventory({ readState, parseProfiles, selectedProfileConfig, PaaShupClient, labelMapFromContainer, templateLabelValue, containerEnvValue, ownerEnvVarName, isContainerStopped }) {
  function isInfrastructureImage(container) {
    const image = container?.image;
    const name = typeof image === 'string' ? image : image?.name || image?.display || '';
    return /(?:^|\/)saashup\//i.test(String(name).trim());
  }
  async function scan(emails, expectedInstance = "") {
    const expected = String(expectedInstance || "").trim().toLowerCase().split(".")[0];
    const owners = new Set((emails || []).map((value) => String(value || '').trim().toLowerCase()).filter(Boolean));
    if (!owners.size) throw new Error('Cannot verify instance ownership.');
    const profiles = parseProfiles((readState().config || {}).profiles);
    for (const profile of Object.keys(profiles)) {
      const config = selectedProfileConfig({ profile, config_profile: profile });
      if (!config.netbox || !config.token) throw new Error('Cannot check instance inventory for every profile.');
      const client = new PaaShupClient(config);
      let next = '/api/plugins/docker/containers/';
      let query = { limit: 1000 };
      const visited = new Set();
      while (next) {
        if (visited.has(next)) throw new Error('Cannot verify a complete instance inventory.');
        visited.add(next);
        const { payload } = await client.request('GET', next, { query });
        const items = Array.isArray(payload) ? payload : payload && Array.isArray(payload.results) ? payload.results : null;
        if (!items) throw new Error('Cannot verify a complete instance inventory.');
        for (const container of items) {
          const state = String(container?.state?.value || container?.state || '').trim().toLowerCase();
          const status = String(container?.status?.value || container?.status || '').trim().toLowerCase();
          const stopped = (value) => ['stopped', 'exited', 'dead'].includes(value);
          if (expected && (stopped(state) || stopped(status)) && (!state || stopped(state)) && (!status || stopped(status))) continue;
          if (!expected && isInfrastructureImage(container)) continue;
          const labels = labelMapFromContainer(container);
          const ownerKey = templateLabelValue(labels, 'owner_env_var') || ownerEnvVarName(config);
          const owner = String(templateLabelValue(labels, 'owner') || templateLabelValue(labels, 'creator') || labels.owner || labels.creator || containerEnvValue(container, ownerKey) || '').trim().toLowerCase();
          if (expected) {
            const names = [templateLabelValue(labels, 'dns_name'), container?.display, container?.name].map(rawName =>
              String(rawName && typeof rawName === 'object' ? rawName.name || rawName.display || '' : rawName || '').trim().toLowerCase().split('.')[0]
            );
            if (owner && owners.has(owner) && names.includes(expected)) return true;
          } else if (!owner || owners.has(owner)) {
            // Unknown ownership cannot establish that the buyer has no instances.
            return true;
          }
        }
        next = Array.isArray(payload) ? '' : payload.next || '';
        query = {};
      }
    }
    return false;
  }
  return { hasInstances: (emails) => scan(emails), hasObservedInstance: (emails, name) => name ? scan(emails, name) : Promise.resolve(false) };
}
module.exports = { createPaymentInventory };
