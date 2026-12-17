ARG KEYCLOAK_TAG=v1.4.0
FROM ghcr.io/saashup/keycloak:${KEYCLOAK_TAG}
COPY --chmod=644 keycloak-realm.json /tmp/integration-realm.json
