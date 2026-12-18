const { parseProfiles } = require('./state');

function resolveEnrollmentProfile(selectedProfileConfig, requested = '') {
  const config = selectedProfileConfig({});
  const profiles = parseProfiles(config.profiles);
  const names = Object.keys(profiles).filter(name => profiles[name]?.saashup_visible === true || profiles[name]?.saashup_default === true);
  // Older installations store one named profile directly in the config.
  if (!Object.keys(profiles).length && (config.saashup_visible === true || config.saashup_default === true) && (config.profile || config.config_profile)) names.push(String(config.profile || config.config_profile));
  const profile = String(requested || '').trim();
  if (!names.length) throw Object.assign(new Error('No enrollment profile is available. Configure and make a profile visible first.'), { status: 400, code: 'enrollment_profile_unavailable' });
  if (!profile && names.length > 1) throw Object.assign(new Error('Select an enrollment profile before deploying.'), { status: 400, code: 'enrollment_profile_required', profiles: names });
  const name = profile || names[0];
  if (!names.includes(name)) throw Object.assign(new Error('The selected enrollment profile is unavailable.'), { status: 400, code: 'enrollment_profile_invalid' });
  return { name, config: selectedProfileConfig({ profile: name, config_profile: name }) };
}

module.exports = { resolveEnrollmentProfile };
