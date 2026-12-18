const { test } = require('@playwright/test');
const { runAssistantProject } = require('./assistant-project-flow.cjs');

test('OpenAI assistant imports a ZIP, releases it, and starts the REST application', async ({ page }) => {
  await runAssistantProject(page, 'openai', { update: false });
});

test('OpenAI assistant updates the deployed REST application from a new ZIP', async ({ page }) => {
  await runAssistantProject(page, 'openai');
});
