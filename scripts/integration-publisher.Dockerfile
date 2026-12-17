FROM node:24-alpine
RUN apk add --no-cache git docker-cli
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY scripts/integration-publisher.cjs /app/server.cjs
COPY scripts/local-forge-publish.cjs /app/publish.cjs
COPY scripts/publisher-version.cjs /app/publisher-version.cjs
COPY scripts/publisher-repository.cjs /app/publisher-repository.cjs
COPY scripts/publisher-commit.cjs /app/publisher-commit.cjs
COPY scripts/publisher-tar.cjs /app/publisher-tar.cjs
COPY scripts/publisher-build.cjs /app/publisher-build.cjs
COPY scripts/publisher-release.cjs /app/publisher-release.cjs
CMD ["node", "/app/server.cjs"]
