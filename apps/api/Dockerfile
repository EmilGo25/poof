# Poof API (NestJS + Prisma) for the hosted server. Build from the repo root:
#   docker buildx build --platform linux/arm64 -f apps/api/Dockerfile -t poof-api .
FROM node:26-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
# npm ci validates every workspace in the lockfile, so copy all workspace manifests…
COPY apps/api/package.json apps/api/
COPY apps/shell/package.json apps/shell/
COPY infra/aws/package.json infra/aws/
COPY packages/manifest/package.json packages/manifest/
COPY packages/events/package.json packages/events/
COPY agents/factory/package.json agents/factory/
# …the Prisma schema, for the client generated on install…
COPY apps/api/prisma apps/api/prisma
COPY apps/api/prisma.config.ts apps/api/
# …and install only what the API needs. DATABASE_URL is a dummy: generate doesn't connect.
RUN DATABASE_URL=postgresql://build@localhost/build npm ci -w @poof/api -w @poof/manifest -w @poof/events
COPY packages/manifest packages/manifest
COPY packages/events packages/events
COPY apps/api apps/api
RUN npm run build -w @poof/manifest -w @poof/events -w @poof/api

FROM node:26-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
ENV HOST=0.0.0.0 PORT=4001
WORKDIR /app
COPY --from=build --chown=node:node /app /app
# Publish's apply job checks out infra/projects at this commit (D37); last, so it doesn't bust the cache.
ARG POOF_COMMIT=
ENV POOF_COMMIT=$POOF_COMMIT
USER node
EXPOSE 4001
# Apply pending migrations, then serve.
CMD ["sh", "-c", "cd apps/api && npx prisma migrate deploy && exec node dist/main.js"]
