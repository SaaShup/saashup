const { calculateMonthlyPeak } = require('./billing-peak');

function createBillingMonthlyJob({ store, customerStore, stripeSettings, drafts, now = () => new Date() }) {
  async function run() {
    const today = now();
    const previous = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1));
    const month = previous.toISOString().slice(0, 7);
    const days = new Date(Date.UTC(previous.getUTCFullYear(), previous.getUTCMonth() + 1, 0)).getUTCDate();
    const account = stripeSettings.read();
    if (!account.secretKey || !account.accountId || !account.mode) return { month, created: 0 };
    const customers = (await customerStore.read()).stripe_customers || {};
    const owners = new Map();
    const customerIds = new Set();
    for (const [key, customer] of Object.entries(customers)) {
      if (customer.account_id !== account.accountId || customer.mode !== account.mode || !customer.customer_id) continue;
      if (customerIds.has(customer.customer_id)) throw new Error('Stripe customer is linked to multiple accounts; review is required.');
      customerIds.add(customer.customer_id);
      for (const raw of [customer.email, ...(Array.isArray(customer.emails) ? customer.emails : [])]) {
        const email = String(raw || '').trim().toLowerCase();
        if (!email) continue;
        if (owners.has(email) && owners.get(email) !== key) throw new Error('Billing customer ownership is ambiguous; review is required.');
        owners.set(email, key);
      }
    }
    const snapshots = await store.read(month);
    if (!Object.keys(snapshots).length) return { month, created: 0 };
    for (let day = 1; day <= days; day++) {
      const snapshot = snapshots[`${month}-${String(day).padStart(2, '0')}`];
      if (!snapshot) throw new Error(`Billing snapshots for ${month} are incomplete; review is required.`);
      if (snapshot.instance_policy !== 'owned') throw new Error(`Billing snapshots for ${month} were recorded under an older instance policy; review is required.`);
    }
    const grouped = new Map();
    for (const [date, snapshot] of Object.entries(snapshots)) {
      if (!Array.isArray(snapshot.records)) throw new Error('Invalid billing snapshot.');
      for (const record of snapshot.records) {
        const email = String(record.owner || '').trim().toLowerCase();
        const key = owners.get(email);
        if (!key) throw new Error('Billing owner has no unambiguous Stripe customer; review is required.');
        if (!grouped.has(key)) grouped.set(key, {});
        const entries = grouped.get(key);
        (entries[date] ||= { date, records: [] }).records.push({ ...record, owner: key });
      }
    }
    let created = 0;
    for (const [customerKey, records] of grouped) {
      const peak = calculateMonthlyPeak({ month, snapshots: records, owner: customerKey });
      if (!peak.total_cents) continue;
      const result = await drafts.prepare({ customerKey, month, lines: peak.lines });
      if (result.invoice_id) created++;
    }
    return { month, created };
  }
  return { run };
}
module.exports = { createBillingMonthlyJob };
