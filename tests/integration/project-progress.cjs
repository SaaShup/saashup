const { expect } = require('@playwright/test');

const stageTimeout = 180_000;
const totalTimeout = 360_000;

function progressFailure(project, message) {
  if (message.startsWith('Project not yet deployed:')) return message;
  for (const stage of ['build', 'release', 'enrollment']) {
    if (['failed', 'interrupted'].includes(project[stage]?.status)) {
      return `${stage} ${project[stage].status}: ${project[stage].error || 'No details available.'}`;
    }
  }
  return '';
}

async function waitForProjectProgress(page, id, progress, { update = false, stallTimeout = stageTimeout, timeout = totalTimeout, intervals = [2_000] } = {}) {
  let project, lastState = '', lastChange = Date.now();
  await expect.poll(async () => {
    const response = await page.request.post(`/assistant/projects/${id}/status`, {
      headers: { Origin: new URL(page.url()).origin, 'Sec-Fetch-Site': 'same-origin' },
      data: {}, timeout: 10_000,
    });
    if (!response.ok()) throw new Error(`Project status failed: HTTP ${response.status()}`);
    project = await response.json();
    const message = (await progress.locator('#projectUploadStatus').textContent() || '').trim();
    const failure = progressFailure(project, message);
    if (failure) throw new Error(`Project deployment failed: ${failure}`);
    const state = JSON.stringify({ message, deployment: project.deployment, build: project.build?.status, release: project.release?.status, enrollment: project.enrollment?.status });
    if (state !== lastState) {
      lastState = state;
      lastChange = Date.now();
    } else if (Date.now() - lastChange >= stallTimeout) {
      throw new Error(`Project ${update ? 'update' : 'deployment'} made no progress for ${stallTimeout / 1000}s: ${state}`);
    }
    return update
      ? project.release?.status === 'complete' && message.includes('Forgejo will notify SaaShup to upgrade existing instances')
      : project.enrollment?.status === 'complete';
  }, { timeout, intervals, message: `Project ${update ? 'update' : 'deployment'} should complete` }).toBe(true);
  return project;
}

module.exports = { progressFailure, waitForProjectProgress };
