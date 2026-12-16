// One-time copy of legacy customer data. The application must be switched to
// the context before the local records can safely be removed.
const { isDeepStrictEqual } = require('node:util');

const CONTEXT_NAME = 'saashup-customer-data';
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};

async function migrateCustomerContext({ client, state }) {
  const users = object(state.users);
  const stripeCustomers = object(state.stripe_customers);
  const data = { saashup_customer_data_version: 1, users, stripe_customers: stripeCustomers };
  const find = async () => (await client.list('/api/extras/config-contexts/', { q: CONTEXT_NAME, limit: 1000 }))
    .filter(context => context.name === CONTEXT_NAME);
  let matches = await find();
  if (matches.length > 1) throw new Error('Duplicate customer contexts; resolve them before migration.');
  if (matches.length) {
    if (!isDeepStrictEqual(matches[0].data, data)) throw new Error('Customer context differs from local data; refusing to overwrite it.');
    return { status: 'already-present' };
  }
  await client.request('POST', '/api/extras/config-contexts/', {
    body: { name: CONTEXT_NAME, weight: 1000, is_active: false, data }, expected: [200, 201, 202],
  });
  matches = await find();
  if (matches.length !== 1 || !isDeepStrictEqual(matches[0].data, data)) {
    throw new Error('Could not verify the customer context after copying; local data was retained.');
  }
  return { status: 'copied' };
}

module.exports = { CONTEXT_NAME, migrateCustomerContext };
