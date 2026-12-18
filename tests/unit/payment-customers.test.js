const express = require('express');
const request = require('supertest');
const { createPaymentCustomers, registerPaymentCustomerRoutes } = require('../../api/payment-customers');

function fixture() {
  let state = {};
  let account = { secretKey: 'sk_test_dummy', accountId: 'acct_123', mode: 'test' };
  const calls = [];
  const deps = {
    stripeSettings: { read: () => account },
    readState: () => state,
    writeState: (mutator) => { state = mutator(state); },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return { ok: true, json: async () => ({ id: `cus_${calls.length}`, livemode: account.mode === 'live' }) };
    },
  };
  return { deps, calls, state: () => state, setAccount: (value) => { account = value; } };
}
const identity = { issuer: 'https://id.example/realm', subject: 'stable-user', email: 'buyer@example.test' };

describe('buyer Stripe association', () => {
  test('associates once per identity, Stripe account and mode', async () => {
    const f = fixture();
    const customers = createPaymentCustomers(f.deps);
    expect((await customers.get(identity)).linked).toBe(false);
    const [first, concurrent] = await Promise.all([customers.ensure(identity), customers.ensure(identity)]);
    expect(first).toEqual({ linked: true, customer_id: 'cus_1', mode: 'test' });
    expect(concurrent).toEqual(first);
    expect(f.calls).toHaveLength(1);
    expect(await customers.ensure({ ...identity, email: 'new@example.test' })).toEqual(first);
    expect(await customers.ensure({ ...identity, email: 'new@example.test' })).toEqual(first);
    expect(Object.values(f.state().stripe_customers)[0].emails).toEqual(['buyer@example.test', 'new@example.test']);
    expect(f.calls[0].options.headers['Idempotency-Key']).toMatch(/^saashup-customer-[a-f0-9]{64}$/);
    expect(f.calls[0].options.body).not.toContain('buyer@example.test');
    f.setAccount({ secretKey: 'sk_live_dummy', accountId: 'acct_123', mode: 'live' });
    expect((await customers.get(identity)).linked).toBe(false);
    expect((await customers.ensure(identity)).customer_id).toBe('cus_2');
    f.setAccount({ secretKey: 'sk_test_dummy', accountId: 'acct_other', mode: 'test' });
    expect((await customers.get(identity)).linked).toBe(false);
    expect(Object.keys(f.state().stripe_customers)).toHaveLength(2);
  });
  test('does not save failed or invalid Stripe responses', async () => {
    const f = fixture();
    const customers = createPaymentCustomers({ ...f.deps, fetchImpl: async () => ({ ok: false }) });
    await expect(customers.ensure(identity)).rejects.toThrow('Stripe could not create');
    expect(f.state().stripe_customers).toBeUndefined();
    const bad = createPaymentCustomers({ ...f.deps, fetchImpl: async () => ({ ok: true, json: async () => ({ id: 'cus_bad', livemode: true }) }) });
    await expect(bad.ensure(identity)).rejects.toThrow('invalid customer');
    expect(f.state().stripe_customers).toBeUndefined();
    await expect(customers.ensure({ ...identity, subject: '' })).rejects.toThrow('verified email');
  });
  test('retries a failed customer creation without retaining the in-flight request', async () => {
    const f = fixture(); let attempts = 0;
    const customers = createPaymentCustomers({ ...f.deps, fetchImpl: async () => {
      attempts++;
      if (attempts === 1) throw new Error('network');
      if (attempts === 2) return { ok: true, json: async () => { throw new Error('invalid JSON'); } };
      return { ok: true, json: async () => ({ id: 'cus_retry', livemode: false }) };
    } });
    await expect(customers.ensure(identity)).rejects.toThrow('Unable to connect');
    await expect(customers.ensure(identity)).rejects.toThrow('invalid customer');
    expect(await customers.ensure(identity)).toEqual({ linked: true, customer_id: 'cus_retry', mode: 'test' });
    expect(attempts).toBe(3);
    f.setAccount({ secretKey: 'key', accountId: 'invalid', mode: 'test' });
    await expect(customers.get(identity)).rejects.toThrow('not been configured');
    f.setAccount({ secretKey: 'key', accountId: 'acct_123', mode: 'invalid' });
    await expect(customers.get(identity)).rejects.toThrow('not been configured');
    f.setAccount({ accountId: 'acct_123', mode: 'test' });
    await expect(customers.get(identity)).rejects.toThrow('not been configured');
    f.setAccount({ secretKey: 'key', mode: 'test' });
    await expect(customers.get(identity)).rejects.toThrow('not been configured');
  });
  test('does not recreate a removed customer association during an email update', async () => {
    const account = { secretKey: 'key', accountId: 'acct_123', mode: 'test' };
    const { associationKey } = require('../../api/payment-customers');
    const key = associationKey(identity, account);
    const original = { stripe_customers: { [key]: { customer_id: 'cus_1', email: identity.email } } };
    let updated;
    const customers = createPaymentCustomers({ stripeSettings: { read: () => account }, readState: () => original, writeState: fn => { updated = fn({ stripe_customers: {} }); }, fetchImpl: vi.fn() });
    expect(await customers.ensure({ ...identity, email: 'new@example.test' })).toMatchObject({ customer_id: 'cus_1' });
    expect(updated.stripe_customers).toEqual({});
  });
  test('concurrent failed Stripe requests share one attempt and a retry keeps the same idempotency key', async () => {
    const f = fixture();
    const keys = [];
    const customers = createPaymentCustomers({ ...f.deps, fetchImpl: async (_url, options) => {
      keys.push(options.headers['Idempotency-Key']);
      if (keys.length === 1) return { ok: false };
      return { ok: true, json: async () => ({ id: 'cus_retry', livemode: false }) };
    } });
    const outcomes = await Promise.allSettled([customers.ensure(identity), customers.ensure(identity)]);
    expect(outcomes.map(outcome => outcome.status)).toEqual(['rejected', 'rejected']);
    expect(keys).toHaveLength(1);
    expect(f.state().stripe_customers).toBeUndefined();
    expect((await customers.ensure(identity)).customer_id).toBe('cus_retry');
    expect(keys).toEqual([keys[0], keys[0]]);
  });
  test('customer association rejects incomplete trusted identities', async () => {
    const customers = createPaymentCustomers(fixture().deps);
    for (const invalid of [null, { ...identity, issuer: '' }, { ...identity, issuer: 123 }, { ...identity, subject: 123 }, { ...identity, email: '' }]) {
      await expect(customers.ensure(invalid)).rejects.toMatchObject({ status: 403 });
    }
  });
  test('updating the buyer email preserves unique historical addresses for instance checks', async () => {
    const f = fixture();
    const customers = createPaymentCustomers(f.deps);
    await customers.ensure(identity);
    await customers.ensure({ ...identity, email: 'new@example.test' });
    await customers.ensure({ ...identity, email: 'buyer@example.test' });
    const entry = Object.values(f.state().stripe_customers)[0];
    expect(entry.email).toBe('buyer@example.test');
    expect(entry.emails).toEqual(['buyer@example.test', 'new@example.test']);
    expect(f.calls).toHaveLength(1);
  });
  test('customer routes validate input and do not expose storage errors', async () => {
    const f = fixture(); const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.paymentIdentity = identity; next(); });
    registerPaymentCustomerRoutes(app, { ...f.deps, readState: () => { throw new Error('internal storage details'); }, authorization: { requireProtectedLogin: (_req, _res, next) => next() } });
    const read = await request(app).get('/payment/customer').expect(500);
    expect(read.body.detail).toBe('Unable to load payment account.');
    await request(app).post('/payment/customer').type('text').send('invalid').expect(415);
    await request(app).post('/payment/customer').set('Origin', 'invalid').send({}).expect(403);
    const write = await request(app).post('/payment/customer').send({}).expect(500);
    expect(write.body.detail).toBe('Unable to set up payment account.');
  });
  test('customer routes report an unconfigured Stripe account without creating a customer', async () => {
    const f = fixture(); f.setAccount({});
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.paymentIdentity = identity; next(); });
    registerPaymentCustomerRoutes(app, { ...f.deps, authorization: { requireProtectedLogin: (_req, _res, next) => next() } });
    for (const result of [await request(app).get('/payment/customer').expect(503), await request(app).post('/payment/customer').send({}).expect(503)]) {
      expect(result.body.detail).toBe('Stripe has not been configured.');
      expect(result.headers['cache-control']).toBe('no-store');
    }
    expect(f.calls).toEqual([]);
  });
  test('requires a trusted login and ignores identity supplied in the request', async () => {
    const f = fixture();
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { if (req.get('x-user') === 'trusted') req.paymentIdentity = identity; next(); });
    const authorization = { requireProtectedLogin: (req, res, next) => req.get('x-user') ? next() : res.sendStatus(401) };
    registerPaymentCustomerRoutes(app, { ...f.deps, authorization });
    await request(app).post('/payment/customer').send({ subject: 'forged' }).expect(401);
    await request(app).post('/payment/customer').set('x-user', 'unverified').send({ subject: 'forged' }).expect(403);
    await request(app).post('/payment/customer').set('x-user', 'trusted').set('Origin', 'https://attacker.example').send({}).expect(403);
    const result = await request(app).post('/payment/customer').set('x-user', 'trusted').send({ subject: 'forged' }).expect(200);
    expect(result.body.customer_id).toBe('cus_1');
    const read = await request(app).get('/payment/customer').set('x-user', 'trusted').expect(200);
    expect(read.body).toEqual(result.body);
    expect(read.headers['cache-control']).toBe('no-store');
  });
});

test('OIDC userinfo supplies the trusted identity only for a verified email', async () => {
  const { createOidcAuth, setOidcFetchForTests } = require('../../lib/oidc');
  let verified = true;
  setOidcFetchForTests(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/.well-known/openid-configuration')) return new Response(JSON.stringify({ authorization_endpoint: 'https://identity.test/auth', token_endpoint: 'https://identity.test/token', userinfo_endpoint: 'https://identity.test/userinfo' }), { status: 200 });
    if (path === '/token') return new Response(JSON.stringify({ access_token: 'access' }), { status: 200 });
    return new Response(JSON.stringify({ sub: 'stable-id', email: 'Buyer@Example.test', email_verified: verified }), { status: 200 });
  });
  try {
    const auth = createOidcAuth({ enabled: true, clientId: 'client', clientSecret: 'secret', issuerUrl: 'https://identity.test/realm', redirectUri: 'http://localhost/callback', sessionSecret: 'session' });
    const app = express(); app.use(auth.attachUser);
    app.get('/login', (req, res, next) => auth.login(req, res).catch(next));
    app.get('/callback', auth.callback);
    app.get('/identity', (req, res) => res.json(req.paymentIdentity || {}));
    async function signIn() {
      const login = await request(app).get('/login').expect(302);
      const state = new URL(login.headers.location).searchParams.get('state');
      const callback = await request(app).get('/callback').query({ state, code: 'ok' }).set('Cookie', login.headers['set-cookie']).expect(302);
      return callback.headers['set-cookie'];
    }
    let cookies = await signIn();
    expect((await request(app).get('/identity').set('Cookie', cookies)).body).toEqual({ issuer: 'https://identity.test/realm', subject: 'stable-id', email: 'buyer@example.test' });
    verified = false;
    cookies = await signIn();
    expect((await request(app).get('/identity').set('Cookie', cookies)).body).toEqual({});
  } finally { setOidcFetchForTests(); }
});
