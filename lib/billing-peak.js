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
module.exports = { calculateMonthlyPeak };
