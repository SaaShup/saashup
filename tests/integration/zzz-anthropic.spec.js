const { test } = require('@playwright/test');
const { runAssistantProject } = require('./assistant-project-flow.cjs');

test('Anthropic assistant imports and updates the REST application from ZIP archives', async ({ page }) => {
  await runAssistantProject(page, 'anthropic');
});
