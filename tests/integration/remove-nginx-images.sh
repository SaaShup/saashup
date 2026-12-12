#!/bin/sh
# Remove only the Nginx tags used by the integration fixtures. Never force
# removal: another container may still depend on the same image.
set -u

remove_image() {
  image=$1
  if ! sudo docker image inspect "$image" >/dev/null 2>&1; then
    return
  fi
  if [ -n "$(sudo docker ps -aq --filter "ancestor=$image")" ]; then
    printf 'Keeping %s: a container still uses it.\n' "$image"
    return
  fi
  if ! sudo docker image rm "$image"; then
    printf 'Could not remove %s; it may still be in use.\n' "$image" >&2
  fi
}

remove_image nginx:1.30.8
remove_image nginx:1.30.9
if [ "${INTEGRATION_IMAGE:-nginx}" = nginx ]; then
  if [ -n "${INTEGRATION_IMAGE_VERSION:-}" ]; then
    remove_image "nginx:$INTEGRATION_IMAGE_VERSION"
  fi
  if [ -n "${INTEGRATION_WEBHOOK_IMAGE_VERSION:-}" ]; then
    remove_image "nginx:$INTEGRATION_WEBHOOK_IMAGE_VERSION"
  fi
fi
