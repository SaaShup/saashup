const { createPaymentGuard } = require('../../lib/payment-guard');
const identity = { issuer: 'https://id.test', subject: 'buyer', email: 'buyer@example.test' };

function store() {
  const state = { users: {}, stripe_customers: {} };
  return { state, update: async mutate => mutate(state) };
}

test('stores the operation in customer data and blocks the same buyer until released', async () => {
  const customerStore = store();
  const first = createPaymentGuard(customerStore);
  const second = createPaymentGuard(customerStore);
  const release = await first.acquire(identity, 'create-instance');
  expect(customerStore.state.payment_locks[first.identityKey(identity)]).toMatchObject({ purpose: 'create-instance' });
  await expect(second.acquire({ ...identity, email: 'changed@example.test' }, 'remove-card')).rejects.toMatchObject({ status: 409 });
  await release();
  await release();
  const next = await second.acquire(identity, 'remove-card');
  await next();
});

test('requires a stable identity and isolates different buyers', async () => {
  const guard = createPaymentGuard(store());
  await expect(guard.acquire({ issuer: 'issuer' }, 'remove-card')).rejects.toMatchObject({ status: 403 });
  const release = await guard.acquire(identity, 'remove-card');
  const other = await guard.acquire({ ...identity, subject: 'other' }, 'create-instance');
  await release();
  await other();
});

test('does not release a lock that has been replaced', async () => {
  const customerStore = store();
  const guard = createPaymentGuard(customerStore);
  const release = await guard.acquire(identity, 'remove-card');
  customerStore.state.payment_locks[guard.identityKey(identity)].token = 'another-operation';
  await expect(release()).rejects.toThrow('lock has changed');
});

test('global billing excludes buyer operations across guard instances', async () => {
  const shared = store();
  const guard = createPaymentGuard(shared);
  const buyer = await guard.acquire(identity, 'create-instance');
  await expect(createPaymentGuard(shared).acquireGlobal('monthly-invoices')).rejects.toMatchObject({ status: 409 });
  await buyer();
  const monthly = await guard.acquireGlobal('monthly-invoices');
  await expect(createPaymentGuard(shared).acquire(identity, 'remove-card')).rejects.toMatchObject({ status: 409 });
  await monthly();
  const next = await guard.acquire(identity, 'remove-card');
  await next();
});

test('global release is idempotent and refuses to release a replacement lock', async () => {
  const shared = store();
  const guard = createPaymentGuard(shared);
  const release = await guard.acquireGlobal('monthly-invoices');
  await expect(guard.acquireGlobal('pay-now')).rejects.toMatchObject({ status: 409 });
  shared.state.payment_global_lock.token = 'replacement';
  await expect(release()).rejects.toThrow('lock has changed');
  expect(shared.state.payment_global_lock.token).toBe('replacement');
  delete shared.state.payment_global_lock;
  const next = await guard.acquireGlobal('pay-now');
  await next();
  await next();
  expect(shared.state.payment_global_lock).toBeUndefined();
});
