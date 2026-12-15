# Deploy a local project to the integration stack

This administrator workflow supports ChatGPT over an existing SaaShup MCP connection. The integration-stack publisher receives project files, builds on the integration Docker host and publishes to the local Forgejo. It does not run application tests or CI. The project must fit in 200 UTF-8 text files and 500 KB, including `Dockerfile` and `.dockerignore`; binary files are not supported.

## Publish from ChatGPT

Start the integration stack with `npm run integration:up`. It creates a non-administrator `integration-publisher` Forgejo account and a private publisher service; the service creates and stores its own Forgejo token. The defaults are integration fixtures only. To change the service account password or internal publisher secret for a fresh stack, set `INTEGRATION_FORGE_PUBLISHER_PASSWORD` or `INTEGRATION_PUBLISHER_SECRET` before starting it. Existing accounts and stored tokens are not automatically rotated.

After connecting to SaaShup MCP as an administrator, ask ChatGPT to deploy the project. It should call `publish_project` with a repository name and the complete project text files. If no version is supplied, the first is `v1.0.0`; later releases increment the minor component of the highest stable semantic-version Git tag and reset the patch to zero (for example, `v1.2.3` becomes `v1.3.0`). Prerelease and non-semantic tags are ignored. An explicit unused version may also be supplied. Each subsequent call must use the same repository name and include the complete project again; omitted files are deleted from the next revision. The publisher builds locally, pushes the source and image, tags the revision and creates a release. Then it uses the SaaShup operations below to enroll or upgrade the image. Publishing alone is not a deployment. Existing profile, Docker host and registry configuration are required; see the prerequisites below. Failed steps can leave a repository, image or tag behind, so inspect Forgejo before retrying with a new version.

The publisher has access to the integration host's Docker socket and builds Dockerfiles supplied by the administrator. It is intended for the local integration environment and must not be exposed as a general multi-user build service.

## Prerequisites

1. Start the local integration stack as described in `tests/integration/README.md`. Sign into SaaShup MCP as an administrator. Configure a SaaShup profile with the integration PaaShup token, Docker host, domain and network needed by the application.
2. The integration publisher uses its `integration-publisher` service account. If using the optional standalone local script instead, create a personal Forgejo token with user-read, repository-write and package-write permissions and set `FORGEJO_TOKEN` in the local shell environment without placing it in the repository, command arguments, chat, logs, or MCP tool arguments.
3. Register the Forgejo registry and pull credentials in PaaShup for the integration Docker host. Use the exact host and port in the image reference, such as `127.0.0.1:3003`. Docker must be able to reach it from the Docker daemon's host. For this prototype the daemon must run on the same machine as Forgejo; `127.0.0.1` on a remote daemon points to that remote machine. The integration registry uses HTTP on loopback; configure the daemon to allow it if required. Registry provisioning in PaaShup is not yet automated.
4. For the optional standalone script, install Node.js, Git, and Docker locally. Its project must be a Git repository with a clean working tree, a `Dockerfile` and a `.dockerignore` in its root. Review the build context, ignored files and Git history before publishing: the Git push includes commit history and Docker can include files excluded from Git. The helper uses a temporary Docker configuration, so private base images requiring an existing Docker login are not supported in this first version. Select the local Docker daemon using `DOCKER_HOST` if necessary.

## Optional: publish from a local checkout

Choose a new lowercase repository name and a new Docker-compatible Git tag. A published version must not be reused. Run the publisher from the project directory (not from the SaaShup checkout):

```sh
node /path/to/saashup/scripts/local-forge-publish.cjs my-app v1.0.0
```

An MCP client can read `saashup://scripts/local-forge-publish.cjs` and write its exact contents to a temporary local file if the SaaShup checkout is unavailable. The script builds the current commit locally, creates or reuses a private repository in the authenticated user's personal namespace, pushes the current branch, pushes the image to the local Forgejo registry, creates and pushes the Git tag, and creates a Forgejo release. It disables Forgejo Actions for a new repository and requires Actions to be disabled on an existing repository before pushing. The JSON result includes the image name, version, commit and release URL. It never pushes to the project's existing Git remote. It refuses dirty worktrees, existing local or remote tags and existing package versions. The temporary Docker login is removed afterwards.

The steps are not transactional. If anything fails, stop and report which step failed; source, image, tag, or release may already exist. Inspect local Git and Forgejo before choosing a new version or recovering manually. Do not retry by overwriting an existing version. Never print the token or include it in a report.

## Enroll or upgrade with MCP

Read `saashup://docs/management` and inspect `get_session_user`, `get_templates` and `get_instances`. Resolve the exact SaaShup profile, published image, template and affected instances. Ask the administrator for any missing application settings, including the container port, network, DNS/instance names and other required runtime configuration; do not guess them. Confirm the Forgejo registry is configured in PaaShup before deployment. An HTTP success with an asynchronous `requested` status is not a completed deployment.

- **First deployment:** call `post_create` with `body.enroll_request: true`, `wait: true`, the selected profile, the publisher's `image` and `version`, an exact `template_name` and enrollment `instance`, and the required runtime fields. Check HTTP 200 and `status: finished`. Enrollment creates an enrollment instance. To create a separate first customer instance, call `post_create` with `order_request: true`, `order_template`, a distinct `instance`, the profile and `wait: true`; check the result, including any billing or limit error. Do not order if enrollment failed.
- **Existing template:** verify the template's image exactly matches the published image and identify all instances of that image in the selected profile. `post_recreate` upgrades *all* matching instances in the profile, not just one customer. Call it with `body.profile`, `image`, `version` and `wait: true`; only HTTP 200 with `status: finished` confirms that all matched containers became ready. If there are no matching containers, or any recreation fails, investigate and stop. Once the upgrade finishes, call `put_enroll_template_name` with the template name, profile and `{ "version": "<new version>" }` so future orders use the new version. If this update fails, report that existing instances were upgraded but the template still needs attention.

Inspect `get_instances` after deployment and report the published version, repository and release, deployment result, and verified instance URLs or statuses. A timeout, an HTTP 202 response, or an incomplete inventory does not establish success. SaaShup readiness is based on its container checks; it is not an application-specific external health check.
