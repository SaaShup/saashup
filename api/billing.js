const { calculateMonthlyPeak } = require('../lib/billing-peak');
const { associationKey } = require('./payment-customers');
function registerBillingRoutes(app, { authorization, store, customerStore, stripeSettings, now = () => new Date() }) {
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
  app.get('/payment/upcoming', authorization.requireProtectedLogin, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const identity = req.paymentIdentity;
    if (!identity?.email || !identity?.subject || !identity?.issuer) return res.status(403).json({ detail: 'A verified sign-in is required.' });
    try {
      const current = now(); const month = current.toISOString().slice(0, 7);
      const snapshots = await store.read(month);
      const aliases = await aliasesFor(identity);
      const elapsedDays = Number(current.toISOString().slice(8, 10));
      const result = estimate(month, snapshots, identity, aliases, elapsedDays);
      const next = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
      res.json({ ...result, next_billing_date: next, currency: 'EUR', scheduled: false });
    } catch (error) {
      res.status(503).json({ detail: error.message === 'Template price changed during the month; review is required.' ? error.message : 'Billing data is unavailable. Please try again later.' });
    }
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
}
module.exports = { registerBillingRoutes };
