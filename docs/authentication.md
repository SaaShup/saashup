# Authentication

The app can authenticate directly using OIDC. Configure a confidential oidc client with this redirect URI:

```text
https://your-domain.example/oidc/callback
```

Configure the OIDC client’s allowed post-logout redirect URIs as well. For the
standard SaaShup logout button, allow the application root, for example
`https://your-domain.example/`. If you use other `/logout?rd=...` return paths,
allow those paths too. In Keycloak this is the client’s **Valid post logout
redirect URIs** setting.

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

When bearer authentication is enabled, `/openapi.json` advertises the configured issuer's OpenID Connect discovery URL for protected operations. Swagger UI is available at `/api-docs/`. The identity provider must allow the Swagger UI origin in its CORS settings, and any client used from the browser must be configured appropriately; do not expose a confidential client secret in Swagger UI. The issued access token must include the configured audience. You can also use Swagger UI's bearer authorization with an access token obtained separately.

Administrator access still follows `ADMIN_ALLOWED_EMAILS`; a bearer token supplies an email for that check only when its `email_verified` claim is true. Configure Keycloak to include a verified email in the access token for administrators. When the allowlist is empty, the existing administrator policy remains unchanged. Saashup does not issue access tokens: obtain them from Keycloak.

### Local integration example

Start the integration stack with `npm run integration:up`. This example uses
its `integration-realm`, `bearer-test-client`, and `admin` test user. The
integration fixture configures the `saashup-api` audience. The commands below
require `curl` and `jq`.

Request an access token from Keycloak and store it in the current shell:

```sh
TOKEN=$(curl -fsS \
  -X POST 'http://localhost:8083/realms/integration-realm/protocol/openid-connect/token' \
  -d 'grant_type=password' \
  -d 'client_id=bearer-test-client' \
  -d 'username=admin' \
  -d 'password=saashup' \
  -d 'scope=openid email profile' | jq -r '.access_token')
```

This password grant is enabled for the **local integration fixture only**. For
production, use an appropriate authorization-code flow with PKCE or another
suitable OAuth flow; see [Keycloak's OIDC documentation](https://www.keycloak.org/securing-apps/oidc-layers).
Treat the token as a password: anyone possessing it can use it until it expires.

Check the authenticated identity:

```sh
curl -sS 'http://localhost:3000/session/user' \
  -H "Authorization: Bearer $TOKEN"
```

The response should identify the test administrator and include `"admin": true`.

To create a container, first ensure the `integration` profile is configured and
connected to PaaShup and an available Docker host. This example uses the image,
network, and profile from the integration tests; adapt them to your setup:

```sh
curl -sS -X POST 'http://localhost:3000/create' \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "profile": "integration",
    "config_profile": "integration",
    "instance": "demo-bearer.integration.localhost",
    "image": "saashup/curioo-tiles",
    "version": "v2.7.1",
    "network": "integration_default",
    "port_value": "3000",
    "traefik": "true",
    "cloudflare_filter": "false",
    "wait": true
  }'
```

With `wait: true`, SaaShup waits for completion and may return
`{"status":"finished"}`. Without it, the operation normally runs asynchronously
and returns HTTP 202 with `{"status":"requested"}`. Remove the token from your
shell when finished:

```sh
unset TOKEN
```

## Instance and host operations

`/instances`, `/restart`, `/delete`, `/recreate`, and `/refresh-hosts` require OIDC. They return 503 when OIDC is disabled. Configure `ADMIN_ALLOWED_EMAILS` to grant administrator access to these endpoints; an empty list grants no administrator access to them. Owners can list and act on their own instances without additional owner permission settings. Recreate, host refresh, and bulk operations require an administrator.

`GET /templates` also requires OIDC and is unavailable when OIDC is disabled.
Administrators receive full template and workflow definitions. Other signed-in
users receive template names and their profile identifiers, without template settings;
when `include_workflows=true`, the response keeps the catalog envelope but contains
no workflow details or profile list.

Orders submitted to `/create` require the name of an existing enabled template
with an image and version. The server takes image and container configuration
from that saved template and rejects order requests or templates containing
host binds or volume mounts. Administrator-initiated non-order creation and
image enrollment use their separate existing workflows.
