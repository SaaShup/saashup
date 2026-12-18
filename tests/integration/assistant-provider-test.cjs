const { test, expect } = require('@playwright/test');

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
  const save = async (name, selectedModel) => page.evaluate(async ({ name, selectedModel }) => {
    const result = await fetch('/admin/assistant-settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ASSISTANT_AI_PROVIDER: name, ASSISTANT_AI_MODEL: selectedModel }),
    });
    return result.status;
  }, { name, selectedModel });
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
  } finally {
    expect(await save(settings.ASSISTANT_AI_PROVIDER, settings.ASSISTANT_AI_MODEL), 'Restore assistant provider').toBe(200);
  }
}

module.exports = { withAssistantProvider };
