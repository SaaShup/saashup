# Config Profiles

The admin UI supports multiple named PaaShup configs. In the Config menu, choose or enter a profile name, fill the PaaShup URL, token, optional proxy URL, optional domain, optional host tag slug and optional SMTP config in `user:pwd@host:port` format, then save.

PaaShup v1 tokens and v2 tokens are both supported: v1 tokens are sent as `Authorization: Token <token>`, while tokens starting with `nbt_` and containing a dot are sent as `Authorization: Bearer <token>`.

Create, Upgrade, Operate, Delete, host refresh, instance refresh and image refresh all use the selected profile. When a domain is set, Create turns a short instance name into an FQDN by appending that domain. When a tag is set, Create, Upgrade, Operate and refresh lists first load hosts with that tag. Create selects the matching host with the fewest containers.

Each config also has an `Upgrade hosts in parallel` toggle (`parallel_upgrade`), off by default. When it is on, Upgrade and registry webhooks recreate containers on different Docker hosts at the same time, while containers on the same host are still recreated one at a time.

Profiles also offer CPU and memory limits per container using the PaaShup presets. New profiles default to 0.25 CPU and 256 MB; profiles saved before these settings were introduced remain unlimited unless changed. SaaShup sends the selected limits to PaaShup when it creates a container, including the first container for an enrollment and later buyer orders. Changing a profile does not update existing containers.

The instance limit per enrollment is shared across all users for that template, includes stopped instances and the first enrollment container, and is separate from the template's per-user limit. New profiles default to five; existing profiles remain unlimited until configured. Zero prevents new instances, and a blank value means unlimited. SaaShup refuses creation if it cannot verify the inventory. Replicas must share `DATAPATH` for creation locks. If a creation stops with an uncertain result, its lock remains under `enrollment-instance-locks`; investigate the PaaShup inventory and any in-flight operations before removing the corresponding lock directory. Its name is the SHA-256 hash of the JSON array of the lowercase profile and template names.

Each config also has a `Max instances` value from 0 to 10, defaulting to 1. Orders are limited per signed-in user and config profile. The limit and usage counters are persisted in `app-state.json` under `DATAPATH` (`/data` in the Docker image). When a profile has SMTP config and `APP_OWNER_EMAIL` is set, ready emails are sent to the requester with the owner address copied.

Enroll requests reject duplicate image names for the same user and config profile. To block specific images from `/enroll`, set `SAASHUP_ENROLL_BLOCKED_IMAGES` to a comma-separated list, for example `traefik,agent`.

Use the Config page export/import buttons to move saved config profiles, create templates and order counters from one container to another. Export downloads a JSON file, and import replaces those persisted values in the target container.

## Shared customer, branding and billing storage

SaaShup keeps these shared records in PaaShup, using one stable storage profile
regardless of the currently selected deployment profile. The non-secret locator
`shared-storage-scope.json` in the SaaShup data directory records the profile,
PaaShup address and original scope tag. Include this file with data-directory
backups. Profile tokens remain in the existing configuration, not this locator.
The storage profile must remain configured with the same PaaShup address; its
token may be rotated. Editing its deployment tag does not rename existing data.

On an existing installation without a locator, startup searches configured
PaaShup servers for the existing customer, branding and billing contexts. If
exactly one profile scope contains shared data, SaaShup keeps using it; if none
exists, it selects the currently configured profile. If data is split across
scopes or an older scope cannot be identified, startup stops rather than
silently hiding or overwriting data. Reconcile those contexts before restarting.
