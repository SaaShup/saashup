# Registry Webhooks

Registry webhooks must target a config profile explicitly:

```text
https://your-domain.example/registry-webhook/<config-profile>
```

For example, `/registry-webhook/curioocity-guide` uses the `curioocity-guide` config profile and only processes Docker hosts matching that profile's host tag. The profile-less `/registry-webhook` endpoint is not enabled.

The webhook accepts Docker Hub, GitHub Container Registry package events, Forgejo container package creation events, Quay tag updates, and GitLab/CNCF distribution notification payloads when the payload includes an image repository and tag. Forgejo package deletion and non-container events are ignored.

For ZIP projects, SaaShup links the Forgejo container package to the project repository and configures a repository package webhook after the first enrollment. The hook uses the template's secret and a five-second delay. A subsequent ZIP upload with the same name and profile updates that hook before publishing, then publishes a new image and release without creating a second instance. The webhook requests an upgrade of existing instances. Webhook delivery and upgrade errors are available in Forgejo's webhook delivery history and SaaShup's operation logs; publishing an image alone does not establish that the webhook was delivered.

For other existing Forgejo enrollments, link the container package to its Forgejo repository, then create a Forgejo webhook in the repository settings. Use the template's registry webhook URL with `?delay=5s`, select JSON and the **package** event, and enable the hook. The template image must match the Forgejo registry host, package owner and package name. Keep the URL private because it contains the template's webhook password. Forgejo must be able to reach the SaaShup URL; its webhook host allowlist may need configuration for private addresses.

Each template has its own registry webhook password. New templates receive a random password, which an administrator can change. Webhooks are rejected if the matching template has no password. Include the template name in the URL so the password is checked against that template:

```text
https://your-domain.example/registry-webhook/<config-profile>/<template>/<secret>
https://your-domain.example/registry-webhook/<config-profile>?secret=<secret>
```

The explicit template URL still verifies that the named template matches both the config profile and the pushed image repository.

Add `delay` to postpone processing after the webhook has been authenticated and accepted. For example:

```text
https://your-domain.example/registry-webhook/<config-profile>/<template>/<secret>?delay=300s
```

Use a whole number of seconds with an optional `s` suffix, from `0` to `600`. SaaShup immediately returns HTTP 202 after validating the request. Delays are kept in memory, so a restart before the delay expires cancels the pending work. Combine options with `&`, for example `?delay=300s&images_to_keep=2`.
