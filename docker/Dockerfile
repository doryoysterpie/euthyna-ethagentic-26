# One image for all four services. SERVICE_ROLE and the compose `user:` pick the role.
FROM node:26.14.0-bookworm-slim AS base
RUN npm install --global pnpm@11.10.0 && npm cache clean --force
WORKDIR /app

# Build stage: compile the shared record package to dist/.
FROM base AS build
COPY scripts/prepare-hooks.mjs scripts/prepare-hooks.mjs
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/services/package.json apps/services/package.json
RUN pnpm install --frozen-lockfile --filter "@euthyna/services..."
COPY packages/shared packages/shared
RUN pnpm --filter @euthyna/shared build

# Runtime stage: production dependencies, the built shared package and the service source.
FROM base

# One non-root Linux user per service.
RUN set -eux; \
    for entry in vaultsvc:1001 buyersvc:1002 provalpha:1003 provbeta:1004; do \
      name="${entry%%:*}"; id="${entry##*:}"; \
      groupadd --gid "$id" "$name"; \
      useradd --uid "$id" --gid "$id" --no-create-home --shell /usr/sbin/nologin "$name"; \
    done; \
    mkdir -p /data && chmod 0755 /data

COPY scripts/prepare-hooks.mjs scripts/prepare-hooks.mjs
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/services/package.json apps/services/package.json
RUN pnpm install --frozen-lockfile --prod --filter "@euthyna/services..."
COPY --from=build /app/packages/shared/dist packages/shared/dist

COPY apps/services apps/services
COPY docker/init-data.sh docker/init-data.sh

ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=8080
WORKDIR /app/apps/services
EXPOSE 8080
CMD ["node", "src/main.ts"]
