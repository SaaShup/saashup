const fs = require('node:fs');
const path = require('node:path');
const { parseEnv } = require('node:util');

const envFile = path.join(__dirname, '.env.integration');
let key = String(process.env.STRIPE_INTEGRATION_TEST_KEY || '').trim();
if (!key && fs.existsSync(envFile)) {
  key = String(parseEnv(fs.readFileSync(envFile, 'utf8')).STRIPE_INTEGRATION_TEST_KEY || '').trim();
}
if (!/^(sk|rk)_test_[A-Za-z0-9]+$/.test(key)) {
  console.error('integration:full requires STRIPE_INTEGRATION_TEST_KEY (a Stripe test-mode secret or restricted key) in the environment or tests/integration/.env.integration. The integration stack was not reset.');
  process.exitCode = 1;
}
