const { calculateMonthlyPeak } = require('../lib/billing-peak');
const { associationKey } = require('./payment-customers');
function registerBillingRoutes(app, { authorization, store, customerStore, stripeSettings, drafts, inventory, now = () => new Date() }) {
  function rejectAmbiguousOwnership() {
    throw Object.assign(new Error('Billing ownership requires review.'), { status: 409 });
  }
  async function aliasesFor(identity) {
    const account = stripeSettings.read();
    const customer = (await customerStore.read()).stripe_customers?.[associationKey(identity, account)] || {};
    return new Set([identity.email, customer.email, ...(customer.emails || [])].filter(Boolean).map(e => String(e).trim().toLowerCase()));
  }
  function estimate(month, snapshots, identity, aliases, elapsedDays) {
    const filtered = Object.fromEntries(Object.entries(snapshots).map(([date, snapshot]) => [date, { ...snapshot, records: snapshot.records.filter(record => aliases.has(String(record.owner || '').trim().toLowerCase())).map(record => ({ ...record, owner: identity.email })) }]));
    const result = calculateMonthlyPeak({ month, snapshots: filtered, owner: identity.email });
    const missing = [];
    for (let day = 1; day <= elapsedDays; day++) { const date = `${month}-${String(day).padStart(2, '0')}`; if (!snapshots[date]) missing.push(date); }
    return { ...result, missing_dates: missing };
  }
  async function currentEstimate(identity, strict = false) {
    const current = now(); const month = current.toISOString().slice(0, 7);
    const snapshots = await store.read(month);
    const aliases = await aliasesFor(identity);
    const result = estimate(month, snapshots, identity, aliases, Number(current.toISOString().slice(8, 10)));
    result.review_required = result.missing_dates.length > 0 || Object.values(snapshots).some(item => item.instance_policy !== 'owned');
    if (strict) {
      if (result.review_required) throw Object.assign(new Error('Billing records are incomplete and require review.'), { status: 409 });
      const account = stripeSettings.read();
      const key = associationKey(identity, account);
      const customers = (await customerStore.read()).stripe_customers || {};
      for (const [otherKey, other] of Object.entries(customers)) {
        if (otherKey === key || other.account_id !== account.accountId || other.mode !== account.mode) continue;
        (other.customer_id && other.customer_id === customers[key]?.customer_id || [other.email, ...(Array.isArray(other.emails) ? other.emails : [])].some(email => aliases.has(String(email || '').trim().toLowerCase()))) && rejectAmbiguousOwnership();
      }
    }
    return result;
  }
  async function pastUninvoiced(identity, currentMonth) {
    const aliases = await aliasesFor(identity);
    const customerKey = associationKey(identity, stripeSettings.read());
    let total = 0;
    for (const month of (await store.months()).filter(value => value < currentMonth)) {
      const snapshots = await store.read(month);
      const [year, number] = month.split('-').map(Number);
      const days = new Date(Date.UTC(year, number, 0)).getUTCDate();
      const previous = estimate(month, snapshots, identity, aliases, days);
      if (previous.missing_dates.length || Object.values(snapshots).some(item => item.instance_policy !== 'owned')) throw Object.assign(new Error('Previous billing records require review.'), { status: 409 });
      const balance = await drafts.summary({ customerKey, month, lines: previous.lines });
      total += balance.uninvoiced_cents;
      if (!Number.isSafeInteger(total)) throw new Error('Billing amount is too large.');
    }
    return total;
  }
  async function hasUnpaidObligations(identity) {
    if (!drafts) throw new Error('Billing verification is unavailable.');
    const month = now().toISOString().slice(0, 7);
    const current = await currentEstimate(identity);
    if (current.month !== month) throw new Error('Billing month changed.');
    const customerKey = associationKey(identity, stripeSettings.read());
    const balance = await drafts.summary({ customerKey, month, lines: current.lines });
    if (balance.total_cents > 0) return true;
    await currentEstimate(identity, true);
    if (await pastUninvoiced(identity, month)) return true;
    return drafts.hasOutstandingInvoices(customerKey);
  }
  app.get('/payment/upcoming', authorization.requireProtectedLogin, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const identity = req.paymentIdentity;
    if (!identity?.email || !identity?.subject || !identity?.issuer) return res.status(403).json({ detail: 'A verified sign-in is required.' });
    try {
      const current = now(); const month = current.toISOString().slice(0, 7);
      const result = await currentEstimate(identity);
      let balance = {};
      if (drafts) {
        balance = await drafts.summary({ customerKey: associationKey(identity, stripeSettings.read()), month, lines: result.lines });
        const past = await pastUninvoiced(identity, month);
        balance.total_cents += past;
        balance.uninvoiced_cents += past;
        if (!Number.isSafeInteger(balance.total_cents)) throw new Error('Billing amount is too large.');
      }
      const next = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
      let hasInstances = null;
      if (inventory) { try { hasInstances = await inventory.hasInstances([...await aliasesFor(identity)]); } catch { /* Leave payment disabled when inventory cannot be verified. */ } }
      res.json({ ...result, ...balance, has_instances: hasInstances, next_billing_date: next, currency: 'EUR', scheduled: false });
    } catch (error) {
      res.status(503).json({ detail: error.message === 'Template price changed during the month; review is required.' ? error.message : 'Billing data is unavailable. Please try again later.' });
    }
  });
  if (drafts) app.post('/payment/pay-now', authorization.requireProtectedLogin, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const identity = req.paymentIdentity;
    if (!identity?.email || !identity?.subject || !identity?.issuer) return res.status(403).json({ detail: 'A verified sign-in is required.' });
    if (!req.is('application/json')) return res.status(415).json({ detail: 'JSON is required.' });
    const origin = req.get('origin');
    if (origin) { try { if (new URL(origin).host !== req.get('host')) return res.status(403).json({ detail: 'Invalid request origin.' }); } catch { return res.status(403).json({ detail: 'Invalid request origin.' }); } }
    try {
      const month = now().toISOString().slice(0, 7);
      const checkEligibility = async () => {
        let hasInstances;
        try { if (!inventory) throw new Error('Inventory unavailable'); hasInstances = await inventory.hasInstances([...await aliasesFor(identity)]); if (typeof hasInstances !== 'boolean') throw new Error('Invalid inventory result'); }
        catch { throw Object.assign(new Error('Could not check your instances. Please try again later.'), { status: 503 }); }
        if (hasInstances) throw Object.assign(new Error('Delete all your instances, including stopped instances, before paying now.'), { status: 409 });
      };
      const result = await drafts.payNow({ customerKey: associationKey(identity, stripeSettings.read()), month, loadLines: async () => {
        await checkEligibility();
        const estimate = await currentEstimate(identity, true);
        if (estimate.month !== month) throw Object.assign(new Error('The billing month changed; please retry.'), { status: 409 });
        if (await pastUninvoiced(identity, month)) throw Object.assign(new Error('Previous usage must be invoiced before paying. Please contact an administrator.'), { status: 409 });
        return estimate.lines;
      }, checkEligibility });
      res.json(result);
    } catch (error) { res.status(error.status || 503).json({ detail: error.status ? error.message : 'Billing is unavailable. Please try again later.' }); }
  });
  if (drafts) app.get('/payment/invoices', authorization.requireProtectedLogin, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const identity = req.paymentIdentity;
    if (!identity?.email || !identity?.subject || !identity?.issuer) return res.status(403).json({ detail: 'A verified sign-in is required.' });
    try { res.json({ invoices: await drafts.listInvoices(associationKey(identity, stripeSettings.read())) }); }
    catch { res.status(503).json({ detail: 'Invoices are unavailable. Please try again later.' }); }
  });
  app.get('/payment/history', authorization.requireProtectedLogin, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const identity = req.paymentIdentity;
    if (!identity?.email || !identity?.subject || !identity?.issuer) return res.status(403).json({ detail: 'A verified sign-in is required.' });
    try {
      const currentMonth = now().toISOString().slice(0, 7);
      const aliases = await aliasesFor(identity);
      const months = (await store.months()).filter(month => month < currentMonth);
      const periods = [];
      for (const month of months) {
        try {
          const [year, number] = month.split('-').map(Number);
          const days = new Date(Date.UTC(year, number, 0)).getUTCDate();
          const result = estimate(month, await store.read(month), identity, aliases, days);
          if (result.lines.length) periods.push(result);
        } catch { periods.push({ month, unavailable: true }); }
      }
      res.json({ periods, currency: 'EUR', invoiced: false });
    } catch { res.status(503).json({ detail: 'Billing history is unavailable. Please try again later.' }); }
  });
  return { hasUnpaidObligations };
}
module.exports = { registerBillingRoutes };
