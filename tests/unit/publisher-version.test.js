const { nextVersion } = require('../../scripts/publisher-version.cjs');

test('starts at v1.0.0 without a stable semantic version', () => {
  expect(nextVersion('')).toBe('v1.0.0');
  expect(nextVersion('abc\trefs/tags/latest\ndef\trefs/tags/v3.0.0-rc.1')).toBe('v1.0.0');
});

test('increments the minor component of the highest stable version', () => {
  const refs = ['a\trefs/tags/v1.9.9', 'b\trefs/tags/v2.0.3', 'c\trefs/tags/v1.99.0', 'd\trefs/tags/2.5.4', 'e\trefs/tags/v3.0.0-beta.1'].join('\n');
  expect(nextVersion(refs)).toBe('v2.6.0');
  expect(nextVersion('a\trefs/tags/v1.2.3\nb\trefs/tags/v1.10.0')).toBe('v1.11.0');
});
