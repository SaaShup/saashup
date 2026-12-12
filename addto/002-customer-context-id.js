const { isDeepStrictEqual } = require('node:util');
const { customerContextName } = require('../lib/customer-context-name');

async function addCustomerContextId({ client, config }) {
  const name = customerContextName(config);
  const all = await client.list('/api/extras/config-contexts/', { q: 'saashup-customer-data', limit: 1000 });
  const legacy = all.filter(context => context.name === 'saashup-customer-data');
  const scoped = all.filter(context => context.name === name);
  if (legacy.length > 1 || scoped.length > 1 || (legacy.length && scoped.length)) throw new Error('Conflicting customer contexts; resolve before assigning an ID.');
  if (!legacy.length) return scoped.length ? 'already-present' : 'no-context';
  const old = legacy[0];
  if (!old.id || old.data?.saashup_customer_data_version !== 1) throw new Error('Invalid legacy customer context.');
  await client.request('PATCH', `/api/extras/config-contexts/${old.id}/`, { body: { name } });
  const after = await client.list('/api/extras/config-contexts/', { q: 'saashup-customer-data', limit: 1000 });
  const matches = after.filter(context => context.name === name);
  if (matches.length !== 1 || matches[0].id !== old.id || !isDeepStrictEqual(matches[0].data, old.data)) throw new Error('Customer context rename could not be verified.');
  return 'renamed';
}
module.exports = { addCustomerContextId };
