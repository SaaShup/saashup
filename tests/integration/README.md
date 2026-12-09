# Local Integration Tests

This suite runs the app against a local Docker integration stack:

- `integration-agent`: SaaShup Docker agent with access to the local Docker socket.
- `integration-paashup`: Paashup/NetBox.
- `integration-saashup`: SaaShup, built from the current working tree, with OIDC enabled.
- `integration-keycloak`: one Keycloak instance and realm for Saashup authentication and Paashup plugin tests.

It is intentionally separate from the normal unit/e2e/CI tests because it pulls
real images and creates real Docker containers on the local machine.

## Run

Create or choose a Paashup/NetBox API token, then run:

```sh
npm run integration:up
INTEGRATION_NETBOX_TOKEN=<token> npm run test:integration
npm run integration:down
```

The app is exposed at `http://127.0.0.1:3000` by default. The suite obtains
Keycloak access tokens for its two test users and signs into the browser through
Keycloak. The realm and credentials are fixtures for local testing only. The
browser callback in `keycloak-realm.json` uses port 3000; if you change
`INTEGRATION_APP_PORT`, update that callback URI in the fixture as well.

The agent needs access to the Docker socket. Set `DOCKER_SOCK_GID` to the socket
group as seen inside the container when the default group cannot access it.

## Service URLs

After `npm run integration:up`, the command prints the host addresses using the
published ports. With the default configuration they are:

| Service | Address |
| --- | --- |
| SaaShup | http://localhost:3000/ |
| SaaShup OpenAPI | http://localhost:3000/openapi.json |
| SaaShup Swagger UI | http://localhost:3000/api-docs/ |
| SaaShup MCP | http://localhost:3000/mcp |
| SaaShup assistant | http://localhost:3000/assistant |
| Agent | http://localhost:1881/ |
| PaaShup | http://localhost:8001/ |
| Keycloak | http://localhost:8083/ |
| Keycloak realm | http://localhost:8083/realms/integration-realm |
| Traefik entrypoint | http://localhost/ |
| Traefik dashboard | http://localhost:8082/dashboard/ |
| SMTP sink | smtp://localhost:587 (SMTP, not a web page) |

These are host addresses; containers use their Compose service names to reach
one another. The Traefik entrypoint routes requests for configured hosts.

## Keycloak connection troubleshooting

Run `npm run integration:up` before the integration tests. If the tests cannot
reach Keycloak discovery, check `docker compose -f tests/integration/docker-compose.yml ps`
and `docker compose -f tests/integration/docker-compose.yml logs keycloak`. The
host discovery URL defaults to
`http://127.0.0.1:8083/realms/integration-realm/.well-known/openid-configuration`.
Set `INTEGRATION_KEYCLOAK_PORT` or `INTEGRATION_KEYCLOAK_HOST_URL` if the host
address differs, and ensure the same port is used when starting the stack.

## Optional Settings

- `INTEGRATION_APP_PORT`: host port for the app, default `3000`.
- `INTEGRATION_APP_URL`: Playwright base URL, default `http://127.0.0.1:3000`.
- `INTEGRATION_AGENT_PORT`: host port for the agent, default `1881`.
- `INTEGRATION_PAASHUP_PORT`: host port for Paashup, default `8001`.
- `INTEGRATION_SMTP_PORT`: host port for the integration SMTP sink, default `587`.
- `INTEGRATION_TRAEFIK_PORT`: host port for the local Traefik HTTP entrypoint, default `80`.
- `INTEGRATION_TRAEFIK_DASHBOARD_PORT`: host port for the local Traefik dashboard, default `8082`.
- `INTEGRATION_TRAEFIK_URL`: URL used by version checks to reach local Traefik, default `http://127.0.0.1:<INTEGRATION_TRAEFIK_PORT>`.
- `INTEGRATION_PAASHUP_URL`: URL used by the tests to verify Paashup state directly, default `http://localhost:8001`.
- `INTEGRATION_NETBOX_URL`: URL used by the app container to reach Paashup, default `http://paashup:8000`.
- `INTEGRATION_NETBOX_TOKEN`: required API token for Paashup/NetBox.
- `INTEGRATION_DOMAIN`: domain appended to generated integration instances, default `INTEGRATION_CLOUDFLARE_ZONE` when set, otherwise `integration.localhost`.
- `INTEGRATION_CLOUDFLARE_ZONE`: Cloudflare DNS zone to provision in Paashup and use as the default integration domain.
- `INTEGRATION_CLOUDFLARE_ZONE_ID`: Cloudflare DNS zone ID to provision in Paashup.
- `INTEGRATION_CLOUDFLARE_API_TOKEN`: Cloudflare API token to provision in Paashup.
- `INTEGRATION_KEYCLOAK_URL`: Keycloak URL default `http://integration-keycloak:8083`.
- `INTEGRATION_KEYCLOAK_SERVER_NAME`: name of the keycloak server record created in Paashup, default `keycloak-integration`.
- `INTEGRATION_KEYCLOAK_ADMIN` / `INTEGRATION_KEYCLOAK_PASSWORD`: Keycloak admin credentials, default `admin` / `admin`.
- `INTEGRATION_KEYCLOAK_REALM`: realm passed in the `saashup.auth.realm` label, default `integration-realm` (imported from `keycloak-realm.json` at container start).
- `INTEGRATION_KEYCLOAK_CLIENT`: client id passed in the `saashup.auth.client` label, default `integration-client`.
- `INTEGRATION_KEYCLOAK_CALLBACK_PATH`: value of the `saashup.auth.callback.path` label, default `/api/auth/callback`. This label is what triggers the sync.
- `INTEGRATION_KEYCLOAK_POSTLOGOUT_PATH`: value of the `saashup.auth.postlogout.path` label, default `/logout`.
- `INTEGRATION_KEYCLOAK_PORT`: host port for Keycloak, default `8083`.
- `INTEGRATION_KEYCLOAK_HOST_URL`: host URL for Keycloak used by the test runner, default `http://127.0.0.1:8083`.
- `INTEGRATION_DELETE_DELAY_MS`: delay before the cleanup test starts deleting instances, default `10000`.
- `RECREATE_OPERATION_SETTLE_DELAY_MS`: delay after each webhook/manual image recreate before moving to the next container; integration compose sets `10000` because Paashup can report ready before Docker has finished replacing the container.
- `INTEGRATION_IMAGE`: image to enroll/order, default `traefik/whoami`.
- `INTEGRATION_IMAGE_VERSION`: image tag, default `v1.10.3`.
- `INTEGRATION_WEBHOOK_IMAGE_VERSION`: second pullable tag for `INTEGRATION_IMAGE`; default `v2.8.0` when using the default `saashup/curioo-tiles:v2.7.1`. When set to a value different from `INTEGRATION_IMAGE_VERSION`, the suite triggers the registry webhook and verifies that the SMTP sink writes the ready email.
- `INTEGRATION_IMAGE_PORT`: private container port, default `3000` for `saashup/curioo-tiles`, otherwise `80`.
- `INTEGRATION_LOG_DRIVER`: container log driver configured by create/order tests, default `syslog`.
- `INTEGRATION_SYSLOG_ADDRESS`: syslog address used when `INTEGRATION_LOG_DRIVER=syslog`, default `udp://127.0.0.1:5514`.
- `INTEGRATION_SYSLOG_TAG`: syslog tag used when `INTEGRATION_LOG_DRIVER=syslog`, default `{{.Name}}`.
- `INTEGRATION_SMTP_OUTPUT_DIR`: directory where the SMTP sink writes received mail, default `tests/integration/smtp-out`.

## What It Checks

The serial full-flow integration tests first verify Keycloak browser sign-in and bearer authentication, then:

1. Saves an integration config profile through the real admin config endpoint.
2. Checks NetBox/Paashup connectivity.
3. Enrolls an image with `/create?wait=true`.
4. Verifies `/enroll/limit` returns the enrolled image.
5. Creates an order instance from that enrolled image.
6. Verifies `/order/limit` returns the created instance.
7. Opens `/catalog` and `/order?template=...` in Chromium to confirm the UI sees the data.
8. When `INTEGRATION_WEBHOOK_IMAGE_VERSION` is set, triggers `/registry-webhook/<profile>/secret` and verifies the ready email is written to `tests/integration/smtp-out/messages.jsonl`.
9. Deletes the ordered instance, deletes the enrolled instance, and removes the enrolled template.
10. Verifies `/order/limit` and `/enroll/limit` no longer return the deleted records.
11. When the Paashup build serves the keycloak plugin, enrolls with the `saashup.auth.*` labels and checks the instance URL is added to the realm on create and removed on delete. Skipped when `keycloak/servers/` answers `404`.

If a run is interrupted before the delete steps, you may need to clean up
`it-enroll-*`, `it-order-*`, or `it-template-*` records manually.

## Keycloak bearer authentication

The bearer tests run as part of `npm run test:integration` against the same
SaaShup and Keycloak realm as the full-flow tests. To run them independently:

```sh
npx playwright test -c tests/integration/playwright.config.js tests/integration/bearer.spec.js
```

The fixture uses HTTP on localhost and password grants strictly for local testing.
