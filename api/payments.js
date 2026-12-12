const fs = require('fs');
const path = require('path');

// Kept outside app-state.json so configuration exports and public APIs never contain the key.
function createStripeSettings({ dataPath, fetchImpl = globalThis.fetch }) {
  const file = path.join(dataPath, 'stripe-settings.json');
  function read() {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      return value && typeof value === 'object' ? value : {};
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw error;
    }
  }
  function status() {
    const settings = read();
    return { configured: Boolean(settings.secretKey), mode: settings.mode || null, account_id: settings.accountId || null };
  }
  async function verify(secretKey) {
    const key = String(secretKey || '').trim();
    if (!/^(sk|rk)_(test|live)_[A-Za-z0-9]+$/.test(key) || key.length > 255) {
      const error = new Error('Enter a valid Stripe secret or restricted API key.'); error.status = 400; throw error;
    }
    let response;
    try {
      response = await fetchImpl('https://api.stripe.com/v1/account', {
        headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10000),
      });
    } catch {
      const error = new Error('Could not connect to Stripe. Try again.'); error.status = 502; throw error;
    }
    if (!response.ok) {
      const error = new Error(response.status === 401 || response.status === 403
        ? 'Stripe rejected the key or its permissions. Check the key and try again.'
        : 'Stripe could not verify the account. Try again.');
      error.status = response.status === 401 || response.status === 403 ? 400 : 502; throw error;
    }
    const account = await response.json();
    if (!/^acct_[A-Za-z0-9]+$/.test(String(account.id || ''))) {
      const error = new Error('Stripe returned an invalid account response.'); error.status = 502; throw error;
    }
    return { configured: true, mode: key.split('_')[1], account_id: account.id };
  }
  async function save(secretKey) {
    const verified = await verify(secretKey);
    const key = String(secretKey).trim();
    const settings = { secretKey: key, mode: verified.mode, accountId: verified.account_id };
    fs.mkdirSync(dataPath, { recursive: true });
    const temp = path.join(dataPath, `.stripe-settings-${require('crypto').randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temp, JSON.stringify(settings), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
    } finally {
      try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return status();
  }
  return { read, status, save, verify };
}

function registerPaymentSettingsRoutes(app, { authorization, dataPath, publicPath, fetchImpl }) {
  const settings = createStripeSettings({ dataPath, fetchImpl });
  const admin = authorization.requireProtectedAdmin;
  app.get('/admin/payments', admin, (_req, res) => res.redirect('/admin?action=payments'));
  app.get('/admin/payment-settings', admin, (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(settings.status()); } catch { res.status(500).json({ detail: 'Unable to read payment settings.' }); }
  });
  app.post('/admin/payment-settings/test', admin, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!req.is('application/json')) return res.status(415).json({ detail: 'JSON is required.' });
    const origin = req.get('origin');
    if (origin) {
      try { if (new URL(origin).host !== req.get('host')) return res.status(403).json({ detail: 'Invalid request origin.' }); }
      catch { return res.status(403).json({ detail: 'Invalid request origin.' }); }
    }
    try {
      const key = String(req.body?.secret_key || '').trim() || settings.read().secretKey;
      if (!key) return res.status(400).json({ detail: 'Enter or save a Stripe API key first.' });
      return res.json(await settings.verify(key));
    } catch (error) { return res.status(error.status || 500).json({ detail: error.status ? error.message : 'Unable to test Stripe settings.' }); }
  });
  app.post('/admin/payment-settings', admin, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!req.is('application/json')) return res.status(415).json({ detail: 'JSON is required.' });
    const origin = req.get('origin');
    if (origin) {
      try { if (new URL(origin).host !== req.get('host')) return res.status(403).json({ detail: 'Invalid request origin.' }); }
      catch { return res.status(403).json({ detail: 'Invalid request origin.' }); }
    }
    try { return res.json(await settings.save(req.body?.secret_key)); }
    catch (error) { return res.status(error.status || 500).json({ detail: error.status ? error.message : 'Unable to save payment settings.' }); }
  });
  return settings;
}

module.exports = { createStripeSettings, registerPaymentSettingsRoutes };
