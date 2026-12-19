const { test, expect } = require('@playwright/test');

async function mockAssistant(page) {
  const calls = [];
  await page.route('**/config', route => route.fulfill({ json: { profiles: { primary: { saashup_visible: true, domain: 'example.test' } }, profile: 'primary' } }));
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

test('shows account navigation counts and the image enrollment limit', async ({ page }) => {
  await mockAssistant(page);
  await page.route('**/order/limit', route => route.fulfill({ json: { used: 2, total_used: 2 } }));
  await page.route('**/enroll/limit**', route => route.fulfill({ json: route.request().url().includes('owner_only=false')
    ? { instances: [{ instance: 'one' }, { instance: 'two' }, { instance: 'three' }] }
    : { used: 1, max: 1, reached: true, instances: [{ instance: 'one' }] } }));
  await page.goto('/assistant');
  await expect(page.locator('a[href="/order"] .navigation-count')).toHaveText('2');
  await expect(page.locator('a[href="/enroll"] .navigation-count')).toHaveText('1');
  await expect(page.locator('a[href="/enroll"] .navigation-count')).toHaveClass(/limit-reached/);
  await expect(page.locator('a[href="/catalog"] .navigation-count')).toHaveText('3');
  await expect(page.locator('a[href="/catalog"] .navigation-count')).not.toHaveClass(/limit-reached/);
});

test('marks instance count red only when all available templates are at their limits', async ({ page }) => {
  await mockAssistant(page);
  let secondReached = false;
  await page.route('**/order/limit**', route => {
    const template = new URL(route.request().url()).searchParams.get('template');
    return route.fulfill({ json: template ? { reached: template === 'one' || secondReached } : { used: 2, total_used: 2 } });
  });
  await page.route('**/enroll/limit**', route => route.fulfill({ json: route.request().url().includes('owner_only=false')
    ? { instances: ['one', 'two'].map(instance => ({ instance, image: 'app', version: 'v1', profile: 'default' })) }
    : { used: 1, max: 2, reached: false, instances: [] } }));
  await page.goto('/assistant');
  const badge = page.locator('a[href="/order"] .navigation-count');
  await expect(badge).toHaveText('2');
  await expect(badge).not.toHaveClass(/limit-reached/);
  secondReached = true;
  await page.evaluate(() => window.dispatchEvent(new Event('saashup:inventory-changed')));
  await expect(badge).toHaveClass(/limit-reached/);
  secondReached = false;
  await page.evaluate(() => window.dispatchEvent(new Event('saashup:inventory-changed')));
  await expect(badge).not.toHaveClass(/limit-reached/);
});

test('makes the assistant enrollment link clickable and restores it from history', async ({ page }) => {
  await mockAssistant(page);
  await page.route('**/assistant/ai/config', route => route.fulfill({ json: { enabled: true, provider: 'openai' } }));
  await page.route('**/assistant/ai/chat', route => route.fulfill({ contentType: 'text/plain', body: 'Visit [My images / Enroll](/enroll) or /enroll. <script>alert(1)</script>' }));
  await page.goto('/assistant');
  await expect(page.getByLabel('Message')).toBeEnabled();
  await send(page, 'How do I enroll an image?');
  const reply = page.locator('.message.assistant').last();
  await expect(reply.getByRole('link', { name: 'My images / Enroll' })).toHaveAttribute('href', '/enroll');
  await expect(reply.getByRole('link', { name: '/enroll' })).toHaveAttribute('href', '/enroll');
  await expect(reply.locator('script')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.message.assistant').last().getByRole('link', { name: 'My images / Enroll' })).toHaveAttribute('href', '/enroll');
});

test('renders bold assistant text safely and restores it from history', async ({ page }) => {
  await mockAssistant(page);
  await page.route('**/assistant/ai/config', route => route.fulfill({ json: { enabled: true, provider: 'openai' } }));
  await page.route('**/assistant/ai/chat', route => route.fulfill({ contentType: 'text/plain', body: 'Choose **guide** or **[My images](/enroll)**. **<img src=x onerror=alert(1)>** Unclosed **text' }));
  await page.goto('/assistant');
  await expect(page.getByLabel('Message')).toBeEnabled();
  await send(page, 'What can I install?');
  const reply = page.locator('.message.assistant').last();
  await expect(reply.locator('strong')).toHaveCount(3);
  await expect(reply.locator('strong').first()).toHaveText('guide');
  await expect(reply.locator('strong').nth(1).getByRole('link', { name: 'My images' })).toHaveAttribute('href', '/enroll');
  await expect(reply.locator('img')).toHaveCount(0);
  await expect(reply).toContainText('Unclosed **text');
  await page.reload();
  await expect(page.locator('.message.assistant').last().locator('strong').first()).toHaveText('guide');
});

test('uses the configured AI assistant and sends prior conversation on follow-up', async ({ page }) => {
  const toolCalls = await mockAssistant(page);
  const messages = [];
  await page.route('**/assistant/ai/config', route => route.fulfill({ json: { enabled: true, provider: 'openai' } }));
  await page.route('**/assistant/ai/usage', route => route.fulfill({ json: { used: messages.length, limit: 100, remaining: 100 - messages.length } }));
  await page.route('**/assistant/ai/chat', route => {
    messages.push(route.request().postDataJSON().messages);
    return route.fulfill({ contentType: 'text/plain', body: messages.length === 1 ? 'You have one instance.' : 'It is running.' });
  });
  await page.goto('/assistant');
  await expect(page.getByLabel('Message')).toBeEnabled();
  const accountBox = await page.locator('#authUser').boundingBox();
  const clearBox = await page.getByRole('button', { name: 'Clear chat' }).boundingBox();
  expect(clearBox.y).toBeGreaterThanOrEqual(accountBox.y + accountBox.height);
  await expect(page.locator('#assistantUsageText')).toHaveText('0 of 100 used · 100 left');
  await send(page, 'How many instances do I have?');
  await expect(page.locator('.message.assistant')).toContainText('You have one instance.');
  await expect(page.locator('#assistantUsageText')).toHaveText('1 of 100 used · 99 left');
  await expect(page.getByLabel('Daily AI requests used')).toHaveAttribute('value', '1');
  await send(page, 'What is its status?');
  await expect(page.locator('.message.assistant').last()).toContainText('It is running.');
  expect(messages[1]).toEqual([
    { role: 'user', content: 'How many instances do I have?' },
    { role: 'assistant', content: 'You have one instance.' },
    { role: 'user', content: 'What is its status?' },
  ]);
  expect(toolCalls).toEqual([]);
  await page.reload();
  await expect(page.locator('.message.assistant')).toHaveCount(2);
  await expect(page.locator('.message.assistant').last()).toContainText('It is running.');
  await page.getByRole('button', { name: 'Clear chat' }).click();
  await expect(page.locator('#conversation .message')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('#conversation .message')).toHaveCount(0);
  await send(page, 'Show my instances');
  await expect(page.locator('.message.assistant').last()).toContainText('It is running.');
  expect(messages[2]).toEqual([{ role: 'user', content: 'Show my instances' }]);
});

test('requires a separate confirmation before submitting an AI-proposed action', async ({ page }) => {
  await mockAssistant(page);
  let proposed = false;
  const confirmations = [];
  await page.route('**/assistant/ai/config', route => route.fulfill({ json: { enabled: true, provider: 'openai' } }));
  await page.route('**/assistant/ai/chat', route => { proposed = true; return route.fulfill({ contentType: 'text/plain', body: 'Please confirm the deletion.' }); });
  await page.route('**/assistant/ai/pending', route => route.fulfill({ json: { actions: proposed ? [{ id: 'proposal-1', description: 'Delete instance alpha.example.com' }] : [] } }));
  await page.route('**/assistant/ai/action', route => { confirmations.push(route.request().postDataJSON()); return route.fulfill({ json: { status: 'accepted' } }); });
  await page.goto('/assistant');
  await expect(page.getByLabel('Message')).toBeEnabled();
  await send(page, 'Delete alpha.example.com');
  await expect(page.getByText('Delete instance alpha.example.com?')).toBeVisible();
  expect(confirmations).toEqual([]);
  await page.getByRole('button', { name: 'Clear chat' }).click();
  await expect(page.getByText('Delete instance alpha.example.com?')).toBeVisible();
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect(page.getByText('Delete instance alpha.example.com: Action accepted; it may still be running.')).toBeVisible();
  expect(confirmations).toEqual([{ id: 'proposal-1', confirm: true }]);
});

test('does not execute a basic assistant action when confirmation is declined', async ({ page }) => {
  const calls = await mockAssistant(page);
  page.on('dialog', dialog => dialog.dismiss());
  await page.goto('/assistant');
  await expect(page.getByLabel('Message')).toBeEnabled();
  await send(page, 'list my instances');
  await expect(page.locator('#conversation')).toContainText('alpha.example.com');
  await send(page, 'delete alpha.example.com');
  await expect(page.locator('#conversation')).toContainText('Action cancelled.');
  expect(calls.map(call => call.name)).toEqual(['get_instances']);
});

test('lists instances and confirms an action on an exact listed instance', async ({ page }) => {
  page.on('dialog', dialog => dialog.accept());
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

test('ambiguous requests do not execute actions and deletion requires confirmation', async ({ page }) => {
  page.on('dialog', dialog => dialog.accept());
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

test('administrator can upload a project ZIP', async ({ page }) => {
  await mockAssistant(page);
  let uploaded, buildComplete = false;
  await page.route('**/assistant/projects/upload?*', route => { uploaded = route.request(); return route.fulfill({ status: 201, json: { id: 'test-upload', name: 'my-project', files: 2 } }); });
  await page.route('**/assistant/projects/test-upload/repository', route => route.fulfill({ json: { name: 'my-project', created: true } }));
  await page.route('**/assistant/projects/test-upload/commit', route => route.fulfill({ json: { name: 'my-project', commit: 'a'.repeat(40), changed: true } }));
  await page.route('**/assistant/projects/test-upload/enroll', route => route.fulfill({ json: { status: 'complete', dnsName: 'my-project.example.test' } }));
  await page.route('**/assistant/projects/test-upload/release', route => route.fulfill({ json: { status: 'complete', version: 'v1.0.0' } }));
  await page.route('**/assistant/projects/test-upload/build', route => route.fulfill({ status: 202, json: { status: 'running' } }));
  await page.route('**/assistant/projects/test-upload/status', route => route.fulfill({ json: { name: 'my-project', repositoryReady: true, build: buildComplete ? { status: 'complete', image: 'registry/my-project:v1.0.0' } : { status: 'running' } } }));
  await page.goto('/assistant');
  const addZip = page.locator('#chatForm').getByRole('button', { name: 'Add project ZIP' });
  await addZip.click();
  const dialog = page.getByRole('dialog', { name: 'Add a project' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Name', { exact: true }).fill('my-project');
  await dialog.getByLabel('Project ZIP').setInputFiles({ name: 'my-project.zip', mimeType: 'application/zip', buffer: Buffer.from('zip placeholder') });
  await expect(dialog).toContainText('v1.0.0');
  await expect(dialog).toContainText('Maximum ZIP size: 50 MB');
  await dialog.getByRole('button', { name: 'Upload and deploy' }).click();
  await expect(dialog).toBeHidden();
  const progress = page.getByRole('dialog', { name: 'Deploying your project' });
  await expect(progress).toContainText('Building and publishing the image');
  await expect(progress.locator('progress')).toHaveAttribute('value', '3');
  await page.reload();
  await expect(progress).toContainText('Building and publishing the image');
  buildComplete = true;
  await expect(progress).toContainText('Image enrolled and instance created: my-project.example.test.');
  await expect(progress).toContainText('use Git to update the repository');
  await expect(progress.locator('progress')).toHaveAttribute('value', '6');
  expect(uploaded.method()).toBe('POST');
  expect(uploaded.headers()['content-type']).toBe('application/zip');
  await progress.getByRole('button', { name: 'Close' }).click();
  await expect(progress).toBeHidden();
});

test('project upload waits for profiles to load every time the dialog opens', async ({ page }) => {
  await mockAssistant(page);
  await page.goto('/assistant');
  let release;
  await page.route('**/config', async route => {
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ json: { profiles: { primary: { saashup_visible: true } } } });
  });
  const dialog = page.getByRole('dialog', { name: 'Add a project' });
  for (let attempt = 0; attempt < 2; attempt++) {
    release = undefined;
    await page.getByRole('button', { name: 'Add project ZIP' }).click();
    await expect(dialog.getByRole('button', { name: 'Upload and deploy' })).toBeDisabled();
    await expect(dialog.locator('#projectInputStatus')).toHaveText('Loading profiles…');
    await expect.poll(() => typeof release).toBe('function');
    release();
    await expect(dialog.locator('#projectProfile')).toHaveValue('primary');
    await expect(dialog.getByRole('button', { name: 'Upload and deploy' })).toBeEnabled();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
  }
});

test('shows an HTTP error when the upload is rejected before SaaShup returns JSON', async ({ page }) => {
  await mockAssistant(page);
  await page.route('**/assistant/projects/upload?*', route => route.fulfill({ status: 413, contentType: 'text/html', body: '<html>Request too large</html>' }));
  await page.goto('/assistant');
  await page.getByRole('button', { name: 'Add project ZIP' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a project' });
  await dialog.getByLabel('Name', { exact: true }).fill('my-project');
  await dialog.getByLabel('Project ZIP').setInputFiles({ name: 'app.zip', mimeType: 'application/zip', buffer: Buffer.from('zip placeholder') });
  await dialog.getByRole('button', { name: 'Upload and deploy' }).click();
  await expect(page.getByRole('dialog', { name: 'Deploying your project' })).toContainText('Unable to upload project (HTTP 413).');
});

test('updating an existing ZIP publishes a new version without enrolling another instance', async ({ page }) => {
  await mockAssistant(page);
  let enrollments = 0;
  await page.route('**/assistant/projects/upload?*', route => route.fulfill({ status: 201, json: { id: 'existing-upload', name: 'my-project' } }));
  await page.route('**/assistant/projects/existing-upload/repository', route => route.fulfill({ json: { name: 'my-project', created: false, deployment: { mode: 'update', profile: 'primary' } } }));
  await page.route('**/assistant/projects/existing-upload/commit', route => route.fulfill({ json: { commit: 'a'.repeat(40) } }));
  await page.route('**/assistant/projects/existing-upload/build', route => route.fulfill({ status: 202, json: { status: 'running' } }));
  await page.route('**/assistant/projects/existing-upload/status', route => route.fulfill({ json: { deployment: { mode: 'update', profile: 'primary' }, build: { status: 'complete' } } }));
  await page.route('**/assistant/projects/existing-upload/release', route => route.fulfill({ json: { status: 'complete', version: 'v1.1.0' } }));
  await page.route('**/assistant/projects/existing-upload/enroll', route => { enrollments++; return route.fulfill({ status: 500 }); });
  await page.goto('/assistant');
  await page.getByRole('button', { name: 'Add project ZIP' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a project' });
  await dialog.getByLabel('Name', { exact: true }).fill('my-project');
  await dialog.getByLabel('Project ZIP').setInputFiles({ name: 'app.zip', mimeType: 'application/zip', buffer: Buffer.from('zip') });
  await dialog.getByRole('button', { name: 'Upload and deploy' }).click();
  await expect(page.getByRole('dialog', { name: 'Deploying your project' })).toContainText('Image v1.1.0 published. Forgejo will notify SaaShup to upgrade existing instances.');
  expect(enrollments).toBe(0);
});

test('buyers do not see the add project button', async ({ page }) => {
  await mockAssistant(page);
  await page.route('**/session/user', route => route.fulfill({ json: { email: 'buyer@example.com', admin: false } }));
  await page.goto('/assistant');
  await expect(page.getByLabel('Message')).toBeEnabled();
  await expect(page.locator('#chatForm').getByRole('button', { name: 'Add project ZIP' })).toBeHidden();
});

test('can retry repository creation without uploading the project again', async ({ page }) => {
  await mockAssistant(page);
  let uploads = 0, attempts = 0;
  await page.route('**/assistant/projects/upload?*', route => { uploads++; return route.fulfill({ status: 201, json: { id: 'retry-upload', name: 'my-project' } }); });
  await page.route('**/assistant/projects/retry-upload/repository', route => {
    attempts++;
    return attempts === 1 ? route.fulfill({ status: 502, json: { error: 'Forgejo unavailable' } }) : route.fulfill({ json: { name: 'my-project', created: false } });
  });
  await page.route('**/assistant/projects/retry-upload/commit', route => route.fulfill({ json: { name: 'my-project', commit: 'b'.repeat(40), changed: true } }));
  await page.route('**/assistant/projects/retry-upload/enroll', route => route.fulfill({ json: { status: 'complete', dnsName: 'my-project.example.test' } }));
  await page.route('**/assistant/projects/retry-upload/release', route => route.fulfill({ json: { status: 'complete', version: 'v1.0.0' } }));
  await page.route('**/assistant/projects/retry-upload/build', route => route.fulfill({ status: 202, json: { status: 'running' } }));
  await page.route('**/assistant/projects/retry-upload/status', route => route.fulfill({ json: { build: { status: 'complete', image: 'registry/my-project:v1.0.0' } } }));
  await page.goto('/assistant');
  await page.getByRole('button', { name: 'Add project ZIP' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a project' });
  await dialog.getByLabel('Name', { exact: true }).fill('my-project');
  await dialog.getByLabel('Project ZIP').setInputFiles({ name: 'my-project.zip', mimeType: 'application/zip', buffer: Buffer.from('zip placeholder') });
  await dialog.getByRole('button', { name: 'Upload and deploy' }).click();
  const progress = page.getByRole('dialog', { name: 'Deploying your project' });
  await expect(progress).toContainText('Project not yet deployed');
  await progress.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(progress).toContainText('Image enrolled and instance created: my-project.example.test.');
  expect(uploads).toBe(1);
  expect(attempts).toBe(2);
});

test('does not build a project when its startup needs more information', async ({ page }) => {
  await mockAssistant(page);
  let builds = 0;
  await page.route('**/assistant/projects/upload?*', route => route.fulfill({ status: 201, json: { id: 'unknown-upload', name: 'my-project', preparation: { status: 'needs_information', notes: ['Could not determine how to start this application.'] } } }));
  await page.route('**/assistant/projects/unknown-upload/repository', route => route.fulfill({ json: { name: 'my-project', created: true } }));
  await page.route('**/assistant/projects/unknown-upload/commit', route => route.fulfill({ json: { name: 'my-project', commit: 'a'.repeat(40), changed: true } }));
  await page.route('**/assistant/projects/unknown-upload/build', route => { builds++; return route.fulfill({ status: 500 }); });
  await page.goto('/assistant');
  await page.getByRole('button', { name: 'Add project ZIP' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a project' });
  await dialog.getByLabel('Name', { exact: true }).fill('my-project');
  await dialog.getByLabel('Project ZIP').setInputFiles({ name: 'app.zip', mimeType: 'application/zip', buffer: Buffer.from('zip placeholder') });
  await dialog.getByRole('button', { name: 'Upload and deploy' }).click();
  await expect(page.getByRole('dialog', { name: 'Deploying your project' })).toContainText('Could not determine how to start this application.');
  expect(builds).toBe(0);
});


test('ZIP deployment asks for a profile only when several are available', async ({ page }) => {
  await mockAssistant(page);
  await page.route('**/config', route => route.fulfill({ json: { profiles: { first: { saashup_visible: true }, second: { saashup_visible: true } } } }));
  await page.goto('/assistant');
  await page.getByRole('button', { name: 'Add project ZIP' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a project' });
  await expect(dialog.getByLabel('Profile')).toBeVisible();
  await expect(dialog.getByLabel('Profile')).toHaveValue('');
  await dialog.getByLabel('Profile').selectOption('second');
  await dialog.getByLabel('Name', { exact: true }).fill('my-project');
  await dialog.getByLabel('Project ZIP').setInputFiles({ name: 'app.zip', mimeType: 'application/zip', buffer: Buffer.from('zip') });
  await page.route('**/assistant/projects/upload?*', route => route.fulfill({ status: 201, json: { id: 'selection', name: 'my-project' } }));
  await page.route('**/assistant/projects/selection/repository', route => route.fulfill({ json: {} }));
  await page.route('**/assistant/projects/selection/commit', route => route.fulfill({ json: {} }));
  await page.route('**/assistant/projects/selection/build', route => route.fulfill({ json: { status: 'running' } }));
  await page.route('**/assistant/projects/selection/status', route => route.fulfill({ json: { build: { status: 'complete' } } }));
  await page.route('**/assistant/projects/selection/release', route => route.fulfill({ json: { status: 'complete' } }));
  const enrollment = page.waitForRequest(request => request.url().endsWith('/assistant/projects/selection/enroll'));
  await page.route('**/assistant/projects/selection/enroll', route => route.fulfill({ json: { status: 'complete', dnsName: 'my-project.second.test' } }));
  await dialog.getByRole('button', { name: 'Upload and deploy' }).click();
  expect((await enrollment).postDataJSON()).toEqual({ profile: 'second' });
  await expect(page.getByRole('dialog', { name: 'Deploying your project' })).toContainText('my-project.second.test');
});


test('navigation badges follow the active brand color while reached limits stay red', async ({ page }) => {
  await mockAssistant(page);
  await page.route('**/order/limit**', route => route.fulfill({ json: { used: 2, total_used: 2 } }));
  await page.route('**/enroll/limit**', route => route.fulfill({ json: { used: 1, max: 1, reached: true, instances: [] } }));
  await page.goto('/assistant');
  await page.addStyleTag({ content: ':root { --primary: #2a7f51; }' });
  const instanceBadge = page.locator('a[href="/order"] .navigation-count');
  const imageBadge = page.locator('a[href="/enroll"] .navigation-count');
  await expect(instanceBadge).toHaveText('2');
  await expect(instanceBadge).toHaveCSS('background-color', 'rgb(42, 127, 81)');
  await expect(page.locator('.composer button[type="submit"]')).toHaveCSS('background-color', 'rgb(42, 127, 81)');
  await expect(imageBadge).toHaveCSS('background-color', 'rgb(211, 47, 47)');
});
