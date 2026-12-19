const { resolveEnrollmentProfile } = require('../../lib/enrollment-profile');

test('enrollment uses the only visible profile and requires a choice among several', () => {
  const profiles = { first: { saashup_visible: true, domain: 'first.test' }, hidden: { domain: 'hidden.test' } };
  const select = ({ profile } = {}) => ({ profiles, ...profiles[profile] });
  expect(resolveEnrollmentProfile(select)).toMatchObject({ name: 'first', config: { domain: 'first.test' } });
  profiles.second = { saashup_visible: true, domain: 'second.test' };
  expect(() => resolveEnrollmentProfile(select)).toThrow('Select an enrollment profile');
  expect(resolveEnrollmentProfile(select, 'second')).toMatchObject({ name: 'second', config: { domain: 'second.test' } });
  expect(() => resolveEnrollmentProfile(select, 'hidden')).toThrow('unavailable');
  expect(() => resolveEnrollmentProfile(() => ({ profiles: {} }))).toThrow('No enrollment profile');
  expect(() => resolveEnrollmentProfile(() => ({ profile: 'legacy', domain: 'legacy.test' }))).toThrow('No enrollment profile');
  expect(resolveEnrollmentProfile(() => ({ profile: 'legacy', saashup_visible: true, domain: 'legacy.test' })).name).toBe('legacy');
});

test('enrollment accepts a legacy default profile identified by config_profile', () => {
  expect(resolveEnrollmentProfile(() => ({ config_profile: 'legacy-default', saashup_default: true })).name).toBe('legacy-default');
  expect(() => resolveEnrollmentProfile(() => ({ saashup_default: true }))).toThrow('No enrollment profile');
  expect(() => resolveEnrollmentProfile(() => ({ profiles: { hidden: null } }))).toThrow('No enrollment profile');
});
