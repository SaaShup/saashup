# Authentication

The app can authenticate directly using OIDC. Configure a confidential oidc client with this redirect URI:

```text
https://your-domain.example/oidc/callback
```

Then start the app with:

```sh
OIDC_ISSUER_URL=https://your-domain.example/auth/realms/paashup
OIDC_CLIENT_ID=saashup
OIDC_CLIENT_SECRET=...
OIDC_REDIRECT_URI=https://your-domain.example/oidc/callback
SAASHUP_SESSION_SECRET=...
ADMIN_ALLOWED_EMAILS=admin@example.com
APP_OWNER_EMAIL=owner@example.com
```

`/admin` and `/order` redirect unauthenticated users to Keycloak. `ADMIN_ALLOWED_EMAILS` still controls who can access admin-only actions.

## Keycloak bearer access tokens

Bearer authentication is optional and is enabled when OIDC is configured and `OIDC_BEARER_AUDIENCE` is set. Configure a Keycloak audience mapper so that the access token contains this value in `aud` (for example `saashup-api`). The requesting client must obtain an access token for this audience; an ID token is not accepted. Use HTTPS for the issuer and public keys in production.

```sh
OIDC_BEARER_AUDIENCE=saashup-api
```

Send the token as `Authorization: Bearer <access-token>`. Saashup verifies Keycloak RS256 signatures using its discovery document and JWKS, and checks issuer, audience, expiration, issue time, subject and Keycloak access-token type. Signing keys are cached and refreshed on key rotation. Invalid tokens receive HTTP 401 on session-protected routes. Existing cookie authentication continues to work, and routes that do not require a session retain their current access rules.

Administrator access still follows `ADMIN_ALLOWED_EMAILS`; a bearer token supplies an email for that check only when its `email_verified` claim is true. Configure Keycloak to include a verified email in the access token for administrators. When the allowlist is empty, the existing administrator policy remains unchanged. Saashup does not issue access tokens: obtain them from Keycloak.
