const { test, expect } = require("@playwright/test");
const fs = require("fs");
const path = require("path");

const repoRoot = path.resolve(__dirname, "../..");
const packageJson = require(path.join(repoRoot, "package.json"));
const appVersion = `v${packageJson.version}`;

async function openAdmin(page, config = {}, templates = {}, instances = [
  { instance: "guide-app", networks: ["bridge", "traefik-net"] },
], handleLogs, pagePath = "/admin.html") {
  let templateStore = templates;

  // Page-specific routes take precedence, so tests can model their own limits.
  await page.context().route('**/order/limit**', route => route.fulfill({ json: { used: 0, total_used: 0, max: 1, remaining: 1, reached: false, instances: [] } }));

  await page.unroute("**/config").catch(() => {});
  await page.route("**/config", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(config),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: "{}",
    });
  });

  await page.route("**/logs", async (route) => {
    if (handleLogs) {
      await handleLogs(route);
      return;
    }

    await route.fulfill({
      status: route.request().method() === "DELETE" ? 204 : 200,
      contentType: "text/plain",
      body: "",
    });
  });

  await page.route("**/templates**", async (route) => {
    if (route.request().method() === "POST") {
      templateStore = JSON.parse(route.request().postData() || "{}");
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(templateStore),
    });
  });

  await page.route("**/registry-webhook-secret", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ secret: "hook-secret" }),
    });
  });

  await page.route("**/admin/assistant-settings", async (route) => {
    const defaults = { ASSISTANT_AI_PROVIDER: "openai", ASSISTANT_AI_MODEL: "model", OPENAI_API_KEY: true, ANTHROPIC_API_KEY: false, ASSISTANT_OPENAI_BASE_URL: "", ASSISTANT_DAILY_REQUEST_LIMIT: "100", ASSISTANT_MAX_OUTPUT_TOKENS: "1024" };
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(defaults) });
  });

  await page.route("**/admin/environment", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        variables: [
          { name: "NODE_ENV", value: "production" },
          { name: "PUBLIC_IMAGE", value: "false" },
        ],
      }),
    });
  });

  await page.route("**/instances?**", async (route) => {
    const body = typeof instances === "function" ? instances(route) : instances;

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  });

  await page.goto(pagePath);
  await page.waitForSelector("body:not(.app-booting)");
  // The mobile sidebar is hidden until opened; leave it closed for page snapshots.
  for (const section of await page.locator(".nav-section-label").all()) {
    if (await section.isVisible() && await section.getAttribute("aria-expanded") === "false") await section.click();
  }
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (!sessionStorage.getItem("__test_storage_cleared__")) {
      localStorage.clear();
      sessionStorage.setItem("__test_storage_cleared__", "true");
    }
  });
  await page.route("**/config", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: "{}",
    });
  });
  await page.goto("/admin.html");
  await expect(page.locator("#form-title")).toHaveText("Config");
  for (const section of await page.locator(".nav-section-label").all()) await section.click();
});

module.exports = { test, expect, fs, openAdmin, appVersion, packageJson };
