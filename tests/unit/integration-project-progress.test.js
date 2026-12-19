const { progressFailure } = require('../integration/project-progress.cjs');

test('reports browser and background deployment failures immediately', () => {
  expect(progressFailure({}, 'Project not yet deployed: Could not prepare repository.')).toBe('Project not yet deployed: Could not prepare repository.');
  expect(progressFailure({ build: { status: 'failed', error: 'Image build failed.' } }, 'Building')).toBe('build failed: Image build failed.');
  expect(progressFailure({ release: { status: 'interrupted' } }, 'Releasing')).toBe('release interrupted: No details available.');
  expect(progressFailure({ enrollment: { status: 'failed', error: 'No port' } }, 'Enrolling')).toBe('enrollment failed: No port');
  expect(progressFailure({ build: { status: 'complete' }, release: { status: 'running' } }, 'Creating the release')).toBe('');
});
