const { test, expect, request } = require('@playwright/test');

// Select a real provider for the duration of a test and restore the admin settings.
async function withAssistantProvider(page, provider, run) {
  const response = await page.request.get('/admin/assistant-settings');
  expect(response.ok(), 'Read assistant settings').toBeTruthy();
  const settings = await response.json();
  const anthropic = provider === 'anthropic';
  const label = anthropic ? 'Anthropic' : 'OpenAI';
  test.skip(!settings[anthropic ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'], `Configure an ${label} API key to run this test.`);
  const model = (anthropic ? process.env.INTEGRATION_ANTHROPIC_TEST_MODEL : process.env.INTEGRATION_OPENAI_TEST_MODEL)
    || (settings.ASSISTANT_AI_PROVIDER === provider && settings.ASSISTANT_AI_MODEL)
    || (anthropic ? 'claude-haiku-4-5' : 'gpt-4.1-mini');
  const origin = new URL(page.url()).origin;
  const settingsRequest = await request.newContext({ baseURL: origin, storageState: await page.context().storageState(), extraHTTPHeaders: { Origin: origin, 'Sec-Fetch-Site': 'same-origin' } });
  const save = async (name, selectedModel) => (await settingsRequest.post('/admin/assistant-settings', {
    data: { ASSISTANT_AI_PROVIDER: name, ASSISTANT_AI_MODEL: selectedModel }, timeout: 10_000,
  })).status();
  let originalError;
  try {
    expect(await save(provider, model), `Select ${label}`).toBe(200);
    await page.goto('/assistant');
    const prompt = page.getByLabel('Message');
    await expect(prompt).toBeEnabled();
    await expect(page.locator('#assistantMode')).toContainText(label);
    await page.getByRole('button', { name: 'Clear chat' }).click();
    await prompt.fill('Say hello in one short sentence.');
    await prompt.press('Enter');
    const reply = page.locator('.message.assistant').last();
    await expect.poll(async () => {
      const error = page.locator('.message.error').last();
      if (await error.count()) throw new Error(`${label} request failed: ${await error.innerText()}`);
      return (await reply.count()) ? (await reply.innerText()).trim() : '';
    }, { timeout: 60_000 }).not.toBe('');
    await expect(page.getByRole('status').filter({ hasText: 'Activity: Response received.' })).toBeVisible({ timeout: 60_000 });
    await run();
  } catch (error) {
    originalError = error;
    throw error;
  } finally {
    try {
      expect(await save(settings.ASSISTANT_AI_PROVIDER, settings.ASSISTANT_AI_MODEL), 'Restore assistant provider').toBe(200);
    } catch (error) {
      if (!originalError) throw error;
      test.info().annotations.push({ type: 'cleanup warning', description: `Could not restore assistant provider: ${error.message}` });
    } finally { await settingsRequest.dispose(); }
  }
}

module.exports = { withAssistantProvider };
