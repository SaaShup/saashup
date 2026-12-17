const { calculateMonthlyPeak, subtractInvoicedUsage } = require('../../lib/billing-peak');
const record = (id, template, price, owner = 'a@example.test') => ({ instance_id: id, profile: 'prod', template, monthly_price_cents: price, owner });
test('only bills the increase above the quantities already invoiced this month', () => {
  const snapshots = { '2026-12-01': { date: '2026-12-01', records: [record('1', 'A', 200), record('2', 'A', 200)] } };
  const billed = [{ profile: 'prod', template: 'A', count: 2, monthly_price_cents: 200 }];
  expect(subtractInvoicedUsage(calculateMonthlyPeak({ month: '2026-12', snapshots, owner: 'a@example.test' }), billed).total_cents).toBe(0);
  snapshots['2026-12-02'] = { date: '2026-12-02', records: [record('1', 'A', 200), record('2', 'A', 200), record('3', 'A', 200)] };
  expect(subtractInvoicedUsage(calculateMonthlyPeak({ month: '2026-12', snapshots, owner: 'a@example.test' }), billed)).toMatchObject({ total_cents: 200, lines: [{ count: 1 }] });
  expect(() => subtractInvoicedUsage(calculateMonthlyPeak({ month: '2026-12', snapshots, owner: 'a@example.test' }), [{ ...billed[0], monthly_price_cents: 300 }])).toThrow('price changed');
});
test('subtracts invoices per profile and template without accepting invalid usage', () => {
  const peak = { month: '2026-12', lines: [
    { profile: 'prod', template: 'A', count: 3, monthly_price_cents: 200, amount_cents: 600 },
    { profile: 'other', template: 'A', count: 1, monthly_price_cents: 300, amount_cents: 300 },
  ], total_cents: 900 };
  const line = { profile: 'prod', template: 'A', count: 1, monthly_price_cents: 200 };
  expect(subtractInvoicedUsage(peak, [line, line])).toMatchObject({ total_cents: 500, lines: [{ count: 1, amount_cents: 200 }, { count: 1, amount_cents: 300 }] });
  expect(() => subtractInvoicedUsage(peak, [{ ...line, count: -1 }])).toThrow('Invalid invoiced usage');
});
test('adds each template’s full monthly price at its highest daily count', () => {
  const snapshots = {
    '2026-12-01': { date: '2026-12-01', records: [record('1', 'A', 1000), record('2', 'A', 1000)] },
    '2026-12-02': { date: '2026-12-02', records: [record('3', 'B', 2000), record('4', 'B', 2000), record('5', 'B', 2000), record('6', 'B', 2000, 'other')] },
  };
  expect(calculateMonthlyPeak({ month: '2026-12', snapshots, owner: 'a@example.test' }).total_cents).toBe(8000);
});
test('requires review when a template price changes', () => {
  const snapshots = { '2026-12-01': { date: '2026-12-01', records: [record('1', 'A', 1000)] }, '2026-12-02': { date: '2026-12-02', records: [record('1', 'A', 2000)] } };
  expect(() => calculateMonthlyPeak({ month: '2026-12', snapshots, owner: 'a@example.test' })).toThrow('price changed');
});
test('keeps the highest daily count and resets for another month', () => {
  const snapshots = {};
  [2, 1, 3].forEach((count, index) => {
    const date = `2026-12-0${index + 1}`;
    snapshots[date] = { date, records: Array.from({ length: count }, (_, n) => record(String(n), 'A', 1000)) };
  });
  expect(calculateMonthlyPeak({ month: '2026-12', snapshots, owner: 'a@example.test' })).toMatchObject({ total_cents: 3000, lines: [{ count: 3, amount_cents: 3000 }] });
  expect(calculateMonthlyPeak({ month: '2027-01', snapshots: {}, owner: 'a@example.test' }).total_cents).toBe(0);
});

test('rejects invalid snapshots, duplicate instances and unsafe totals', () => {
  const owner = 'a@example.test'; const month = '2026-12';
  expect(() => calculateMonthlyPeak({ month: '2026-13', snapshots: {}, owner })).toThrow('Invalid billing month');
  expect(() => calculateMonthlyPeak({ month, snapshots: {}, owner: '' })).toThrow('identity');
  for (const snapshots of [
    { '2026-11-01': { date: '2026-11-01', records: [] } },
    { '2026-12-01': { date: '2026-12-02', records: [] } },
    { '2026-12-01': { date: '2026-12-01', records: null } },
  ]) expect(() => calculateMonthlyPeak({ month, snapshots, owner })).toThrow('Invalid billing snapshot');
  for (const change of [{ instance_id: '' }, { profile: '' }, { template: '' }, { monthly_price_cents: -1 }, { monthly_price_cents: 0.1 }]) {
    const snapshots = { '2026-12-01': { date: '2026-12-01', records: [{ ...record('1', 'A', 100), ...change }] } };
    expect(() => calculateMonthlyPeak({ month, snapshots, owner })).toThrow('Incomplete billing record');
  }
  const duplicate = { '2026-12-01': { date: '2026-12-01', records: [record('1', 'A', 100), record('1', 'A', 100)] } };
  expect(() => calculateMonthlyPeak({ month, snapshots: duplicate, owner })).toThrow('Duplicate instance');
  const overflow = { '2026-12-01': { date: '2026-12-01', records: [record('1', 'A', Number.MAX_SAFE_INTEGER), record('2', 'A', Number.MAX_SAFE_INTEGER)] } };
  expect(() => calculateMonthlyPeak({ month, snapshots: overflow, owner })).toThrow('too large');
});

test('separates peaks by profile and ignores other buyers even when their prices differ', () => {
  const snapshots = {
    '2026-12-01': { date: '2026-12-01', records: [
      record('1', 'A', 1000, 'A@EXAMPLE.TEST'),
      { ...record('2', 'A', 2000), profile: 'staging' },
      record('3', 'A', 9999, 'other@example.test'),
    ] },
    '2026-12-02': { date: '2026-12-02', records: [
      record('1', 'A', 1000), record('4', 'A', 1000),
    ] },
  };
  const bill = calculateMonthlyPeak({ month: '2026-12', snapshots, owner: ' a@example.test ' });
  expect(bill.total_cents).toBe(4000);
  expect(bill.lines).toEqual(expect.arrayContaining([
    expect.objectContaining({ profile: 'prod', count: 2, amount_cents: 2000 }),
    expect.objectContaining({ profile: 'staging', count: 1, amount_cents: 2000 }),
  ]));
});

test('does not charge a customer for a snapshot record without an owner', () => {
  const snapshots = { '2026-12-01': { date: '2026-12-01', records: [
    record('1', 'A', 1000), { ...record('2', 'A', 1000), owner: undefined },
  ] } };
  const bill = calculateMonthlyPeak({ month: '2026-12', snapshots, owner: 'a@example.test' });
  expect(bill.total_cents).toBe(1000);
  expect(bill.lines).toEqual([expect.objectContaining({ count: 1, amount_cents: 1000 })]);
});

test('rejects an unsafe total even when individual template subtotals are safe', () => {
  const snapshots = { '2026-12-01': { date: '2026-12-01', records: [
    record('1', 'A', Number.MAX_SAFE_INTEGER), record('2', 'B', 1),
  ] } };
  expect(() => calculateMonthlyPeak({ month: '2026-12', snapshots, owner: 'a@example.test' })).toThrow('too large');
});

test('rejects inconsistent or overflowing previously invoiced usage', () => {
  const peak = { lines: [{ profile: 'prod', template: 'A', count: 2, monthly_price_cents: 100 }], total_cents: 200 };
  const prior = { profile: 'prod', template: 'A', count: 1, monthly_price_cents: 100 };
  expect(() => subtractInvoicedUsage(peak, [prior, { ...prior, monthly_price_cents: 200 }])).toThrow('Invoiced template price changed');
  expect(() => subtractInvoicedUsage(peak, [{ ...prior, count: Number.MAX_SAFE_INTEGER }, prior])).toThrow('Invoiced usage is too large');
  const overflow = { lines: [{ profile: 'prod', template: 'A', count: 2, monthly_price_cents: Number.MAX_SAFE_INTEGER }], total_cents: 0 };
  expect(() => subtractInvoicedUsage(overflow, [])).toThrow('Billing amount is too large');
});
