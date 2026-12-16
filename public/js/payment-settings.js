(() => {
  const form = document.getElementById('stripe-settings-form');
  const status = document.getElementById('stripe-status');
  const message = document.getElementById('stripe-message');
  const input = document.getElementById('stripe-secret');
  const testButton = document.getElementById('testStripeBtn');
  function show(data) {
    status.textContent = data.configured ? `Connected: ${data.account_id} (${data.mode} mode)` : 'No Stripe account configured.';
    status.classList.toggle('stripe-connected', Boolean(data.configured));
  }
  async function load() {
    try {
      const response = await fetch('/admin/payment-settings', { cache: 'no-store' });
      if (!response.ok) throw new Error('Unable to load payment settings.');
      show(await response.json());
    } catch (error) { status.textContent = error.message; }
  }
  testButton.addEventListener('click', async () => {
    testButton.disabled = true;
    testButton.textContent = 'Testing Stripe…';
    try {
      const response = await fetch('/admin/payment-settings/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret_key: input.value }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.detail || 'Stripe test failed.');
      setNotice(`Stripe connection successful: ${data.account_id} (${data.mode} mode)`, 'success');
      if (!input.value) show(data);
    } catch (error) { setNotice(`Stripe test failed: ${error.message}`, 'error', false); }
    finally { testButton.disabled = false; testButton.textContent = 'Test Stripe account'; }
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = form.querySelector('button');
    button.disabled = true;
    message.textContent = 'Verifying with Stripe…';
    try {
      const response = await fetch('/admin/payment-settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret_key: input.value }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.detail || 'Unable to save payment settings.');
      input.value = '';
      show(data);
      message.textContent = 'Stripe account verified and saved.';
    } catch (error) { message.textContent = error.message; }
    finally { button.disabled = false; }
  });
  window.loadPaymentSettings = load;
})();
