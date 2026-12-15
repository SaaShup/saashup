(() => {
  const message = document.getElementById('payment-message');
  const cards = document.getElementById('payment-cards');
  const add = document.getElementById('payment-add');
  const form = document.getElementById('payment-billing');
  const save = form.querySelector('button');
  const upcoming = document.getElementById('upcoming-bill');
  const payNow = document.getElementById('payment-pay-now');
  const billingWarning = document.getElementById('payment-billing-warning');
  const removeWarning = document.getElementById('payment-remove-warning');
  const historyPanel = document.getElementById('billing-history');
  const usagePanel = document.getElementById('usage-history');
  let currentTotal = null;
  let upcomingRequest = 0;
  function updateRemoveButtons() {
    cards.querySelectorAll('.payment-card-remove').forEach(element => { element.disabled = currentTotal === null || currentTotal > 0; });
    const hasCards = Boolean(cards.querySelector('.payment-card-remove'));
    removeWarning.hidden = !hasCards || currentTotal === 0;
    removeWarning.textContent = currentTotal === null ? 'Card removal is unavailable while the current price cannot be checked.' : currentTotal > 0 ? 'Pay the current balance before removing a card.' : '';
  }
  async function api(url, body) {
    const response = await fetch(url, body === undefined ? { headers: { Accept: 'application/json' } } : { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || 'Payment request failed.');
    return data;
  }
  function button(label, fn) { const element = document.createElement('button'); element.type = 'button'; element.className = 'btn btn-secondary'; element.textContent = label; element.addEventListener('click', fn); return element; }
  async function loadUpcoming() {
    const requestId = ++upcomingRequest;
    currentTotal = null;
    updateRemoveButtons();
    try {
      const data = await api('/payment/upcoming');
      if (requestId !== upcomingRequest) return;
      const missing = data.missing_dates || [];
      const total = data.total_cents;
      if (!Number.isSafeInteger(total) || total < 0) throw new Error('Current price is unavailable.');
      currentTotal = total;
      updateRemoveButtons();
      const needsReview = missing.length > 0 || data.review_required === true;
      upcoming.textContent = new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' }).format(total / 100);
      payNow.disabled = total <= 0 || needsReview || data.has_instances !== false;
      const warning = needsReview ? 'Billing records are incomplete and require review.' : data.has_instances === true ? 'Delete all your instances, including stopped instances, before paying now.' : data.has_instances !== false ? 'Unable to check your instances. Please try again later.' : '';
      billingWarning.hidden = !warning;
      billingWarning.textContent = warning;
    } catch (error) { if (requestId !== upcomingRequest) return; currentTotal = null; updateRemoveButtons(); payNow.disabled = true; billingWarning.hidden = true; upcoming.textContent = error.message || 'Recorded usage is unavailable.'; }
  }
  async function loadBillingHistory() {
    historyPanel.textContent = 'Loading invoices…';
    try {
      const { invoices } = await api('/payment/invoices');
      historyPanel.replaceChildren();
      if (!invoices.length) { const empty = document.createElement('p'); empty.textContent = 'No invoices yet.'; historyPanel.append(empty); }
      const statuses = { draft: 'Draft — under review', open: 'Awaiting payment', paid: 'Paid', void: 'Voided', uncollectible: 'Uncollectible' };
      for (const invoice of invoices) {
        const row = document.createElement('div'); row.className = 'payment-invoice';
        const label = document.createElement('span');
        const date = invoice.month || `Issued ${new Date(invoice.created * 1000).toISOString().slice(0, 10)}`;
        const format = new Intl.NumberFormat('en-IE', { style: 'currency', currency: invoice.currency.toUpperCase() });
        const digits = format.resolvedOptions().maximumFractionDigits;
        label.textContent = `${date} — ${format.format(invoice.total / (10 ** digits))} — ${statuses[invoice.status]}`;
        row.append(label);
        if (invoice.url && invoice.status !== 'draft') {
          let url;
          try { url = new URL(invoice.url); } catch { /* Skip invalid invoice links. */ }
          if (url?.protocol === 'https:' && url.hostname === 'invoice.stripe.com') {
            const link = document.createElement('a'); link.href = url.href; link.target = '_blank'; link.rel = 'noopener noreferrer';
            const label = invoice.status === 'open' ? 'View or pay invoice' : 'View invoice';
            link.className = 'icon-btn payment-invoice-view'; link.setAttribute('aria-label', label); link.title = label;
            link.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z"></path><circle cx="12" cy="12" r="3"></circle></svg>';
            row.append(link);
          }
        }
        historyPanel.append(row);
      }
    } catch (error) {
      historyPanel.replaceChildren();
      const text = document.createElement('p'); text.textContent = error.message || 'Invoices are unavailable.';
      historyPanel.append(text, button('Retry', loadBillingHistory));
    }
  }
  async function loadUsageHistory() {
    try {
      const data = await api('/payment/history');
      usagePanel.replaceChildren();
      if (!data.periods.length) {
        const empty = document.createElement('p'); empty.textContent = 'No past monthly usage recorded yet.'; usagePanel.append(empty);
      }
      for (const period of data.periods) {
        const entry = document.createElement('details');
        const title = document.createElement('summary');
        title.textContent = period.unavailable ? `${period.month}: estimate unavailable` : `${period.month}: estimated ${new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' }).format(period.total_cents / 100)}`;
        entry.append(title);
        if (period.unavailable) {
          const warning = document.createElement('p'); warning.textContent = 'This month requires review.'; entry.append(warning);
        } else {
          const list = document.createElement('ul');
          for (const line of period.lines) {
            const item = document.createElement('li');
            item.textContent = `${line.template} (${line.profile}): peak ${line.count} × ${new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' }).format(line.monthly_price_cents / 100)} = ${new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' }).format(line.amount_cents / 100)}`;
            list.append(item);
          }
          entry.append(list);
          if (period.missing_dates.length) { const warning = document.createElement('p'); warning.textContent = `Incomplete: ${period.missing_dates.length} daily check(s) are missing; the peak may be higher.`; entry.append(warning); }
        }
        usagePanel.append(entry);
      }
    } catch (error) { usagePanel.textContent = error.message || 'Usage estimates are unavailable.'; }
  }
  async function refresh() {
    const data = await api('/payment/cards');
    cards.replaceChildren();
    if (!data.cards.length) cards.textContent = 'No cards saved yet.';
    for (const card of data.cards) {
      const row = document.createElement('div'); row.className = 'payment-card';
      const info = document.createElement('div'); info.className = 'payment-card-info';
      const label = document.createElement('div'); label.className = 'payment-card-details';
      const description = document.createElement('span'); description.textContent = `${card.brand} •••• ${card.last4} — expires ${card.exp_month}/${card.exp_year}`; label.append(description);
      if (card.default) { const badge = document.createElement('span'); badge.className = 'payment-default-badge'; badge.textContent = 'Default'; label.append(badge); }
      info.append(label);
      const billing = card.billing || {}; const address = billing.address || {};
      const addressParts = [address.line1, address.line2, [address.postal_code, address.city].filter(Boolean).join(' '), address.state, address.country].filter(Boolean);
      if (billing.name || billing.email || addressParts.length) {
        const cardBilling = document.createElement('div'); cardBilling.className = 'payment-card-billing';
        const title = document.createElement('strong'); title.textContent = 'Card billing details'; cardBilling.append(title);
        for (const value of [billing.name, billing.email, addressParts.join(', ')].filter(Boolean)) { const line = document.createElement('span'); line.textContent = value; cardBilling.append(line); }
        info.append(cardBilling);
      }
      row.append(info);
      const actions = document.createElement('div'); actions.className = 'payment-card-actions';
      if (!card.default) actions.append(button('Make default', () => action('/payment/cards/default', { id: card.id }, 'Default card updated.')));
      const copyBilling = button('Use for invoices', () => {
        for (const key of ['name', 'email']) form.elements[key].value = billing[key] || '';
        for (const key of ['line1', 'line2', 'city', 'state', 'postal_code', 'country']) form.elements[key].value = address[key] || '';
        message.textContent = 'Card details copied. Review and save the invoice billing details.';
        form.elements.name.focus();
      });
      copyBilling.disabled = !billing.name && !billing.email && !addressParts.length;
      actions.append(copyBilling);
      const remove = button('Remove', () => { if (currentTotal === 0 && confirm('Remove this card?')) action('/payment/cards/remove', { id: card.id }, 'Card removed.'); });
      remove.className = 'icon-btn icon-btn-danger payment-card-remove';
      remove.setAttribute('aria-label', 'Remove');
      remove.title = 'Remove card';
      remove.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"></path><path d="M8 6V4h8v2"></path><path d="M19 6l-1 14H6L5 6"></path><path d="M10 11v5"></path><path d="M14 11v5"></path></svg>';
      actions.append(remove);
      row.append(actions); cards.append(row);
    }
    updateRemoveButtons();
    const billing = data.billing || {}; const address = billing.address || {};
    for (const key of ['name', 'email']) form.elements[key].value = billing[key] || '';
    for (const key of ['line1', 'line2', 'city', 'state', 'postal_code', 'country']) form.elements[key].value = address[key] || '';
  }
  async function action(url, body, success) { try { message.textContent = 'Working…'; await api(url, body); await refresh(); message.textContent = success; } catch (error) { message.textContent = error.message; } }
  add.addEventListener('click', async () => { add.disabled = true; try { const result = await api('/payment/setup', {}); window.location.assign(result.url); } catch (error) { message.textContent = error.message; add.disabled = false; } });
  form.addEventListener('submit', (event) => { event.preventDefault(); action('/payment/billing', Object.fromEntries(new FormData(form)), 'Billing details saved.'); });
  payNow.addEventListener('click', async () => {
    payNow.disabled = true;
    try {
      const result = await api('/payment/pay-now', {});
      if (result.url) {
        const url = new URL(result.url);
        if (url.protocol !== 'https:' || url.hostname !== 'invoice.stripe.com') throw new Error('Stripe payment page is unavailable.');
        window.location.assign(url.href);
      } else { message.textContent = 'No outstanding invoice to pay.'; await loadUpcoming(); }
    } catch (error) { message.textContent = error.message; await loadUpcoming(); }
  });
  async function init() {
    try {
      await api('/payment/customer', {});
      const params = new URLSearchParams(location.search);
      if (params.has('session_id')) { await api('/payment/setup/confirm', { session_id: params.get('session_id') }); message.textContent = 'Card verified and saved.'; }
      else if (params.has('cancelled')) message.textContent = 'Card setup cancelled.';
      history.replaceState(null, '', location.pathname);
      await refresh(); await Promise.all([loadUpcoming(), loadBillingHistory()]); add.disabled = false; save.disabled = false;
    } catch (error) { message.textContent = error.message; cards.textContent = 'Payment methods could not be loaded.'; }
  }
  window.addEventListener('pageshow', () => { loadUpcoming(); loadBillingHistory(); });
  loadUsageHistory();
  init();
})();
