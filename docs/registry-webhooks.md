# Registry Webhooks

Registry webhooks must target a config profile explicitly:

```text
https://your-domain.example/registry-webhook/<config-profile>
```

For example, `/registry-webhook/curioocity-guide` uses the `curioocity-guide` config profile and only processes Docker hosts matching that profile's host tag. The profile-less `/registry-webhook` endpoint is not enabled.

The webhook accepts Docker Hub, GitHub Container Registry package events, Quay tag updates, and GitLab/CNCF distribution notification payloads when the payload includes an image repository and tag.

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
