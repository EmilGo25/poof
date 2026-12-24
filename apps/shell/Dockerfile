# Poof shell (Next.js) for the hosted server. Build from the repo root:
#   docker buildx build --platform linux/arm64 -f apps/shell/Dockerfile -t poof-shell .
# The browser calls /api on this origin; Next proxies it to the API container (both baked in at build).
FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/shell/package.json apps/shell/
COPY infra/aws/package.json infra/aws/
COPY packages/manifest/package.json packages/manifest/
COPY packages/events/package.json packages/events/
COPY agents/factory/package.json agents/factory/
RUN npm ci --ignore-scripts -w @poof/shell -w @poof/manifest
COPY packages/manifest packages/manifest
COPY apps/shell apps/shell
ENV NEXT_PUBLIC_POOF_API=/api POOF_API_INTERNAL_URL=http://api:4001 NEXT_TELEMETRY_DISABLED=1
RUN npm run build -w @poof/manifest && cd apps/shell && npx next build

FROM node:26-bookworm-slim
ENV NODE_ENV=production NEXT_PUBLIC_POOF_API=/api POOF_API_INTERNAL_URL=http://api:4001 NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
COPY --from=build --chown=node:node /app /app
USER node
EXPOSE 3000
WORKDIR /app/apps/shell
CMD ["npx", "next", "start", "-p", "3000"]
