FROM node:24-alpine
RUN apk add --no-cache git docker-cli
WORKDIR /app
COPY scripts/integration-publisher.cjs /app/server.cjs
COPY scripts/local-forge-publish.cjs /app/publish.cjs
COPY scripts/publisher-version.cjs /app/publisher-version.cjs
CMD ["node", "/app/server.cjs"]
