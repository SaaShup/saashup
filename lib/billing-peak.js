function calculateMonthlyPeak({ month, snapshots, owner }) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month))) throw new Error('Invalid billing month.');
  const email = String(owner || '').trim().toLowerCase();
  if (!email) throw new Error('Verified customer identity required.');
  const prices = new Map();
  const peaks = new Map();
  const days = Object.keys(snapshots).sort();
  for (const date of days) {
    const snapshot = snapshots[date];
    if (!date.startsWith(`${month}-`) || snapshot.date !== date || !Array.isArray(snapshot.records)) throw new Error('Invalid billing snapshot.');
    const groups = new Map();
    const seen = new Set();
    for (const record of snapshot.records) {
      if (String(record.owner || '').toLowerCase() !== email) continue;
      if (!record.instance_id || !record.profile || !record.template || !Number.isSafeInteger(record.monthly_price_cents) || record.monthly_price_cents < 0) throw new Error('Incomplete billing record.');
      if (seen.has(record.instance_id)) throw new Error('Duplicate instance in billing snapshot.');
      seen.add(record.instance_id);
      const key = JSON.stringify([record.profile, record.template]);
      if (prices.has(key) && prices.get(key) !== record.monthly_price_cents) throw new Error('Template price changed during the month; review is required.');
      prices.set(key, record.monthly_price_cents);
      const group = groups.get(key) || { profile: record.profile, template: record.template, monthly_price_cents: record.monthly_price_cents, count: 0 };
      group.count++;
      groups.set(key, group);
    }
    for (const [key, group] of groups) if (!peaks.has(key) || peaks.get(key).count < group.count) peaks.set(key, group);
  }
  const lines = [...peaks.values()].map(line => ({ ...line, amount_cents: line.count * line.monthly_price_cents }));
  const total = lines.reduce((sum, line) => sum + line.amount_cents, 0);
  if (!Number.isSafeInteger(total)) throw new Error('Billing amount is too large.');
  return { month, snapshot_dates: days, lines, total_cents: total };
}
// Subtract usage already assigned to non-void invoices; payment status is
// tracked separately so an unpaid invoice cannot be invoiced a second time.
function subtractInvoicedUsage(peak, invoicedLines) {
  const amounts = new Map();
  for (const line of invoicedLines) {
    if (!line || !line.profile || !line.template || !Number.isSafeInteger(line.count) || line.count < 0 || !Number.isSafeInteger(line.monthly_price_cents) || line.monthly_price_cents < 0) throw new Error('Invalid invoiced usage.');
    const key = JSON.stringify([line.profile, line.template]);
    const existing = amounts.get(key);
    if (existing && existing.price !== line.monthly_price_cents) throw new Error('Invoiced template price changed; review is required.');
    const count = (existing?.count || 0) + line.count;
    if (!Number.isSafeInteger(count)) throw new Error('Invoiced usage is too large.');
    amounts.set(key, { count, price: line.monthly_price_cents });
  }
  const lines = peak.lines.map(line => {
    const prior = amounts.get(JSON.stringify([line.profile, line.template]));
    if (prior && prior.price !== line.monthly_price_cents) throw new Error('Invoiced template price changed; review is required.');
    const count = Math.max(0, line.count - (prior?.count || 0));
    return { ...line, count, amount_cents: count * line.monthly_price_cents };
  }).filter(line => line.count > 0);
  const total_cents = lines.reduce((total, line) => total + line.amount_cents, 0);
  if (!Number.isSafeInteger(total_cents)) throw new Error('Billing amount is too large.');
  return { ...peak, lines, total_cents };
}
module.exports = { calculateMonthlyPeak, subtractInvoicedUsage };
