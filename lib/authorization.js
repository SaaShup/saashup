function normalizedEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function createAuthorization({ oidcAuth, isAdminAllowed, selectedProfileConfig, labelMapFromContainer, templateLabelValue, containerEnvValue, ownerEnvVarName, readState, adminAllowedEmails = [] }) {
  function isAdmin(req) {
    return (!oidcAuth.enabled || Boolean(req.authUser)) && isAdminAllowed(req);
  }
  function requireProtectedLogin(req, res, next) {
    if (!oidcAuth.enabled) return res.status(503).json({ detail: 'OIDC authentication is required for this endpoint' });
    return oidcAuth.loginRequired(req, res, next);
  }
  function isProtectedAdmin(req) {
    return adminAllowedEmails.length > 0 && Boolean(req.authUser) && isAdminAllowed(req);
  }
  function requireProtectedAdmin(req, res, next) {
    return requireProtectedLogin(req, res, () => isProtectedAdmin(req)
      ? next()
      : res.status(403).json({ detail: 'Administrator access required' }));
  }
  function email(req) {
    return normalizedEmail(req.authUser?.email);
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
  return { isAdmin, isProtectedAdmin, requireProtectedLogin, requireProtectedAdmin, email, trustedProfile, ownsContainer, requireAdmin };
}

module.exports = { createAuthorization, normalizedEmail };
