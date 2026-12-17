const { test, expect } = require('@playwright/test');

test('signed-in user can chat with OpenAI', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto('/login');
  await page.locator('#username').fill('admin');
  await page.locator('#password').fill('saashup');
  await page.locator('#kc-login').click();
  await page.waitForURL(/\/$/);
  const settingsResponse = await page.request.get('/admin/assistant-settings');
  expect(settingsResponse.ok()).toBeTruthy();
  const settings = await settingsResponse.json();
  const providers = [
    { name: 'openai', label: 'OpenAI', enabled: settings.OPENAI_API_KEY, model: process.env.INTEGRATION_OPENAI_TEST_MODEL || (settings.ASSISTANT_AI_PROVIDER === 'openai' && settings.ASSISTANT_AI_MODEL) || 'gpt-4.1-mini' },
  ].filter(provider => provider.enabled);
  test.skip(!providers.length, 'Configure an OpenAI API key to run the real AI test.');
  const saveSettings = async (provider, model) => page.evaluate(async ({ provider, model }) => {
    const response = await fetch('/admin/assistant-settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ASSISTANT_AI_PROVIDER: provider, ASSISTANT_AI_MODEL: model }) });
    return response.status;
  }, { provider, model });
  const failures = [];
  try {
    for (const provider of providers) {
      try {
        expect(await saveSettings(provider.name, provider.model), `Select ${provider.label}`).toBe(200);
        await page.goto('/assistant');
        const prompt = page.getByLabel('Message');
        await expect(prompt).toBeEnabled();
        await expect(page.locator('#assistantMode')).toContainText(provider.label);
        await page.getByRole('button', { name: 'Clear chat' }).click();
        await prompt.fill('Say hello in one short sentence.');
        await prompt.press('Enter');
        const reply = page.locator('.message.assistant').last();
        await expect.poll(async () => {
          const error = page.locator('.message.error').last();
          if (await error.count()) throw new Error(`Assistant request failed: ${await error.innerText()}`);
          return (await reply.count()) ? (await reply.innerText()).trim() : '';
        }, { timeout: 60_000 }).not.toBe('');
        await expect(page.getByRole('status').filter({ hasText: 'Activity: Response received.' })).toBeVisible({ timeout: 60_000 });
      } catch (error) { failures.push(`${provider.label}: ${error.message}`); }
    }
  } finally {
    expect(await saveSettings(settings.ASSISTANT_AI_PROVIDER, settings.ASSISTANT_AI_MODEL), 'Restore assistant provider').toBe(200);
  }
  expect(failures, 'AI provider checks').toEqual([]);
});

test('a customer can only use the browser creation tool for a template order', async ({ page }) => {
  await page.goto('/login');
  await page.locator('#username').fill('demo');
  await page.locator('#password').fill('saashup');
  await page.locator('#kc-login').click();
  await page.waitForURL(/\/$/);
  const result = await page.evaluate(async () => {
    const call = async (method, params = {}) => {
      const response = await fetch('/assistant/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      return response.json();
    };
    return {
      tools: await call('tools/list'),
      rejected: await call('tools/call', { name: 'post_create', arguments: { body: { instance: 'demo', enroll_request: true } } }),
    };
  });
  expect(result.tools.result.tools.map(tool => tool.name)).toContain('post_create');
  expect(result.rejected.result.isError).toBe(true);
});
