const { defineConfig, devices } = require("@playwright/test");
const fs = require('node:fs');
const path = require('node:path');
const { parseEnv } = require('node:util');

// Only load the Stripe key here; the existing integration settings continue
// to come from the caller's environment as before.
const localEnv = path.join(__dirname, '.env.integration');
if (!process.env.STRIPE_INTEGRATION_TEST_KEY && fs.existsSync(localEnv)) {
  const values = parseEnv(fs.readFileSync(localEnv, 'utf8'));
  if (values.STRIPE_INTEGRATION_TEST_KEY) process.env.STRIPE_INTEGRATION_TEST_KEY = values.STRIPE_INTEGRATION_TEST_KEY;
}

module.exports = defineConfig({
  testDir: ".",
  globalSetup: require.resolve('./wait-for-auth'),
  timeout: 120_000,
  reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],
  expect: {
    timeout: 120_000,
  },
  use: {
    baseURL: process.env.INTEGRATION_APP_URL || "http://127.0.0.1:3000",
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "integration-chromium",
      testIgnore: [/zz-assistant-project\.spec\.js$/, /zzz-anthropic\.spec\.js$/],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "integration-assistant",
      testMatch: /zz-assistant-project\.spec\.js$/,
      dependencies: ["integration-chromium"],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "integration-anthropic",
      testMatch: /zzz-anthropic\.spec\.js$/,
      dependencies: ["integration-assistant"],
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
