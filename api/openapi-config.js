const spec = require('./openapi');

function openapiForOidc({ enabled, issuerUrl, bearerAudience }) {
  if (!enabled || !issuerUrl || !bearerAudience) return spec;
  const paths = Object.fromEntries(Object.entries(spec.paths).map(([path, methods]) => [path,
    Object.fromEntries(Object.entries(methods).map(([method, operation]) => [method,
      operation.security?.some((scheme) => scheme.KeycloakBearer)
        ? { ...operation, security: [...operation.security, { OpenIdConnect: [] }] }
        : operation,
    ])),
  ]));
  return {
    ...spec,
    paths,
    components: { ...spec.components, securitySchemes: {
      ...spec.components.securitySchemes,
      OpenIdConnect: {
        type: 'openIdConnect',
        openIdConnectUrl: `${issuerUrl.replace(/\/+$/, '')}/.well-known/openid-configuration`,
        description: 'Use an access token for the configured OIDC bearer audience. Administrator access requires a verified email on the allowlist.',
      },
    } },
  };
}

module.exports = { openapiForOidc };
