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

Visit `/assistant` to use the SaaShup conversational assistant. It recognizes a limited set of requests for instances, templates, account details, and version information. List instances before requesting an action by its exact name; supported actions run immediately. It uses your signed-in account and does not download a model or require a GPU. Conversations stay in the current page session.

The assistant's tools require OIDC and a non-empty `ADMIN_ALLOWED_EMAILS` configuration, as described below. The OIDC redirect URI must use the same public origin as the assistant page. Existing owner and administrator permissions apply to tool calls. The browser assistant uses a same-origin session bridge; the `/mcp` endpoint continues to require a bearer access token.

## MCP

MCP clients can connect to `/mcp` using Streamable HTTP. Enable OIDC bearer authentication as described in [Authentication](docs/authentication.md), configure `ADMIN_ALLOWED_EMAILS`, and supply a Keycloak access token as an `Authorization: Bearer <access-token>` header. The token must contain the configured audience and an email with `email_verified: true`. MCP is unavailable when OIDC is disabled or the administrator allowlist is empty, and rejects requests carrying a browser Origin header. MCP forwards the token to the API, which also applies each route's access rules.

The server exposes tools for the application API, including inventory, configuration, templates, and container operations. Tool names combine the HTTP method and route, for example `get_instances` and `post_create`. Supply path and query parameters in `path` and `query` objects and request payloads in `body`. Results include the HTTP status, content type, and response body. Page routes, login redirects, static assets, public APIs and webhook receivers are excluded. Some operations run asynchronously; a successful request can mean the operation was started rather than completed. Tools can modify or delete infrastructure and configuration, and results can contain sensitive configuration.

Administrator MCP clients can also read `saashup://docs/management` for image and container workflows and `saashup://docs/openapi` for the full API specification. The `deploy_to_saashup` prompt and `saashup://docs/local-deploy` describe the local integration Forgejo deployment workflow. MCP clients must support resources to read these documents. Tool schemas describe known JSON fields while allowing additional API-specific fields.

Owners can list, start, stop, restart, kill, and delete their own instances and edit or delete their own enrolled templates. Bulk operations and upgrades remain administrator actions. Non-admin MCP clients see only the owner tools; template lists are restricted to their own templates. Ownership is determined by the recorded container owner label or profile's owner environment variable, and template creator email. Containers without a matching recorded owner are inaccessible to owners. For an instance without a recorded DNS name, owner deletion removes the container but leaves DNS cleanup to an administrator. Profiles and their upstream credentials must be controlled by administrators.
