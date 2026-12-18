const { associationKey } = require('./payment-customers');

function createBuyerPayments({ customers, stripeSettings, readState, writeState, inventory, paymentGuard, billingObligations, publicBaseUrl, fetchImpl = globalThis.fetch }) {
  const pending = new Map();
  const fail = (message, status = 400) => Object.assign(new Error(message), { status });
  async function context(identity) {
    const association = await customers.get(identity);
    if (!association.linked) throw fail('Set up your payment account first.', 409);
    const account = stripeSettings.read();
    return { customer: association.customer_id, account, key: associationKey(identity, account) };
  }
  async function stripe(account, method, path, values) {
    let url = `https://api.stripe.com/v1${path}`;
    const headers = { Authorization: `Bearer ${account.secretKey}`, 'Stripe-Version': '2025-03-31.basil' };
    const options = { method, headers, signal: AbortSignal.timeout(10000), redirect: 'error' };
    if (values) {
      const params = new URLSearchParams(values);
      if (method === 'GET') url += `?${params}`;
      else { headers['Content-Type'] = 'application/x-www-form-urlencoded'; options.body = params.toString(); }
    }
    let response, body;
    try { response = await fetchImpl(url, options); body = await response.json(); }
    catch { throw fail('Unable to connect to Stripe.', 502); }
    if (!response.ok) throw fail('Stripe could not complete the request.', 502);
    return body;
  }
  async function record(ctx) { return (await readState()).stripe_customers?.[ctx.key] || {}; }
  async function locked(key, fn) {
    const previous = pending.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    pending.set(key, next);
    try { return await next; } finally { if (pending.get(key) === next) pending.delete(key); }
  }
  async function list(identity) {
    const ctx = await context(identity);
    return listForContext(ctx);
  }
  async function listForContext(ctx) {
    const customer = await stripe(ctx.account, 'GET', `/customers/${encodeURIComponent(ctx.customer)}`);
    if (customer.deleted) throw fail('Stripe customer is unavailable.', 409);
    const verified = new Set((await record(ctx)).verified_cards || []);
    const cards = [];
    let cursor = '';
    do {
      const page = await stripe(ctx.account, 'GET', '/payment_methods', { customer: ctx.customer, type: 'card', limit: '100', ...(cursor ? { starting_after: cursor } : {}) });
      if (!Array.isArray(page.data)) throw fail('Stripe returned an invalid card list.', 502);
      for (const card of page.data) {
        if (card.customer !== ctx.customer || !verified.has(card.id) || !card.card) continue;
        const details = card.billing_details || {};
        const address = details.address || {};
        cards.push({ id: card.id, brand: card.card.brand, last4: card.card.last4, exp_month: card.card.exp_month, exp_year: card.card.exp_year, default: customer.invoice_settings?.default_payment_method === card.id, billing: { name: details.name || '', email: details.email || '', address: Object.fromEntries(['line1', 'line2', 'city', 'state', 'postal_code', 'country'].map(field => [field, address[field] || ''])) } });
      }
      if (page.has_more && !page.data.length) throw fail('Stripe returned an incomplete card list.', 502);
      cursor = page.has_more ? page.data.at(-1).id : '';
    } while (cursor);
    return { cards, billing: { name: customer.name || '', email: customer.email || '', address: customer.address || {} } };
  }
  async function readyForOrder(identity) {
    if (!identity) return false;
    let data;
    try { data = await list(identity); }
    catch (error) { if (error.status === 409) return false; throw error; }
    return isReady(data);
  }
  function isReady(data) {
    const now = new Date();
    const validCard = data.cards.some((card) => card.default && cardNotExpired(card, now));
    const details = data.billing || {};
    const address = details.address || {};
    return Boolean(validCard && details.name && details.email && address.line1 && address.city && address.postal_code && /^[A-Z]{2}$/.test(String(address.country || '')));
  }
  function cardNotExpired(card, now = new Date()) {
    return Number.isInteger(card.exp_month) && card.exp_month >= 1 && card.exp_month <= 12 && Number.isInteger(card.exp_year) && (card.exp_year > now.getUTCFullYear() || (card.exp_year === now.getUTCFullYear() && card.exp_month >= now.getUTCMonth() + 1));
  }
  async function customerPaymentStatuses(state) {
    const account = stripeSettings.read();
    if (!account.secretKey || !account.accountId || !account.mode) return {};
    const grouped = new Map();
    for (const [key, entry] of Object.entries(state.stripe_customers || {})) {
      const email = String(entry?.email || '').trim().toLowerCase();
      if (!email || entry.account_id !== account.accountId || entry.mode !== account.mode || !entry.customer_id) continue;
      if (!grouped.has(email)) grouped.set(email, []);
      grouped.get(email).push({ key, customer: entry.customer_id, account });
    }
    const results = await Promise.all([...grouped].map(async ([email, entries]) => {
      if (entries.length !== 1) return [email, 'unknown'];
      try { return [email, isReady(await listForContext(entries[0])) ? 'ready' : 'incomplete']; }
      catch { return [email, 'unknown']; }
    }));
    return Object.fromEntries(results);
  }
  async function begin(identity) {
    await customers.ensure(identity);
    const ctx = await context(identity);
    if (!/^https?:\/\//.test(publicBaseUrl || '')) throw fail('Payment return URL is not configured.', 503);
    const result = await stripe(ctx.account, 'POST', '/checkout/sessions', {
      mode: 'setup', customer: ctx.customer, 'payment_method_types[0]': 'card',
      billing_address_collection: 'required',
      success_url: `${publicBaseUrl}/payment-methods?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${publicBaseUrl}/payment-methods?cancelled=1`,
    });
    let url;
    try { url = new URL(result.url); } catch { throw fail('Stripe returned an invalid setup URL.', 502); }
    if (url.protocol !== 'https:' || url.hostname !== 'checkout.stripe.com') throw fail('Stripe returned an invalid setup URL.', 502);
    return { url: url.toString() };
  }
  async function confirm(identity, sessionId) {
    if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(String(sessionId || ''))) throw fail('Invalid setup session.');
    const ctx = await context(identity);
    const session = await stripe(ctx.account, 'GET', `/checkout/sessions/${sessionId}`);
    if (session.customer !== ctx.customer || session.mode !== 'setup' || session.status !== 'complete' || !/^seti_[A-Za-z0-9]+$/.test(String(session.setup_intent || ''))) throw fail('Card setup has not completed.', 409);
    const intent = await stripe(ctx.account, 'GET', `/setup_intents/${session.setup_intent}`);
    if (intent.customer !== ctx.customer || intent.status !== 'succeeded' || !/^pm_[A-Za-z0-9]+$/.test(String(intent.payment_method || ''))) throw fail('Card setup has not completed.', 409);
    const card = await stripe(ctx.account, 'GET', `/payment_methods/${intent.payment_method}`);
    if (card.customer !== ctx.customer || card.type !== 'card') throw fail('Card does not belong to this customer.', 403);
    await writeState((state) => {
      const entry = state.stripe_customers?.[ctx.key];
      if (!entry || entry.customer_id !== ctx.customer) throw fail('Payment account changed. Please retry.', 409);
      entry.verified_cards = [...new Set([...(entry.verified_cards || []), card.id])];
      return state;
    });
    const customer = await stripe(ctx.account, 'GET', `/customers/${ctx.customer}`);
    if (customer.deleted) throw fail('Stripe customer is unavailable.', 409);
    const details = card.billing_details || {};
    const collectedAddress = details.address || {};
    const existingAddress = customer.address || {};
    const values = {};
    if (!customer.invoice_settings?.default_payment_method) values['invoice_settings[default_payment_method]'] = card.id;
    if (!customer.name && details.name) values.name = details.name;
    if (!customer.email && (details.email || session.customer_details?.email || identity.email)) values.email = details.email || session.customer_details?.email || identity.email;
    // Keep an existing invoice address intact when another card has a different
    // billing address. Fill missing fields only when all existing fields agree.
    const addressFields = ['line1', 'line2', 'city', 'state', 'postal_code', 'country'];
    const compatible = addressFields.every(field => !existingAddress[field] || !collectedAddress[field] || String(existingAddress[field]).trim().toLowerCase() === String(collectedAddress[field]).trim().toLowerCase());
    if (compatible && collectedAddress.line1 && collectedAddress.city && collectedAddress.postal_code && /^[A-Z]{2}$/.test(String(collectedAddress.country || ''))) {
      for (const field of addressFields) if (!existingAddress[field] && collectedAddress[field]) values[`address[${field}]`] = collectedAddress[field];
    }
    if (Object.keys(values).length) await stripe(ctx.account, 'POST', `/customers/${ctx.customer}`, values);
    return { verified: true };
  }
  async function defaultCard(identity, id) {
    const ctx = await context(identity);
    return locked(ctx.key, async () => {
      const data = await list(identity);
      if (!data.cards.some((card) => card.id === id)) throw fail('Card not found.', 404);
      await stripe(ctx.account, 'POST', `/customers/${ctx.customer}`, { 'invoice_settings[default_payment_method]': id });
      return { updated: true };
    });
  }
  async function remove(identity, id) {
    function rejectUnpaidBalance() {
      throw fail('Keep at least one card until your outstanding usage and invoices are paid.', 409);
    }
    const ctx = await context(identity);
    let release;
    try { release = await paymentGuard.acquire(identity, 'remove-card'); }
    catch (error) { throw fail(error.status === 409 ? error.message : 'Unable to coordinate payment changes.', error.status || 503); }
    let detachStarted = false;
    let detached = false;
    try {
      return await locked(ctx.key, async () => {
        const data = await list(identity);
        const card = data.cards.find((item) => item.id === id);
        if (!card) throw fail('Card not found.', 404);
        if (!data.cards.some((item) => item.id !== id && cardNotExpired(item))) {
          let hasInstances;
          try { const stored = await record(ctx); hasInstances = await inventory.hasInstances([identity.email, ...(stored.emails || []), stored.email]); }
          catch { throw fail('Could not check your instances. Please try again later.', 503); }
          if (hasInstances) throw fail('Keep at least one card while you have instances, including stopped instances.', 409);
          let owes;
          try {
            if (typeof billingObligations !== 'function') throw new Error('Billing verification is unavailable.');
            owes = await billingObligations(identity);
          } catch { throw fail('Could not verify outstanding billing. Please try again later.', 503); }
          owes && rejectUnpaidBalance();
        }
        if (card.default) {
          const replacement = data.cards.find((item) => item.id !== id && cardNotExpired(item)) || data.cards.find((item) => item.id !== id);
          await stripe(ctx.account, 'POST', `/customers/${ctx.customer}`, { 'invoice_settings[default_payment_method]': replacement?.id || '' });
        }
        detachStarted = true;
        await stripe(ctx.account, 'POST', `/payment_methods/${encodeURIComponent(id)}/detach`, {});
        detached = true;
        await writeState((state) => {
          const entry = state.stripe_customers?.[ctx.key];
          entry && (entry.verified_cards = (entry.verified_cards || []).filter((item) => item !== id));
          return state;
        });
        return { removed: true };
      });
    } finally {
      // An interrupted detach may still complete at Stripe: retain the lock.
      if (!detachStarted || detached) await release();
    }
  }
  async function billing(identity, input) {
    const ctx = await context(identity);
    const text = (value) => String(value || '').trim().slice(0, 200);
    const values = { name: text(input.name), email: text(input.email), 'address[line1]': text(input.line1), 'address[line2]': text(input.line2), 'address[city]': text(input.city), 'address[state]': text(input.state), 'address[postal_code]': text(input.postal_code), 'address[country]': text(input.country).toUpperCase() };
    if (!values.name || !values.email || !values['address[line1]'] || !values['address[city]'] || !values['address[postal_code]'] || !/^[A-Z]{2}$/.test(values['address[country]'])) throw fail('Please complete your billing name, email and address.');
    await stripe(ctx.account, 'POST', `/customers/${ctx.customer}`, values);
    return { updated: true };
  }
  return { list, begin, confirm, defaultCard, remove, billing, readyForOrder, customerPaymentStatuses };
}

function registerBuyerPaymentRoutes(app, deps) {
  const service = createBuyerPayments(deps);
  const auth = deps.authorization.requireProtectedLogin;
  const identity = (req, res, next) => req.paymentIdentity ? next() : res.status(403).json({ detail: 'Sign in with a verified email to manage payments.' });
  const json = (req, res, next) => {
    if (!req.is('application/json')) return res.status(415).json({ detail: 'JSON is required.' });
    const origin = req.get('origin');
    if (!origin) return next();
    try { if (new URL(origin).host !== req.get('host')) return res.status(403).json({ detail: 'Invalid request origin.' }); } catch { return res.status(403).json({ detail: 'Invalid request origin.' }); }
    next();
  };
  const route = (handler) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(await handler(req)); } catch (error) { res.status(error.status || 500).json({ detail: error.status ? error.message : 'Unable to manage payments.' }); }
  };
  app.get('/payment/cards', auth, identity, route((req) => service.list(req.paymentIdentity)));
  app.get('/payment/order-readiness', auth, identity, route(async (req) => ({ ready: await service.readyForOrder(req.paymentIdentity) })));
  app.post('/payment/setup', auth, identity, json, route((req) => service.begin(req.paymentIdentity)));
  app.post('/payment/setup/confirm', auth, identity, json, route((req) => service.confirm(req.paymentIdentity, req.body?.session_id)));
  app.post('/payment/cards/default', auth, identity, json, route((req) => service.defaultCard(req.paymentIdentity, req.body?.id)));
  app.post('/payment/cards/remove', auth, identity, json, route((req) => service.remove(req.paymentIdentity, req.body?.id)));
  app.post('/payment/billing', auth, identity, json, route((req) => service.billing(req.paymentIdentity, req.body || {})));
  return service;
}
module.exports = { createBuyerPayments, registerBuyerPaymentRoutes };
