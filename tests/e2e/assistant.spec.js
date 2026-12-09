const { test, expect } = require('@playwright/test');

async function mockAssistant(page) {
  const calls = [];
  await page.route('**/session/user', (route) => route.fulfill({ json: { name: 'Alice Owner', email: 'alice@example.com', admin: true, public_image: false } }));
  await page.route('**/assistant/mcp', (route) => {
    const request = route.request().postDataJSON();
    const tools = ['get_instances', 'get_templates', 'get_version', 'get_session_user', 'post_restart', 'post_delete'];
    let result;
    if (request.method === 'tools/list') result = { tools: tools.map((name) => ({ name, inputSchema: { type: 'object', properties: {} } })) };
    else {
      calls.push(request.params);
      const body = request.params.name === 'get_instances' ? [{ instance: 'alpha.example.com', status: 'running' }] : request.params.name === 'post_restart' ? { status: 'finished', events: ['requested', 'ready'] } : {};
      result = { content: [{ type: 'text', text: JSON.stringify({ status: 200, body: JSON.stringify(body) }) }] };
    }
    return route.fulfill({ json: { jsonrpc: '2.0', id: request.id, result } });
  });
  return calls;
}

async function send(page, text) {
  await page.getByLabel('Message').fill(text);
  await page.getByLabel('Message').press('Enter');
}

test('lists instances and immediately acts on an exact listed instance', async ({ page }) => {
  const calls = await mockAssistant(page);
  await page.goto('/assistant');
  await expect(page.getByLabel('Message')).toBeEnabled();
  await expect(page.locator('.model-panel')).toHaveCount(0);
  await send(page, 'can  you list my instances ?');
  await expect(page.locator('#conversation')).toContainText('alpha.example.com');
  await expect(page.locator('#conversation')).toContainText('Activity: Listing instances — response received.');
  await send(page, 'restart alpha.example.com');
  await expect(page.locator('#conversation')).toContainText('Restart completed');
  await expect(page.locator('#conversation')).toContainText('Activity: restart instance — response received.');
  expect(calls.map((call) => call.name)).toEqual(['get_instances', 'post_restart']);
  expect(calls[1].arguments.body).toEqual({ instance: 'alpha.example.com', restart_mode: 'instance', operate_action: 'restart', wait: true });
});

test('ambiguous requests do not execute actions and explicit deletion runs immediately', async ({ page }) => {
  const calls = await mockAssistant(page);
  await page.goto('/assistant');
  await expect(page.getByLabel('Message')).toBeEnabled();
  await send(page, 'restart alpha.example.com');
  await expect(page.locator('#conversation')).toContainText('list your instances first');
  await send(page, 'list my instances');
  await expect(page.locator('#conversation')).toContainText('alpha.example.com');
  await send(page, 'delete alpha.example.com');
  await expect(page.locator('#conversation')).toContainText('Request completed.');
  expect(calls.map((call) => call.name)).toEqual(['get_instances', 'post_delete']);
  expect(calls[1].arguments.body).toEqual({ instance: 'alpha.example.com', delete_mode: 'instance' });
});

test('retries tool connection and keeps account navigation', async ({ page }) => {
  let attempts = 0;
  await page.route('**/session/user', (route) => route.fulfill({ json: { name: 'Alice', email: 'alice@example.com', admin: true } }));
  await page.route('**/assistant/mcp', (route) => {
    attempts++;
    return attempts === 1 ? route.fulfill({ status: 503 }) : route.fulfill({ json: { jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'get_instances', inputSchema: {} }] } } });
  });
  await page.goto('/assistant');
  await expect(page.locator('#connectionError')).toContainText('SaaShup tools unavailable');
  await expect(page.getByRole('button', { name: 'Retry connection' })).toBeEnabled();
  await page.getByRole('button', { name: 'Retry connection' }).click();
  await expect(page.getByLabel('Message')).toBeEnabled();
  await expect(page.locator('#connectionError')).toBeHidden();
  await expect(page.locator('#authUser')).toContainText('Alice');
  await expect(page.getByRole('link', { name: 'Admin' })).toBeVisible();
});


test('shows activity while a request is running and reports failure', async ({ page }) => {
  let release;
  await page.route('**/assistant/mcp', async (route) => {
    const request = route.request().postDataJSON();
    if (request.method === 'tools/list') return route.fulfill({ json: { jsonrpc: '2.0', id: request.id, result: { tools: [{ name: 'get_instances', inputSchema: {} }] } } });
    await new Promise((resolve) => { release = resolve; });
    return route.fulfill({ json: { jsonrpc: '2.0', id: request.id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ status: 403, body: '{}' }) }] } } });
  });
  await page.goto('/assistant');
  await expect(page.getByLabel('Message')).toBeEnabled();
  await send(page, 'list my instances');
  await expect(page.locator('#conversation')).toContainText('Activity: Listing instances…');
  await expect.poll(() => typeof release).toBe('function');
  release();
  await expect(page.locator('#conversation')).toContainText('Activity: Listing instances — request failed.');
  await expect(page.locator('#conversation')).toContainText('The request failed (HTTP 403).');
});


test('recognizes follow-up and question forms when listing instances', async ({ page }) => {
  const calls = await mockAssistant(page);
  await page.goto('/assistant');
  await expect(page.getByLabel('Message')).toBeEnabled();
  for (const [index, text] of ['list my instances again ?', 'what are my instances ?', 'lits my instnces'].entries()) {
    await send(page, text);
    await expect(page.locator('.message.assistant')).toHaveCount(index + 1);
    await expect(page.locator('.message.assistant').last()).toContainText('alpha.example.com');
  }
  expect(calls.map((call) => call.name)).toEqual(['get_instances', 'get_instances', 'get_instances']);
});
