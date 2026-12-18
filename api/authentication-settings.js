function registerAuthenticationSettingsRoutes(app, { authorization, oidc }) {
  app.get('/admin/authentication-settings', authorization.requireProtectedAdmin, (_req, res) => {
    res.set('Cache-Control', 'no-store').json({
      OIDC_ENABLED: oidc.enabled,
      OIDC_ISSUER_URL: oidc.issuerUrl || '',
      OIDC_CLIENT_ID: oidc.clientId || '',
      OIDC_CLIENT_SECRET: Boolean(oidc.clientSecret),
      OIDC_REDIRECT_URI: oidc.redirectUri || '',
      OIDC_BEARER_AUDIENCE: oidc.bearerAudience || '',
      SESSION_SECRET: Boolean(oidc.sessionSecret),
    });
  });
}
module.exports = { registerAuthenticationSettingsRoutes };
