# SaaShup

Self-service platform to deploy, upgrade and run Docker applications on managed hosts.

SaaShup works with [PaaShup](https://github.com/SaaShup/paashup) and an [agent](https://github.com/SaaShup/agent) on each Docker host. Admins describe applications as templates. Users order instances of them, or enroll their own images. SaaShup creates the containers, wires the DNS and reverse proxy, keeps them up to date when new image versions are pushed, and notifies the people concerned.

![Version](https://img.shields.io/github/package-json/v/SaaShup/saashup)
![Node](https://img.shields.io/badge/node-24--alpine-green)
![License](https://img.shields.io/github/license/SaaShup/saashup)
![Last Commit](https://img.shields.io/github/last-commit/SaaShup/saashup)
![Repo Size](https://img.shields.io/github/repo-size/SaaShup/saashup)
![Top Language](https://img.shields.io/github/languages/top/SaaShup/saashup)
![CI](https://github.com/SaaShup/saashup/actions/workflows/ci.yml/badge.svg)

## Run

```sh
docker run -d -v saashup:/data \
 -p 1880:1880 --name saashup \
 ghcr.io/saashup/saashup
```

Set `PUBLIC_IMAGE=true` or `PUBLIC_IMAGE=1` to allow any signed-in user to order or enroll images. When `PUBLIC_IMAGE` is unset, `false`, or `0`, only emails listed in `ADMIN_ALLOWED_EMAILS` can order or enroll images.

## Documentation

- [Authentication](docs/authentication.md)
- [Config profiles](docs/config-profiles.md)
- [Public website APIs](docs/public-website-apis.md)
- [Registry webhooks](docs/registry-webhooks.md)
- [Operations](docs/operations.md)
- [Testing](TESTING.md)
- [Contributing](docs/contributing.md)

## Development

```sh
npm ci
npm run dev
```

## Test

```sh
npm test
```

## API documentation

The OpenAPI 3.0 document is available at `GET /openapi.json`. It describes the HTTP routes, including authentication requirements and asynchronous operations. Browse and try the API interactively with Swagger UI at `/api-docs/`.

## Browser AI assistant

Visit `/assistant` to use the SaaShup conversational assistant. Without an AI provider it recognizes a limited set of requests. When configured, it streams model responses and can read instances, templates, account details, and version information. Instance creation, restart and deletion require user confirmation. It uses your signed-in account. Model-backed conversation history is stored in the current browser tab, survives refresh and is not shared across devices.

An administrator can configure the AI assistant under **Tools → MCP** in the admin console. Saved settings take effect immediately and override the initial server environment values. API keys are stored in `/data/assistant-settings.json` with restricted file permissions and are never returned to the browser. Persist and protect `/data`; replicas must share it to use the same settings. The container defaults to `ASSISTANT_AI_PROVIDER=openai` and `ASSISTANT_AI_MODEL=gpt-4.1-mini`; add an `OPENAI_API_KEY` to enable it. Alternatively, select `anthropic`, set a model available on that provider account, and provide `ANTHROPIC_API_KEY`. These settings can also be supplied as environment variables. Keep the key on the server and restrict access to container configuration. Provider API usage is billed separately. Messages and sanitized tool results are sent to the configured provider.

For project publishing, SaaShup automatically creates and operates a publisher container on its own host through PaaShup. Configure a default PaaShup profile and a Forgejo registry credential on that host; the credential must also permit repository and release creation. SaaShup discovers the host, registry, and shared Docker network, and generates a private publisher secret in `/data`. It retries if PaaShup or Forgejo becomes available later. The publisher image matching the SaaShup version must be available as `ghcr.io/saashup/publisher`. An administrator can check `/admin/publisher-status` for provisioning status.

The image defaults to `PUBLISHER_CONTAINER_NAME=saashup-publisher`. Leave `PUBLISHER_NETWORK` and `PUBLISHER_FORGEJO_URL` empty for automatic discovery; set them only when a specific shared network or internal Forgejo URL is required. Persist `/data` across restarts so the generated publisher secret remains the same. AI provider credentials and the PaaShup/Forgejo connection are deployment-specific and are not included in the image.

The public MCP tool reference is available at `/mcp-docs.html` (machine-readable JSON at `/mcp-tools.json`). It describes all supported tools; actual availability and execution depend on the caller's permissions and server configuration.

`npm run coverage:text` reports unit-test coverage for `server.js`, `api/`, and `lib/`. It does not measure browser code in `public/`, publisher scripts, or coverage from the Playwright and integration suites. Run `npm test` for unit and browser tests and `npm run integration:full` for the separate integration suite; the coverage percentage alone is not a measure of those suites.

`ASSISTANT_DAILY_REQUEST_LIMIT` sets the number of AI chat requests per user per UTC day (default 100); `ASSISTANT_MAX_OUTPUT_TOKENS` limits tokens per model step (default 1024, maximum 8192). The request counter is stored in `/data/assistant-usage.sqlite`, so persist `/data` and share it across replicas if they must share a limit. These limits are not a monetary spending cap: model calls, inputs and provider prices vary. Apply an appropriate provider-side spending limit as well. Action proposals expire after ten minutes and are lost on restart; users must confirm again after expiry. Each action still passes SaaShup's existing authorization and billing checks.

The assistant's tools require OIDC and a non-empty `ADMIN_ALLOWED_EMAILS` configuration, as described below. The OIDC redirect URI must use the same public origin as the assistant page. Existing owner and administrator permissions apply to tool calls. The browser assistant uses a same-origin session bridge; the `/mcp` endpoint continues to require a bearer access token.

## MCP

MCP clients can connect to `/mcp` using Streamable HTTP. Enable OIDC bearer authentication as described in [Authentication](docs/authentication.md), configure `ADMIN_ALLOWED_EMAILS`, and supply a Keycloak access token as an `Authorization: Bearer <access-token>` header. The token must contain the configured audience and an email with `email_verified: true`. MCP is unavailable when OIDC is disabled or the administrator allowlist is empty, and rejects requests carrying a browser Origin header. MCP forwards the token to the API, which also applies each route's access rules.

The server exposes tools for the application API, including inventory, configuration, templates, and container operations. Tool names combine the HTTP method and route, for example `get_instances` and `post_create`. Supply path and query parameters in `path` and `query` objects and request payloads in `body`. Results include the HTTP status, content type, and response body. Page routes, login redirects, static assets, public APIs and webhook receivers are excluded. Some operations run asynchronously; a successful request can mean the operation was started rather than completed. Tools can modify or delete infrastructure and configuration, and results can contain sensitive configuration.

Administrator MCP clients can also read `saashup://docs/management` for image and container workflows and `saashup://docs/openapi` for the full API specification. The `deploy_to_saashup` prompt and `saashup://docs/local-deploy` describe the local integration Forgejo deployment workflow. MCP clients must support resources to read these documents. Tool schemas describe known JSON fields while allowing additional API-specific fields.

Owners can list, start, stop, restart, kill, and delete their own instances and edit or delete their own enrolled templates. Bulk operations and upgrades remain administrator actions. Non-admin MCP clients see only the owner tools; template lists are restricted to their own templates. Ownership is determined by the recorded container owner label or profile's owner environment variable, and template creator email. Containers without a matching recorded owner are inaccessible to owners. For an instance without a recorded DNS name, owner deletion removes the container but leaves DNS cleanup to an administrator. Profiles and their upstream credentials must be controlled by administrators.
