const { defineConfig, devices } = require("@playwright/test");
const path = require('node:path');
const os = require('node:os');

// Isolate the test server from locally running SaaShup or agent services.
const testPort = 18987;
const testBaseUrl = `http://127.0.0.1:${testPort}`;

module.exports = defineConfig({
  testDir: "./tests/e2e",
  timeout: 30_000,
  reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],
  expect: {
    timeout: 30_000,
  },
  use: {
    baseURL: testBaseUrl,
    trace: "on-first-retry",
  },
  webServer: {
    command: `env -i PATH="$PATH" DATAPATH="${path.join(os.tmpdir(), `saashup-e2e-${process.pid}`)}" APP_OWNER_EMAIL=contact@saashup.com OPERATION_TIMEOUT_SECONDS=60 REGISTRY_WEBHOOK_SECRET=secret PUBLIC_IMAGE=true ENABLE_EDITOR=1 LOCAL_DEV_EMAIL=demo@local.test OIDC_ENABLED=false PORT=${testPort} node server.js`,
    url: `${testBaseUrl}/admin.html`,
    reuseExistingServer: false,
    timeout: 30_000,
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
