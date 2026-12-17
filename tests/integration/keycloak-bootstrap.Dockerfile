FROM node:24-alpine
RUN mkdir -p /bootstrap && chmod 755 /bootstrap
COPY --chmod=644 keycloak-clients.cjs /bootstrap/keycloak-clients.cjs
USER node
ENTRYPOINT ["node", "/bootstrap/keycloak-clients.cjs"]
