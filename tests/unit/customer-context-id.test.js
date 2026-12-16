const { customerContextName } = require('../../lib/customer-context-name');
const { addCustomerContextId } = require('../../addto/002-customer-context-id');

test('adds a deterministic profile-scoped ID to the name', () => {
  const config = { profile: 'Prod', netbox: 'https://paashup.example/', tag: 'app' };
  expect(customerContextName(config)).toMatch(/^saashup-customer-data-prod-[a-f0-9]{12}$/);
  expect(customerContextName(config)).toBe(customerContextName({ ...config, netbox: 'https://paashup.example' }));
  expect(customerContextName(config)).not.toBe(customerContextName({ ...config, tag: 'other' }));
});

test('customer context names remain stable without a configured profile name', () => {
  expect(customerContextName()).toMatch(/^saashup-customer-data-default-[a-f0-9]{12}$/);
  expect(customerContextName({ config_profile: 'Production EU', netbox: 'HTTPS://PAASHUP.EXAMPLE///' }))
    .toBe(customerContextName({ config_profile: 'Production EU', netbox: 'https://paashup.example' }));
  expect(customerContextName({ profile: '!!!' })).toMatch(/^saashup-customer-data-default-[a-f0-9]{12}$/);
});

test('renames the existing context in place and preserves its data', async () => {
  let context = { id: 8, name: 'saashup-customer-data', data: { saashup_customer_data_version: 1, users: { buyer: {} } } };
  const client = { list: async () => [structuredClone(context)], request: async (_method, _url, { body }) => { context.name = body.name; } };
  const config = { profile: 'prod', netbox: 'https://paashup.example', tag: '' };
  expect(await addCustomerContextId({ client, config })).toBe('renamed');
  expect(context.name).toBe(customerContextName(config));
  expect(context.data.users).toEqual({ buyer: {} });
  expect(await addCustomerContextId({ client, config })).toBe('already-present');
});

test('migration refuses conflicting or malformed customer contexts before writing', async () => {
  const config = { profile: 'prod', netbox: 'https://paashup.example' };
  const legacy = { id: 8, name: 'saashup-customer-data', data: { saashup_customer_data_version: 1 } };
  const write = vi.fn();
  for (const contexts of [
    [legacy, { ...legacy, id: 9 }],
    [legacy, { ...legacy, name: customerContextName(config) }],
    [{ ...legacy, data: {} }],
  ]) {
    await expect(addCustomerContextId({ client: { list: async () => contexts, request: write }, config })).rejects.toThrow();
  }
  expect(write).not.toHaveBeenCalled();
});

test('migration reports a failed verification when customer data changes during rename', async () => {
  const config = { profile: 'prod', netbox: 'https://paashup.example' };
  const legacy = { id: 8, name: 'saashup-customer-data', data: { saashup_customer_data_version: 1, users: { buyer: {} } } };
  let reads = 0;
  const client = {
    list: async () => reads++ ? [{ ...legacy, name: customerContextName(config), data: { saashup_customer_data_version: 1, users: {} } }] : [legacy],
    request: vi.fn(),
  };
  await expect(addCustomerContextId({ client, config })).rejects.toThrow('could not be verified');
  expect(client.request).toHaveBeenCalledOnce();
});
