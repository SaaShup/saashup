(() => {
  const message = document.getElementById('payment-message');
  const cards = document.getElementById('payment-cards');
  const add = document.getElementById('payment-add');
  const form = document.getElementById('payment-billing');
  const save = form.querySelector('button');
  const upcoming = document.getElementById('upcoming-bill');
  const historyPanel = document.getElementById('billing-history');
  async function api(url, body) {
    const response = await fetch(url, body === undefined ? { headers: { Accept: 'application/json' } } : { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || 'Payment request failed.');
    return data;
  }
  function button(label, fn) { const element = document.createElement('button'); element.type = 'button'; element.className = 'btn btn-secondary'; element.textContent = label; element.addEventListener('click', fn); return element; }
  async function loadUpcoming() {
    try {
      const data = await api('/payment/upcoming');
      upcoming.replaceChildren();
      if (!data.snapshot_dates.length) {
        upcoming.textContent = `No daily usage checks have been recorded for this month. The next billing period starts ${data.next_billing_date} (UTC). Automatic billing is not yet enabled; no invoice has been scheduled.`;
        return;
      }
      const summary = document.createElement('p');
      summary.textContent = `Recorded peak for ${data.month}: ${new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' }).format(data.total_cents / 100)}`;
      upcoming.append(summary);
      const method = document.createElement('p');
      method.textContent = 'The estimate uses each template’s highest daily running count for the month. Checks use UTC.';
      upcoming.append(method);
      if (data.lines.length) {
        const list = document.createElement('ul');
        for (const line of data.lines) {
          const item = document.createElement('li');
          item.textContent = `${line.template} (${line.profile}): peak ${line.count} × ${new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' }).format(line.monthly_price_cents / 100)} = ${new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' }).format(line.amount_cents / 100)}`;
          list.append(item);
        }
        upcoming.append(list);
      }
      const note = document.createElement('p');
      note.textContent = data.missing_dates.length ? `Incomplete: ${data.missing_dates.length} daily check(s) are missing. The peak and amount may be higher.` : 'Based on the highest daily checks this month; the amount may increase.';
      upcoming.append(note);
      const billing = document.createElement('p');
      billing.textContent = `Period ends ${data.next_billing_date} (UTC). Automatic billing is not yet enabled; no invoice has been scheduled.`;
      upcoming.append(billing);
    } catch (error) { upcoming.textContent = error.message || 'Recorded usage is unavailable.'; }
  }
  async function loadBillingHistory() {
    try {
      const data = await api('/payment/history');
      historyPanel.replaceChildren();
      const note = document.createElement('p');
      note.textContent = 'Past monthly usage estimates based on recorded daily peaks. These are not invoices or payments.';
      historyPanel.append(note);
      if (!data.periods.length) {
        const empty = document.createElement('p'); empty.textContent = 'No past monthly usage recorded yet.'; historyPanel.append(empty);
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
        historyPanel.append(entry);
      }
    } catch (error) { historyPanel.textContent = error.message || 'Billing history is unavailable.'; }
  }
  async function refresh() {
    const data = await api('/payment/cards');
    cards.replaceChildren();
    if (!data.cards.length) cards.textContent = 'No cards saved yet.';
    for (const card of data.cards) {
      const row = document.createElement('div'); row.className = 'payment-card';
      const label = document.createElement('span'); label.textContent = `${card.brand} •••• ${card.last4} — expires ${card.exp_month}/${card.exp_year}${card.default ? ' · Default' : ''}`; row.append(label);
      const actions = document.createElement('div'); actions.className = 'payment-card-actions';
      if (!card.default) actions.append(button('Make default', () => action('/payment/cards/default', { id: card.id }, 'Default card updated.')));
      actions.append(button('Remove', () => { if (confirm('Remove this card?')) action('/payment/cards/remove', { id: card.id }, 'Card removed.'); }));
      row.append(actions); cards.append(row);
    }
    const billing = data.billing || {}; const address = billing.address || {};
    for (const key of ['name', 'email']) form.elements[key].value = billing[key] || '';
    for (const key of ['line1', 'line2', 'city', 'state', 'postal_code', 'country']) form.elements[key].value = address[key] || '';
  }
  async function action(url, body, success) { try { message.textContent = 'Working…'; await api(url, body); await refresh(); message.textContent = success; } catch (error) { message.textContent = error.message; } }
  add.addEventListener('click', async () => { add.disabled = true; try { const result = await api('/payment/setup', {}); window.location.assign(result.url); } catch (error) { message.textContent = error.message; add.disabled = false; } });
  form.addEventListener('submit', (event) => { event.preventDefault(); action('/payment/billing', Object.fromEntries(new FormData(form)), 'Billing details saved.'); });
  async function init() {
    try {
      await api('/payment/customer', {});
      const params = new URLSearchParams(location.search);
      if (params.has('session_id')) { await api('/payment/setup/confirm', { session_id: params.get('session_id') }); message.textContent = 'Card verified and saved.'; }
      else if (params.has('cancelled')) message.textContent = 'Card setup cancelled.';
      history.replaceState(null, '', location.pathname);
      await refresh(); add.disabled = false; save.disabled = false;
    } catch (error) { message.textContent = error.message; cards.textContent = 'Payment methods could not be loaded.'; }
  }
  loadUpcoming();
  loadBillingHistory();
  init();
})();
