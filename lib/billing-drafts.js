const crypto = require('node:crypto');
const { subtractInvoicedUsage } = require('./billing-peak');

// Draft preparation reserves its complete usage before the first Stripe call.
// An interrupted reservation is deliberately not retried automatically: an
// operator must reconcile it with Stripe before another invoice can be made.
function createBillingDrafts({ customerStore, stripeSettings, paymentGuard, fetchImpl = globalThis.fetch }) {
  const failure = (message, status = 503) => Object.assign(new Error(message), { status });
  async function stripe(account, path, values, key) {
    let response, body;
    try {
      response = await fetchImpl(`https://api.stripe.com/v1${path}`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { Authorization: `Bearer ${account.secretKey}`, 'Stripe-Version': '2025-03-31.basil', 'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': key },
        body: new URLSearchParams(values).toString(),
      });
      body = await response.json();
    } catch { throw failure('Stripe invoice operation requires review.'); }
    if (!response.ok) throw failure('Stripe invoice operation requires review.');
    return body;
  }
  async function getInvoice(account, customerId, id) {
    if (!/^in_[A-Za-z0-9]+$/.test(String(id || ''))) throw failure('Invalid recorded invoice.');
    let response, body;
    try {
      response = await fetchImpl(`https://api.stripe.com/v1/invoices/${id}`, { headers: { Authorization: `Bearer ${account.secretKey}`, 'Stripe-Version': '2025-03-31.basil' }, signal: AbortSignal.timeout(10000), redirect: 'error' });
      body = await response.json();
    } catch { throw failure('Stripe invoice status is unavailable.'); }
    if (!response.ok || body.id !== id || body.customer !== customerId || body.livemode !== (account.mode === 'live') || !['draft', 'open', 'paid', 'void', 'uncollectible'].includes(body.status)) throw failure('Stripe invoice status requires review.');
    return body;
  }
  async function prepare({ customerKey, month, lines, loadLines }) {
    if (!/^[a-f0-9]{64}$/.test(String(customerKey || '')) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month || '')) || (typeof loadLines !== 'function' && !Array.isArray(lines))) throw failure('Invalid billing reservation.', 400);
    const account = stripeSettings.read();
    if (!account.secretKey || !/^acct_[A-Za-z0-9]+$/.test(String(account.accountId || '')) || !['test', 'live'].includes(account.mode)) throw failure('Stripe is not configured.');
    const release = await paymentGuard.acquireGlobal('prepare-billing-draft');
    try {
    lines = typeof loadLines === 'function' ? await loadLines() : lines;
    if (!Array.isArray(lines)) throw failure('Invalid billing usage.', 400);
    const seen = new Set();
    const usage = lines.map(line => {
      const { profile, template, count, monthly_price_cents: price } = line || {};
      const group = JSON.stringify([profile, template]);
      if (typeof profile !== 'string' || !profile.trim() || typeof template !== 'string' || !template.trim() || seen.has(group) || !Number.isSafeInteger(count) || count <= 0 || !Number.isSafeInteger(price) || price < 0 || !Number.isSafeInteger(count * price)) throw failure('Invalid billing usage.', 400);
      seen.add(group);
      return { profile, template, count, monthly_price_cents: price };
    });
    if (!Number.isSafeInteger(usage.reduce((sum, line) => sum + line.count * line.monthly_price_cents, 0))) throw failure('Billing amount is too large.', 400);
    const operationId = crypto.randomUUID();
    const state = await customerStore.read();
    const customer = state.stripe_customers?.[customerKey];
    if (!customer || customer.account_id !== account.accountId || customer.mode !== account.mode || !/^cus_[A-Za-z0-9]+$/.test(String(customer.customer_id || ''))) throw failure('Stripe customer is unavailable.');
    const customerId = customer.customer_id;
    const ledger = customer.billing_invoices || [];
    if (!Array.isArray(ledger) || ledger.some(item => item.state !== 'ready')) throw failure('An incomplete invoice requires review.', 409);
    const alreadyInvoiced = [];
    for (const entry of ledger.filter(item => item.month === month)) {
      const invoice = await getInvoice(account, customerId, entry.invoice_id);
      if (invoice.status !== 'void') alreadyInvoiced.push(...entry.lines);
    }
    const remaining = subtractInvoicedUsage({ lines: usage, total_cents: 0 }, alreadyInvoiced).lines.filter(line => line.monthly_price_cents > 0);
    if (!remaining.length) return { month, invoice_id: null };
      await customerStore.update(state => {
        const customer = state.stripe_customers?.[customerKey];
        if (!customer || customer.account_id !== account.accountId || customer.mode !== account.mode || !/^cus_[A-Za-z0-9]+$/.test(String(customer.customer_id || ''))) throw failure('Stripe customer is unavailable.');
        const ledger = customer.billing_invoices ||= [];
        if (!Array.isArray(ledger)) throw failure('Billing records require review.');
        if (ledger.some(item => item.state !== 'ready')) throw failure('An incomplete invoice requires review.', 409);
        if (customer.customer_id !== customerId) throw failure('Stripe customer changed; review is required.');
        ledger.push({ operation_id: operationId, month, lines: remaining, state: 'preparing' });
      });
      const prefix = `saashup-invoice-${operationId}`;
      const invoice = await stripe(account, '/invoices', {
        customer: customerId, collection_method: 'send_invoice', days_until_due: '30', auto_advance: 'false',
        'metadata[saashup_operation]': operationId, 'metadata[saashup_month]': month,
      }, `${prefix}-draft`);
      if (!/^in_[A-Za-z0-9]+$/.test(String(invoice.id || '')) || invoice.customer !== customerId || invoice.status !== 'draft' || invoice.livemode !== (account.mode === 'live')) throw failure('Stripe invoice response requires review.');
      await customerStore.update(state => {
        const item = state.stripe_customers?.[customerKey]?.billing_invoices?.find(row => row.operation_id === operationId);
        if (!item || item.state !== 'preparing') throw failure('Billing reservation changed; review is required.');
        item.invoice_id = invoice.id;
      });
      for (let index = 0; index < remaining.length; index++) {
        const line = remaining[index];
        const item = await stripe(account, '/invoiceitems', {
          customer: customerId, invoice: invoice.id, currency: 'eur', amount: String(line.count * line.monthly_price_cents),
          description: `${line.template} (${line.profile}): ${line.count} × ${(line.monthly_price_cents / 100).toFixed(2)} EUR — ${month}`,
          'metadata[saashup_operation]': operationId,
        }, `${prefix}-line-${index}`);
        if (!/^ii_[A-Za-z0-9]+$/.test(String(item.id || '')) || item.customer !== customerId || item.invoice !== invoice.id || item.livemode !== (account.mode === 'live')) throw failure('Stripe invoice item response requires review.');
      }
      await customerStore.update(state => {
        const item = state.stripe_customers?.[customerKey]?.billing_invoices?.find(row => row.operation_id === operationId);
        if (!item || item.state !== 'preparing' || item.invoice_id !== invoice.id) throw failure('Billing reservation changed; review is required.');
        item.state = 'ready';
      });
      return { invoice_id: invoice.id, month };
    } finally { await release(); }
  }
  async function summary({ customerKey, month, lines }) {
    const account = stripeSettings.read();
    const customer = (await customerStore.read()).stripe_customers?.[customerKey];
    if (!account.secretKey || !customer || customer.account_id !== account.accountId || customer.mode !== account.mode || !/^cus_[A-Za-z0-9]+$/.test(String(customer.customer_id || ''))) throw failure('Stripe customer is unavailable.');
    const ledger = customer.billing_invoices || [];
    if (!Array.isArray(ledger) || ledger.some(item => item.state !== 'ready')) throw failure('An incomplete invoice requires review.', 409);
    const invoiced = [];
    let outstanding = 0;
    for (const entry of ledger) {
      const invoice = await getInvoice(account, customer.customer_id, entry.invoice_id);
      if (entry.month === month && invoice.status !== 'void') invoiced.push(...entry.lines);
      if (['open', 'draft', 'uncollectible'].includes(invoice.status)) {
        const amount = invoice.status === 'draft' ? invoice.amount_due : invoice.amount_remaining;
        if (!Number.isSafeInteger(amount) || amount < 0) throw failure('Stripe invoice amount requires review.');
        outstanding += amount;
        if (!Number.isSafeInteger(outstanding)) throw failure('Billing amount is too large.');
      }
    }
    const pending = subtractInvoicedUsage({ lines, total_cents: 0 }, invoiced);
    const total = outstanding + pending.total_cents;
    if (!Number.isSafeInteger(total)) throw failure('Billing amount is too large.');
    return { uninvoiced_cents: pending.total_cents, invoice_outstanding_cents: outstanding, total_cents: total };
  }
  async function customerInvoices(customerKey) {
    const account = stripeSettings.read();
    const customers = (await customerStore.read()).stripe_customers || {};
    const customer = customers[customerKey];
    if (!account.secretKey || !customer || customer.account_id !== account.accountId || customer.mode !== account.mode || !/^cus_[A-Za-z0-9]+$/.test(String(customer.customer_id || ''))) throw failure('Stripe customer is unavailable.');
    if (Object.entries(customers).some(([key, other]) => key !== customerKey && other.account_id === account.accountId && other.mode === account.mode && other.customer_id === customer.customer_id)) throw failure('Stripe customer association requires review.');
    let cursor = '';
    const seen = new Set();
    const invoices = [];
    do {
      const params = new URLSearchParams({ customer: customer.customer_id, limit: '100', ...(cursor ? { starting_after: cursor } : {}) });
      let response, body;
      try {
        response = await fetchImpl(`https://api.stripe.com/v1/invoices?${params}`, { headers: { Authorization: `Bearer ${account.secretKey}`, 'Stripe-Version': '2025-03-31.basil' }, signal: AbortSignal.timeout(10000), redirect: 'error' });
        body = await response.json();
      } catch { throw failure('Stripe invoices are unavailable.'); }
      if (!response.ok || !Array.isArray(body.data) || typeof body.has_more !== 'boolean') throw failure('Stripe invoices require review.');
      for (const invoice of body.data) {
        if (!/^in_[A-Za-z0-9]+$/.test(String(invoice.id || '')) || seen.has(invoice.id) || invoice.customer !== customer.customer_id || invoice.livemode !== (account.mode === 'live') || !['draft', 'open', 'paid', 'void', 'uncollectible'].includes(invoice.status)) throw failure('Stripe invoices require review.');
        seen.add(invoice.id);
        invoices.push(invoice);
      }
      if (body.has_more && !body.data.length) throw failure('Stripe invoices are incomplete.');
      cursor = body.has_more ? body.data.at(-1).id : '';
    } while (cursor);
    return { customer, invoices };
  }
  async function hasOutstandingInvoices(customerKey) {
    const { invoices } = await customerInvoices(customerKey);
    for (const invoice of invoices) {
      if (!['draft', 'open', 'uncollectible'].includes(invoice.status)) continue;
      const amount = invoice.status === 'draft' ? invoice.amount_due : invoice.amount_remaining;
      if (!Number.isSafeInteger(amount) || amount < 0) throw failure('Stripe invoice amount requires review.');
      if (amount > 0) return true;
    }
    return false;
  }
  async function listInvoices(customerKey) {
    const { customer, invoices } = await customerInvoices(customerKey);
    const ledger = customer.billing_invoices || [];
    if (!Array.isArray(ledger)) throw failure('Billing records require review.');
    if (ledger.some(entry => entry.state !== 'ready' && !entry.invoice_id)) throw failure('Billing records require review.');
    const pending = new Set(ledger.filter(entry => entry.state !== 'ready').map(entry => entry.invoice_id).filter(Boolean));
    return invoices.filter(invoice => !pending.has(invoice.id)).map(invoice => {
      if (!Number.isSafeInteger(invoice.total) || !/^[a-z]{3}$/.test(String(invoice.currency || '')) || !Number.isSafeInteger(invoice.created) || invoice.created < 0 || invoice.created > 253402300799) throw failure('Stripe invoice details require review.');
      const entry = ledger.find(item => item.invoice_id === invoice.id && item.state === 'ready');
      const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(entry?.month || '')) ? entry.month : null;
      let url = null;
      if (invoice.status !== 'draft' && invoice.hosted_invoice_url) {
        try { const parsed = new URL(invoice.hosted_invoice_url); if (parsed.protocol === 'https:' && parsed.hostname === 'invoice.stripe.com') url = parsed.href; } catch { /* Do not expose an invalid link. */ }
      }
      return { id: invoice.id, month, created: invoice.created, status: invoice.status, total: invoice.total, currency: invoice.currency, url };
    });
  }
  async function payNow({ customerKey, month, loadLines, checkEligibility }) {
    await prepare({ customerKey, month, loadLines });
    const release = await paymentGuard.acquireGlobal('pay-invoice');
    try {
      if (checkEligibility) await checkEligibility();
      const account = stripeSettings.read();
      const customer = (await customerStore.read()).stripe_customers?.[customerKey];
      if (!account.secretKey || !customer || customer.account_id !== account.accountId || customer.mode !== account.mode) throw failure('Stripe customer is unavailable.');
      const ledger = customer.billing_invoices || [];
      if (!Array.isArray(ledger) || ledger.some(item => item.state !== 'ready')) throw failure('An incomplete invoice requires review.', 409);
      for (const entry of ledger) {
        let invoice = await getInvoice(account, customer.customer_id, entry.invoice_id);
        if (invoice.status === 'draft') {
          invoice = await stripe(account, `/invoices/${entry.invoice_id}/finalize`, { auto_advance: 'false' }, `saashup-finalize-${entry.operation_id}`);
          if (invoice.id !== entry.invoice_id || invoice.customer !== customer.customer_id || invoice.livemode !== (account.mode === 'live') || !['open', 'paid'].includes(invoice.status)) throw failure('Finalized invoice requires review.');
        }
        if (invoice.status === 'open') {
          let url;
          try { url = new URL(invoice.hosted_invoice_url); } catch { throw failure('Stripe payment page is unavailable.'); }
          if (url.protocol !== 'https:' || url.hostname !== 'invoice.stripe.com') throw failure('Stripe payment page is unavailable.');
          return { url: url.href };
        }
        if (invoice.status === 'uncollectible') throw failure('An invoice requires administrator review.', 409);
      }
      return { paid: true };
    } finally { await release(); }
  }
  return { prepare, summary, payNow, hasOutstandingInvoices, listInvoices };
}
module.exports = { createBillingDrafts };
