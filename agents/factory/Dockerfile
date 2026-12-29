# Poof factory worker for AgentCore Runtime (ARM64 only). Build from the repo root:
#   docker buildx build --platform linux/arm64 -f agents/factory/Dockerfile -t poof-factory .
FROM --platform=linux/arm64 node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# npm ci validates every workspace in the lockfile, so copy all workspace manifests…
COPY apps/api/package.json apps/api/
COPY apps/shell/package.json apps/shell/
COPY infra/aws/package.json infra/aws/
COPY packages/manifest/package.json packages/manifest/
COPY packages/events/package.json packages/events/
COPY agents/factory/package.json agents/factory/
# …but install only what the worker needs.
RUN npm ci --ignore-scripts -w @poof/events -w @poof/factory-worker
COPY packages/events packages/events
COPY agents/factory agents/factory
RUN npm run build -w @poof/events && npm run build -w @poof/factory-worker

FROM --platform=linux/arm64 node:22-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates openssh-client \
  && rm -rf /var/lib/apt/lists/*
# Headless Chromium for clips of errors (D42). A layer of its own: it only changes with playwright-core.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers
COPY --from=build /app/node_modules/playwright-core /opt/playwright-core
RUN node /opt/playwright-core/cli.js install --with-deps --only-shell chromium \
  && rm -rf /opt/playwright-core /var/lib/apt/lists/* && chmod -R a+rX /opt/browsers
ENV HOME=/home/node \
    WORKSPACE_DIR=/tmp/poof-work \
    PORT=8080
WORKDIR /app
COPY --from=build --chown=node:node /app /app
USER node
EXPOSE 8080
CMD ["node", "agents/factory/dist/server.js"]
