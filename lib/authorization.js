function normalizedEmail(value) {
  return String(value || '').trim().toLowerCase();
}

const ownerPolicyDefaults = { view_instances: true, restart_instances: true, delete_instances: true, manage_templates: true };

function createAuthorization({ oidcAuth, isAdminAllowed, selectedProfileConfig, labelMapFromContainer, templateLabelValue, containerEnvValue, ownerEnvVarName, readState }) {
  function isAdmin(req) {
    return (!oidcAuth.enabled || Boolean(req.authUser)) && isAdminAllowed(req);
  }
  function email(req) {
    return normalizedEmail(req.authUser?.email);
  }
  function policy() {
    const stored = readState().owner_policy || {};
    return Object.fromEntries(Object.entries(ownerPolicyDefaults).map(([key, fallback]) => [key, typeof stored[key] === 'boolean' ? stored[key] : fallback]));
  }
  function trustedProfile(input = {}) {
    const profile = String(input.profile || input.config_profile || '').trim();
    return selectedProfileConfig(profile ? { profile, config_profile: profile } : {});
  }
  function ownsContainer(req, container, config) {
    const user = email(req);
    if (!user) return false;
    const labels = labelMapFromContainer(container);
    const owner = templateLabelValue(labels, 'owner') || templateLabelValue(labels, 'creator') || containerEnvValue(container, ownerEnvVarName(config));
    return normalizedEmail(owner) === user;
  }
  function requireAdmin(req, res, next) {
    if (!oidcAuth.enabled || isAdmin(req)) return next();
    return res.status(req.authUser ? 403 : 401).json({ detail: req.authUser ? 'Administrator access required' : 'Authentication required' });
  }
  return { isAdmin, email, trustedProfile, ownsContainer, requireAdmin, policy };
}

module.exports = { createAuthorization, normalizedEmail, ownerPolicyDefaults };
