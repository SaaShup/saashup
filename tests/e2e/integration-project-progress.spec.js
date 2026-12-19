const { test, expect } = require('@playwright/test');
const { waitForProjectProgress } = require('../integration/project-progress.cjs');

function fixture(projects, message) {
  let index = 0;
  const page = {
    url: () => 'http://localhost:3000/assistant',
    request: { post: async () => ({ ok: () => true, json: async () => projects[Math.min(index++, projects.length - 1)] }) },
  };
  const progress = { locator: () => ({ textContent: async () => message }) };
  return { page, progress };
}

test('deployment polling reports UI and background errors without waiting for the timeout', async () => {
  for (const [project, message, error] of [
    [{}, 'Project not yet deployed: Repository unavailable.', 'Repository unavailable.'],
    [{ build: { status: 'failed', error: 'Build failed.' } }, 'Building', 'build failed: Build failed.'],
  ]) {
    const { page, progress } = fixture([project], message);
    await expect(waitForProjectProgress(page, 'id', progress, { timeout: 500, intervals: [10] })).rejects.toThrow(error);
  }
});

test('deployment polling reports an unchanged stage and returns a completed update', async () => {
  const stuck = fixture([{ build: { status: 'running' } }], 'Building');
  await expect(waitForProjectProgress(stuck.page, 'id', stuck.progress, { stallTimeout: 30, timeout: 1_000, intervals: [10] })).rejects.toThrow('made no progress');
  const completed = fixture([{ release: { status: 'complete' } }], 'Forgejo will notify SaaShup to upgrade existing instances');
  await expect(waitForProjectProgress(completed.page, 'id', completed.progress, { update: true })).resolves.toMatchObject({ release: { status: 'complete' } });
});
