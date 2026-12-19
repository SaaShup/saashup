const { test, expect } = require('@playwright/test');
const path = require('node:path');
const { withAssistantProvider } = require('./assistant-provider-test.cjs');
const { waitForProjectProgress } = require('./project-progress.cjs');

async function runAssistantProject(page, provider, { update = true } = {}) {
  test.setTimeout(900_000);
  page.setDefaultNavigationTimeout(30_000);
  page.setDefaultTimeout(30_000);
  const name = `it-project-${Date.now().toString(36)}`;
  const profile = process.env.INTEGRATION_PROFILE || 'integration';
  const domain = process.env.INTEGRATION_DOMAIN || process.env.INTEGRATION_CLOUDFLARE_ZONE || 'integration.localhost';
  const appPaashupUrl = process.env.INTEGRATION_APP_PAASHUP_URL || process.env.INTEGRATION_NETBOX_URL || 'http://integration-paashup:8000';
  const token = process.env.INTEGRATION_PAASHUP_TOKEN || process.env.INTEGRATION_NETBOX_TOKEN || 'integration';
  const config = { netbox: appPaashupUrl, token, tag: 'integration', domain, max_instances: 5, enrollment_limit: 100, owner_env_var: 'SAASHUP_OWNER', cloudflare_filter: false, saashup_visible: true };
  const paashupUrl = process.env.INTEGRATION_PAASHUP_URL || 'http://localhost:8001';
  const first = async response => {
    expect(response.ok(), `PaaShup setup failed: HTTP ${response.status()}`).toBeTruthy();
    const body = await response.json();
    return (Array.isArray(body) ? body : body.results || [])[0];
  };
  let tag = await first(await page.request.get(`${paashupUrl}/api/extras/tags/`, { params: { slug: 'integration' } }));
  if (!tag) {
    const response = await page.request.post(`${paashupUrl}/api/extras/tags/`, { data: { name: 'integration', slug: 'integration' } });
    expect(response.ok(), `Create integration tag: HTTP ${response.status()}`).toBeTruthy();
    tag = await response.json();
  }
  let host = await first(await page.request.get(`${paashupUrl}/api/plugins/docker/hosts/`, { params: { name: 'integration-agent' } }));
  if (!host) {
    const response = await page.request.post(`${paashupUrl}/api/plugins/docker/hosts/`, { data: { endpoint: 'http://admin:saashup@integration-agent:1880', name: 'integration-agent', tags: [tag.id], netbox_base_url: 'http://integration-paashup:8000' } });
    expect(response.ok(), `Create integration host: HTTP ${response.status()}`).toBeTruthy();
    host = await response.json();
  }
  await expect.poll(async () => {
    const response = await page.request.get(`${paashupUrl}/api/plugins/docker/containers/`, { params: { host_id: host.id, limit: 1000 } });
    if (!response.ok()) return false;
    const data = await response.json();
    return (Array.isArray(data) ? data : data.results || []).some(item => (item.name || item.display) === 'integration-traefik');
  }, { timeout: 90_000, intervals: [3_000], message: 'Integration host should discover Traefik' }).toBe(true);

  await page.goto('/login');
  await page.locator('#username').fill('admin');
  await page.locator('#password').fill('saashup');
  await page.locator('#kc-login').click();
  await page.waitForURL(/\/$/);
  const settings = await page.request.get('/webhook', { params: { ...config, profile, config_profile: profile, profiles: JSON.stringify({ [profile]: config }) } });
  expect(settings.ok(), `Configure integration profile: HTTP ${settings.status()}`).toBeTruthy();

  const forgeUrl = process.env.INTEGRATION_FORGE_URL || `http://127.0.0.1:${process.env.INTEGRATION_FORGE_PORT || '3003'}/forge`;
  let registry = await first(await page.request.get(`${paashupUrl}/api/plugins/docker/registries/`, { params: { host_id: host.id, name: 'integration-forge' } }));
  if (!registry) {
    const publisherPassword = process.env.INTEGRATION_FORGE_PUBLISHER_PASSWORD || 'integration-only';
    const publisherBasic = Buffer.from(`integration-publisher:${publisherPassword}`).toString('base64');
    const tokenResponse = await page.request.post(`${forgeUrl}/api/v1/users/integration-publisher/tokens`, {
      headers: { Authorization: `Basic ${publisherBasic}` },
      data: { name: `integration-${Date.now()}`, scopes: ['write:user', 'write:repository', 'write:package'] },
    });
    expect(tokenResponse.ok(), `Create publisher token: HTTP ${tokenResponse.status()}`).toBeTruthy();
    const accessToken = (await tokenResponse.json()).sha1;
    expect(accessToken).toBeTruthy();
    const response = await page.request.post(`${paashupUrl}/api/plugins/docker/registries/`, { data: { host: host.id, name: 'integration-forge', serveraddress: `http://127.0.0.1:${process.env.INTEGRATION_FORGE_PORT || '3003'}`, username: 'integration-publisher', password: accessToken } });
    expect(response.ok(), `Configure Forgejo registry: HTTP ${response.status()}`).toBeTruthy();
    registry = await response.json();
  }
  await expect.poll(async () => {
    const response = await page.request.get('/admin/publisher-status');
    if (!response.ok()) return `HTTP ${response.status()}`;
    const status = await response.json();
    return status.status === 'ready' ? 'ready' : (status.reason || status.status);
  }, { timeout: 240_000, intervals: [3_000], message: 'SaaShup should provision the publisher through PaaShup' }).toBe('ready');


  await withAssistantProvider(page, provider, async () => {
  let cleanupNeeded = true;
  try {
  const openProjectDialog = async () => {
    const configResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/config' && response.request().method() === 'GET', { timeout: 30_000 });
    await page.getByRole('button', { name: 'Add project ZIP' }).click();
    expect((await configResponse).ok(), 'Load enrollment profiles').toBeTruthy();
    const dialog = page.getByRole('dialog', { name: 'Add a project' });
    const profileSelect = dialog.locator('#projectProfile');
    await expect.poll(() => profileSelect.locator('option').evaluateAll(options => options.map(option => option.value)), { timeout: 15_000, message: `Profile ${profile} should be available for the project` }).toContain(profile);
    if (await profileSelect.isVisible()) await profileSelect.selectOption(profile);
    await expect(profileSelect).toHaveValue(profile);
    await expect(dialog.getByRole('button', { name: 'Upload and deploy' })).toBeEnabled();
    return dialog;
  };
  await page.goto('/assistant');
  const dialog = await openProjectDialog();
  await dialog.getByLabel('Name', { exact: true }).fill(name);
  await dialog.getByLabel('Project ZIP').setInputFiles(path.join(__dirname, 'fixtures', 'assistant-rest-demo-volume.zip'));
  const uploadPromise = page.waitForResponse(response => response.url().includes('/assistant/projects/upload?') && response.request().method() === 'POST');
  await dialog.getByRole('button', { name: 'Upload and deploy' }).click();
  await expect(dialog).toBeHidden();
  const progress = page.getByRole('dialog', { name: 'Deploying your project' });
  await expect(progress).toBeVisible();
  const upload = await uploadPromise;
  expect(upload.status()).toBe(201);
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('saashup-project-progress:admin@local.test')), { timeout: 15_000 }).toBeTruthy();
  const id = await page.evaluate(() => sessionStorage.getItem('saashup-project-progress:admin@local.test'));
  const project = await waitForProjectProgress(page, id, progress);
  expect(project.build).toMatchObject({ status: 'complete', version: 'v1.0.0', image: `127.0.0.1:3003/integration-publisher/${name}:v1.0.0` });
  expect(project.release).toMatchObject({ status: 'complete', version: 'v1.0.0', commit: project.build.commit });
  expect(project.enrollment).toMatchObject({ status: 'complete', version: 'v1.0.0', instance: name });
  await expect(progress).toContainText('Image enrolled and instance created', { timeout: 30_000 });
  await expect(progress).toContainText('use Git to update the repository');
  await progress.getByRole('button', { name: 'Close' }).click();

  const basic = Buffer.from(`integration-admin:integration-only`).toString('base64');
  const release = await page.request.get(`${forgeUrl}/api/v1/repos/integration-publisher/${name}/releases/tags/v1.0.0`, { headers: { Authorization: `Basic ${basic}` } });
  expect(release.ok(), `Forgejo release lookup: HTTP ${release.status()}`).toBeTruthy();
  expect(await release.json()).toMatchObject({ tag_name: 'v1.0.0', draft: false });
  const ref = await page.request.get(`${forgeUrl}/api/v1/repos/integration-publisher/${name}/git/refs/tags/v1.0.0`, { headers: { Authorization: `Basic ${basic}` } });
  expect(ref.ok(), `Forgejo tag lookup: HTTP ${ref.status()}`).toBeTruthy();
  const refPayload = await ref.json();
  const tagRef = Array.isArray(refPayload) ? refPayload.find(item => item.ref === 'refs/tags/v1.0.0') : refPayload;
  expect(tagRef?.object?.sha).toBe(project.build.commit);
  const template = await page.request.get('/templates', { params: { profile } });
  expect(template.ok()).toBeTruthy();
  expect((await template.json())[name]).toMatchObject({ image: `127.0.0.1:3003/integration-publisher/${name}`, version: 'v1.0.0', volumes: [{ source: '/app/data', name: `${name}-data` }] });
  await page.goto('/enroll');
  await expect(page.getByRole('link', { name: `http://127.0.0.1:3003/forge/integration-publisher/${name}` })).toHaveAttribute('href', `http://127.0.0.1:3003/forge/integration-publisher/${name}`);
  await expect.poll(async () => {
    const response = await page.request.get(`${paashupUrl}/api/plugins/docker/containers/`, { params: { name, host_id: host.id } });
    if (!response.ok()) return [];
    const data = await response.json();
    const container = (Array.isArray(data) ? data : data.results || []).find(item => item.name === name);
    return (container?.mounts || []).map(mount => ({ source: mount.source, name: mount.volume?.name }));
  }, { timeout: 60_000, intervals: [2_000], message: 'Instance should use its named data volume' }).toContainEqual({ source: '/app/data', name: `${name}-data` });
  const traefik = process.env.INTEGRATION_TRAEFIK_URL || `http://127.0.0.1:${process.env.INTEGRATION_TRAEFIK_PORT || '80'}`;
  await expect.poll(async () => {
    try {
      const response = await page.request.get(`${traefik}/api/greeting`, { headers: { Host: project.enrollment.dnsName }, timeout: 5000 });
      return response.ok() ? (await response.json()).greeting : `HTTP ${response.status()}`;
    } catch { return 'not ready'; }
  }, { timeout: 120_000, intervals: [2_000] }).toBe('Hello from your REST application!');
  const expectAppVersion = async version => {
    await expect.poll(async () => {
      try {
        const response = await page.request.get(`${traefik}/api/version`, { headers: { Host: project.enrollment.dnsName }, timeout: 5000 });
        return response.ok() ? (await response.json()).version : `HTTP ${response.status()}`;
      } catch { return 'not ready'; }
    }, { timeout: 120_000, intervals: [2_000], message: `Running REST application should report version ${version}` }).toBe(version);
  };
  await expectAppVersion('1.0.0');

  if (update) {
  // Uploading a new project version publishes it and lets the
  // Forgejo package event upgrade the existing instance, without enrolling twice.
  expect(project.enrollment.webhook).toBe('configured');
  await page.goto('/assistant');
  const updateDialog = await openProjectDialog();
  await updateDialog.getByLabel('Name', { exact: true }).fill(name);
  await updateDialog.getByLabel('Project ZIP').setInputFiles(path.join(__dirname, 'fixtures', 'assistant-rest-demo-volume-v2.zip'));
  const updatedUpload = page.waitForResponse(response => response.url().includes('/assistant/projects/upload?') && response.request().method() === 'POST');
  await updateDialog.getByRole('button', { name: 'Upload and deploy' }).click();
  expect((await updatedUpload).status()).toBe(201);
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('saashup-project-progress:admin@local.test')), { timeout: 15_000 }).toBeTruthy();
  const updateId = await page.evaluate(() => sessionStorage.getItem('saashup-project-progress:admin@local.test'));
  const updateProgress = page.getByRole('dialog', { name: 'Deploying your project' });
  const updateStatus = await waitForProjectProgress(page, updateId, updateProgress, { update: true });
  expect(updateStatus).toMatchObject({ deployment: { mode: 'update', profile }, build: { status: 'complete', version: 'v1.1.0' }, release: { status: 'complete', version: 'v1.1.0' }, enrollment: null });
  await expect.poll(async () => {
    const response = await page.request.get('/templates', { params: { profile } });
    if (!response.ok()) return '';
    return (await response.json())[name]?.version || '';
  }, { timeout: 240_000, intervals: [2_000], message: 'Forgejo webhook should upgrade the existing instance and template' }).toBe('v1.1.0');
  const instancesAfterUpgrade = await page.request.get(`${paashupUrl}/api/plugins/docker/containers/`, { params: { name, host_id: host.id } });
  expect(instancesAfterUpgrade.ok()).toBeTruthy();
  const instanceBody = await instancesAfterUpgrade.json();
  const updatedInstances = (Array.isArray(instanceBody) ? instanceBody : instanceBody.results || []).filter(item => item.name === name);
  expect(updatedInstances).toHaveLength(1);
  const updatedImageId = updatedInstances[0].image?.id || updatedInstances[0].image;
  const updatedImage = await page.request.get(`${paashupUrl}/api/plugins/docker/images/${updatedImageId}/`);
  expect(updatedImage.ok()).toBeTruthy();
  expect((await updatedImage.json()).version).toBe('v1.1.0');
  await expectAppVersion('1.1.0');
  }

  // The template must remain protected while the instance exists.
  const blocked = await page.request.delete(`/enroll/template/${encodeURIComponent(name)}`, { params: { profile } });
  expect(blocked.status()).toBe(409);
  expect((await blocked.json()).code).toBe('template_in_use');

  const deletion = await page.request.post('/delete', { data: { wait: 'true', profile, config_profile: profile, instance: project.enrollment.dnsName } });
  expect(deletion.ok(), `Delete instance: HTTP ${deletion.status()}`).toBeTruthy();
  expect(await deletion.json()).toMatchObject({ status: 'finished' });
  await expect.poll(async () => {
    const response = await page.request.get(`${paashupUrl}/api/plugins/docker/containers/`, { params: { name, host_id: host.id } });
    if (!response.ok()) throw new Error(`Container lookup failed: HTTP ${response.status()}`);
    const body = await response.json();
    return (Array.isArray(body) ? body : body.results || []).some(item => item.name === name);
  }, { timeout: 60_000, intervals: [2_000], message: 'Instance should be removed from PaaShup' }).toBe(false);
  await expect.poll(async () => {
    const response = await page.request.get('/order/limit', { params: { profile } });
    if (!response.ok()) throw new Error(`Instance list failed: HTTP ${response.status()}`);
    return (await response.json()).instances.some(item => item.instance === project.enrollment.dnsName);
  }, { timeout: 60_000, intervals: [2_000], message: 'Instance should disappear from SaaShup' }).toBe(false);

  const templateDeletion = await page.request.delete(`/enroll/template/${encodeURIComponent(name)}`, { params: { profile } });
  expect(templateDeletion.ok(), `Delete template: HTTP ${templateDeletion.status()}`).toBeTruthy();
  const deletedTemplate = await templateDeletion.json();
  expect(deletedTemplate).toMatchObject({ deleted: true, template: name, forge_archive: { status: 'archived' } });
  expect(deletedTemplate.forge_archive.name).toMatch(new RegExp(`^${name}_[0-9]{8}T[0-9]{6}Z$`));
  const archived = await page.request.get(`${forgeUrl}/api/v1/repos/integration-publisher/${deletedTemplate.forge_archive.name}`, { headers: { Authorization: `Basic ${basic}` } });
  expect(archived.ok()).toBeTruthy();
  expect((await archived.json()).archived).toBe(true);
  await expect.poll(async () => {
    const response = await page.request.get('/templates', { params: { profile } });
    if (!response.ok()) throw new Error(`Template list failed: HTTP ${response.status()}`);
    return Object.hasOwn(await response.json(), name);
  }, { timeout: 60_000, intervals: [2_000], message: 'Template should disappear from SaaShup' }).toBe(false);
  cleanupNeeded = false;
  } finally {
    // A failed assertion must not leave the test instance or template behind.
    if (cleanupNeeded) {
      await page.request.post('/delete', { data: { wait: 'true', profile, config_profile: profile, instance: `${name}.${domain}` }, timeout: 45_000 }).catch(error => test.info().annotations.push({ type: 'cleanup warning', description: `Instance cleanup could not be confirmed for ${name}: ${error.message}` }));
      await page.request.delete(`/enroll/template/${encodeURIComponent(name)}`, { params: { profile }, timeout: 15_000 }).catch(error => test.info().annotations.push({ type: 'cleanup warning', description: `Template cleanup could not be confirmed for ${name}: ${error.message}` }));
    }
  }
  });
}

module.exports = { runAssistantProject };
