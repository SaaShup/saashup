const crypto = require('crypto');

// A stable, account-scoped key prevents an email change or a Stripe mode switch
// from linking two unrelated customers. Never use client-supplied identity.
function associationKey(identity, account) {
  return crypto.createHash('sha256').update(JSON.stringify([identity.issuer, identity.subject, account.accountId, account.mode])).digest('hex');
}

function createPaymentCustomers({ stripeSettings, readState, writeState, fetchImpl = globalThis.fetch }) {
  const pending = new Map();
  function context(identity) {
    if (!identity || typeof identity.subject !== 'string' || !identity.subject || typeof identity.issuer !== 'string' || !identity.issuer || !identity.email) {
      const error = new Error('A signed-in account with a verified email is required.'); error.status = 403; throw error;
    }
    const account = stripeSettings.read();
    if (!account.secretKey || !/^acct_[A-Za-z0-9]+$/.test(String(account.accountId || '')) || !['test', 'live'].includes(account.mode)) {
      const error = new Error('Stripe has not been configured.'); error.status = 503; throw error;
    }
    return { account, key: associationKey(identity, account) };
  }
  async function get(identity) {
    const { account, key } = context(identity);
    const entry = (await readState()).stripe_customers?.[key];
    return { linked: Boolean(entry?.customer_id), customer_id: entry?.customer_id || null, mode: account.mode };
  }
  async function ensure(identity) {
    const { account, key } = context(identity);
    const existing = (await readState()).stripe_customers?.[key];
    if (existing?.customer_id) {
      if (existing.email !== identity.email) await writeState((state) => {
        const entry = state.stripe_customers?.[key];
        if (entry) {
          entry.emails = [...new Set([...(entry.emails || []), entry.email, identity.email].filter(Boolean))];
          entry.email = identity.email;
        }
        return state;
      });
      return { linked: true, customer_id: existing.customer_id, mode: account.mode };
    }
    if (pending.has(key)) return pending.get(key);
    const operation = (async () => {
      let response;
      try {
        response = await fetchImpl('https://api.stripe.com/v1/customers', {
          method: 'POST',
          headers: { Authorization: `Bearer ${account.secretKey}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': `saashup-customer-${key}` },
          body: new URLSearchParams({ 'metadata[saashup_identity]': key }).toString(),
          signal: AbortSignal.timeout(10000),
        });
      } catch {
        const error = new Error('Unable to connect to Stripe.'); error.status = 502; throw error;
      }
      if (!response.ok) {
        const error = new Error('Stripe could not create the customer.'); error.status = 502; throw error;
      }
      let customer;
      try { customer = await response.json(); } catch { customer = {}; }
      if (!/^cus_[A-Za-z0-9]+$/.test(String(customer.id || '')) || customer.livemode !== (account.mode === 'live')) {
        const error = new Error('Stripe returned an invalid customer.'); error.status = 502; throw error;
      }
      await writeState((state) => {
        state.stripe_customers ||= {};
        state.stripe_customers[key] = { customer_id: customer.id, account_id: account.accountId, mode: account.mode, email: identity.email };
        return state;
      });
      return { linked: true, customer_id: customer.id, mode: account.mode };
    })();
    pending.set(key, operation);
    try { return await operation; } finally { pending.delete(key); }
  }
  return { get, ensure };
}

function registerPaymentCustomerRoutes(app, { authorization, stripeSettings, readState, writeState, fetchImpl }) {
  const customers = createPaymentCustomers({ stripeSettings, readState, writeState, fetchImpl });
  function identity(req, res, next) {
    if (!req.paymentIdentity) return res.status(403).json({ detail: 'Sign in with a verified email to set up payments.' });
    next();
  }
  app.get('/payment/customer', authorization.requireProtectedLogin, identity, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(await customers.get(req.paymentIdentity)); }
    catch (error) { res.status(error.status || 500).json({ detail: error.status ? error.message : 'Unable to load payment account.' }); }
  });
  app.post('/payment/customer', authorization.requireProtectedLogin, identity, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!req.is('application/json')) return res.status(415).json({ detail: 'JSON is required.' });
    const origin = req.get('origin');
    if (origin) {
      try { if (new URL(origin).host !== req.get('host')) return res.status(403).json({ detail: 'Invalid request origin.' }); }
      catch { return res.status(403).json({ detail: 'Invalid request origin.' }); }
    }
    try { res.json(await customers.ensure(req.paymentIdentity)); }
    catch (error) { res.status(error.status || 500).json({ detail: error.status ? error.message : 'Unable to set up payment account.' }); }
  });
  return customers;
}

module.exports = { associationKey, createPaymentCustomers, registerPaymentCustomerRoutes };
