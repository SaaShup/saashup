# Local Integration Tests

This suite runs the app against a local Docker integration stack:

- `integration-agent`: SaaShup Docker agent with access to the local Docker socket.
- `integration-paashup`: PaaShup.
- `integration-saashup`: SaaShup, built from the current working tree, with OIDC enabled.
- `integration-keycloak`: one Keycloak instance and realm for Saashup authentication and Paashup plugin tests.
- `integration-prometheus` and `integration-grafana`: local service metrics and a provisioned Prometheus data source.
- `integration-forgejo`: a local Forgejo registry and repository server.
- SaaShup runs the project build helper in its own container, with the integration Docker socket and Forge account.

It is intentionally separate from the normal unit/e2e/CI tests because it pulls
real images and creates real Docker containers on the local machine.

## Run

Create or choose a PaaShup API token, then run:

```sh
npm run integration:up
INTEGRATION_PAASHUP_TOKEN=<token> npm run test:integration
npm run integration:down
```

Cleanup also removes the integration Nginx image tags (`1.30.8` and `1.30.9`),
as well as explicitly configured Nginx test versions. Tags still used by a
container are kept. Other images are not removed by this cleanup.

`integration:up` resolves the highest stable semantic-version tag published
for Agent, PaaShup, Traefik, Keycloak, Prometheus, Grafana and Forgejo, and pulls those versions. It excludes
prereleases and the `latest` tag. To pin a service, set its corresponding
`INTEGRATION_AGENT_IMAGE_TAG`, `INTEGRATION_PAASHUP_IMAGE_TAG`,
`INTEGRATION_TRAEFIK_IMAGE_TAG` or `INTEGRATION_KEYCLOAK_IMAGE_TAG` environment
variable; the additional variables are `INTEGRATION_PROMETHEUS_IMAGE_TAG`, `INTEGRATION_GRAFANA_IMAGE_TAG` and
`INTEGRATION_FORGE_IMAGE_TAG`. Resolution requires registry access and fails if a version cannot be
determined. Calling Docker Compose directly uses the pinned fallback versions
in the Compose file unless these variables are supplied.

The app is exposed at `http://127.0.0.1:3000` by default. The suite obtains
Keycloak access tokens for its two test users and signs into the browser through
Keycloak. The realm and credentials are fixtures for local testing only. The
browser callback in `keycloak-realm.json` uses port 3000; if you change
`INTEGRATION_APP_PORT`, update that callback URI in the fixture as well.

The agent needs access to the Docker socket. Set `DOCKER_SOCK_GID` to the socket
group as seen inside the container when the default group cannot access it.

## Stripe sandbox payment test

The full suite tests Pay now against a real Stripe sandbox, including invoice
creation, payment, and last-card protection. On a freshly reset full run it
creates and confirms a Stripe test SetupIntent through the API and records the
result as a verified card fixture. This does not exercise hosted card setup.
`npm run integration:full` requires a test key
and checks it before resetting the integration stack. Supply a sandbox secret or
restricted key via the ignored `tests/integration/.env.integration` file, or
via the environment, without committing it to the repository:

```sh
read -rs -p 'Stripe sandbox secret key: ' STRIPE_INTEGRATION_TEST_KEY
export STRIPE_INTEGRATION_TEST_KEY
npm run integration:full
unset STRIPE_INTEGRATION_TEST_KEY
```

The full command removes the integration stack's volumes, then recreates the
stack and runs the tests with one worker. The assistant import tests run after
the other integration tests: test 32 selects OpenAI and test 33 selects Anthropic.
Each checks a real chat response and uploads
`fixtures/assistant-rest-demo-volume.zip` through the assistant, checks the Forgejo
tag and release, and verifies the named volume and that the enrolled REST application responds through
Traefik. It verifies that the template cannot be deleted while its instance
is running, then deletes the test instance and template and checks that both
disappear from SaaShup. The Forgejo repository and image remain for inspection. The Stripe full-flow test creates empty
daily billing fixtures for missing dates in the current month on this fresh
stack, before it creates its buyer's instance. It never replaces existing daily
snapshots; these fixtures are only appropriate for a newly reset test stack.
The separate hosted-invoice browser test is skipped by default in the full run
because Stripe can show a CAPTCHA. Run it separately as described in
`TESTING.md`, or set `STRIPE_HOSTED_BROWSER_TEST=1` to include it in the full
run. A direct
`npm run test:integration` still skips Stripe tests when no key is configured.

To try Stripe's documented CAPTCHA test card, run the full-flow spec with a
headed browser and a human present:

```sh
STRIPE_CAPTCHA_INTERACTIVE=1 npx playwright test -c tests/integration/playwright.config.js tests/integration/full-flow.spec.js --headed --workers=1
```

Set `STRIPE_INTEGRATION_TEST_KEY` and the usual integration settings first.
The card-setup step uses Stripe test card `4000 0000 0000 1208`, pauses in the
Playwright Inspector after submission, and asks the operator to complete the
CAPTCHA in the browser and resume. Stop the run if no CAPTCHA appears: the test
does not automatically detect or solve it. Stripe documents this card for
payment CAPTCHA simulation; its behavior in a hosted Checkout **setup-mode**
session must be verified with the actual Stripe sandbox. The ordinary automated
test continues to use `4242 4242 4242 4242`. Interactive CAPTCHA mode is skipped
in CI. This test card does not force CAPTCHA for live customers.

The key must start with `sk_test_` or `rk_test_` and have permission to read
the Stripe account and manage customers, Checkout setup sessions and payment
methods. Live keys are rejected. The test requires internet access from both
the SaaShup container and Playwright's browser, an integration stack with no
existing buyer association (and either no configured Stripe account or the same
sandbox account), and
the usual PaaShup token and Docker prerequisites. It signs in as the local test
buyer, sets up a sandbox test card, and verifies billing and ordering with an
Nginx customer instance. Direct or interactive runs can exercise hosted Checkout.
It checks that the buyer's monthly
price increases on creation and retains its peak after deletion, as well as
last-card removal before and after instance deletion. The full-flow tests also use Nginx by
default, verifying the image version in PaaShup and the HTTP server header.

The test restores its template catalog and profile and attempts to remove its
instance, including after failure. It leaves the created test customer in the
Stripe sandbox for inspection; the integration PaaShup context retains its
association until the stack is reset. A failure during an uncertain container
creation may require manual cleanup before retrying. The Stripe account key is
stored in the integration stack's SaaShup data volume, which `integration:down`
removes. Full-flow Playwright traces are disabled while the key is set so the
key and Checkout session URLs are not recorded in trace artifacts.
The local environment file loads only `STRIPE_INTEGRATION_TEST_KEY` for this
test; other integration settings still need to be exported as usual.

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
| Prometheus | http://127.0.0.1:9090/ |
| Grafana | http://127.0.0.1:3002/ |
| Forgejo | http://127.0.0.1:3003/forge/ |

Grafana and Forgejo allow Keycloak sign-in only for members of the
`SaasHup-Admins` group in the integration realm (the `admin` / `saashup` test
account is a member). Forgejo uses the Keycloak user ID as the
username for new accounts, so reserved names such as `admin` can sign in. Their local test accounts remain available:
Grafana `admin` / `integration-only` and Forgejo `integration-admin` /
`integration-only`. Forgejo data persists in a Compose volume. Prometheus does not provide Keycloak login; its port binds to localhost, and
Grafana accesses Prometheus internally. Prometheus discovers the labeled
services via the Docker socket. `integration:down` removes their named data
volumes too.
Override their ports with `INTEGRATION_PROMETHEUS_PORT`, `INTEGRATION_GRAFANA_PORT` and
`INTEGRATION_FORGE_PORT`.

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
- `INTEGRATION_APP_PAASHUP_URL`: URL used by the app container to reach PaaShup, default `http://integration-paashup:8000`. The old `INTEGRATION_NETBOX_URL` name is also supported.
- `INTEGRATION_PAASHUP_TOKEN`: required API token for PaaShup.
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
- `INTEGRATION_IMAGE`: image to enroll/order, default `nginx`.
- `INTEGRATION_IMAGE_VERSION`: image tag, default `1.30.8`.
- `INTEGRATION_WEBHOOK_IMAGE_VERSION`: second pullable tag for `INTEGRATION_IMAGE`; default `1.30.9` for the default Nginx image. When set to a different tag, the suite triggers the registry webhook and verifies the SMTP notification.
- `INTEGRATION_IMAGE_PORT`: private container port, default `80` (`3000` for `saashup/curioo-tiles`).
- `INTEGRATION_LOG_DRIVER`: container log driver configured by create/order tests, default `syslog`.
- `INTEGRATION_SYSLOG_ADDRESS`: syslog address used when `INTEGRATION_LOG_DRIVER=syslog`, default `udp://127.0.0.1:5514`.
- `INTEGRATION_SYSLOG_TAG`: syslog tag used when `INTEGRATION_LOG_DRIVER=syslog`, default `{{.Name}}`.
- `INTEGRATION_SMTP_OUTPUT_DIR`: directory where the SMTP sink writes received mail, default `tests/integration/smtp-out`.

## What It Checks

Two independent integration specs also run with the suite:

- `billing-persistence.spec.js` writes isolated daily snapshots to real PaaShup,
  recreates the store and billing API, and checks the per-template monthly peak,
  buyer isolation, upcoming estimate, and context cleanup. Its HTTP identity is
  supplied by the test; it does not exercise Stripe or the daily inventory job.
- `payment-coordination.spec.js` checks that card removal and instance creation
  cannot hold the same buyer's operation status in the customer context at the
  same time. It uses a mocked PaaShup client and does not issue concurrent Stripe
  or instance API requests.

The serial full-flow integration tests first verify Keycloak browser sign-in and bearer authentication, then:

1. Saves an integration config profile through the real admin config endpoint.
2. Checks PaaShup/Paashup connectivity.
3. Enrolls an image with `/create?wait=true`.
   The integration profile sets 0.25 CPU and 256 MB; the test inspects the actual Docker configuration of newly enrolled and ordered containers through the agent. It also checks that a shared enrollment limit blocks orders across different buyers. Set `INTEGRATION_AGENT_INSPECT_URL` if the test runner cannot reach the local agent at `http://127.0.0.1:1881`.
4. Verifies `/enroll/limit` returns the enrolled image.
5. Creates an order instance from that enrolled image.
6. Verifies `/order/limit` returns the created instance.
7. Opens `/catalog` and `/order?template=...` in Chromium to confirm the UI sees the data.
8. When `INTEGRATION_WEBHOOK_IMAGE_VERSION` is set, triggers the enrolled template's authenticated registry webhook and verifies the ready email is written to `tests/integration/smtp-out/messages.jsonl`.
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

## MCP OAuth discovery and refresh

The integration stack uses the configured OpenAI API key for the assistant.
Set `OPENAI_API_KEY` (or `INTEGRATION_OPENAI_API_KEY`) and/or
`ANTHROPIC_API_KEY` (or `INTEGRATION_ANTHROPIC_API_KEY`) in the ignored
`tests/integration/.env.integration` file. The legacy spelling
`ANTROPIC_API_KEY` is also accepted. `npm run integration:up` reads the
file without printing the key. Keys in this file take precedence over keys
in the shell environment. The default model is `gpt-4.1-mini`; set
`INTEGRATION_ASSISTANT_AI_MODEL` to choose another. The assistant integration
tests send real requests to each configured provider and incur normal API
usage. They restore the prior assistant provider and skip a provider test if its key is
missing. Set `INTEGRATION_OPENAI_TEST_MODEL` or `INTEGRATION_ANTHROPIC_TEST_MODEL` to override the test model; the default for Anthropic is
`claude-haiku-4-5` model for the Anthropic test. Do not commit API keys.

`mcp-oauth.spec.js` exercises protected-resource discovery, a Keycloak authorization
code login with PKCE, a refresh-token exchange, administrator access to MCP tools,
and denial of external MCP access for a buyer. It runs with the regular integration suite. The realm
fixture's `saashup-mcp-integration` client and its localhost callback are for
this test only.

For a deployed server, configure `OIDC_REDIRECT_URI` with the public HTTPS
SaaShup origin, `OIDC_ISSUER_URL` with the externally reachable Keycloak realm
issuer and `OIDC_BEARER_AUDIENCE` with the intended API audience. Register each
assistant in Keycloak using its actual supported client registration method and
exact callback URL. Enable authorization code and PKCE S256, include verified
email in access tokens, and add an audience mapper for the configured SaaShup
API audience. Configure Keycloak's refresh-token and session lifetimes to suit
that deployment. Do not copy the integration callback or client into production.
Client registration capabilities differ between assistants and Keycloak setups;
this test client does not guarantee that a given hosted connector can register
with a particular realm. The assistant must be able to reach both the public MCP
URL and Keycloak, and handle refresh tokens itself.
