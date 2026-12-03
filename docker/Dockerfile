# One image for all four services. SERVICE_ROLE and the compose `user:` pick the role.
FROM node:26.14.0-bookworm-slim

RUN npm install --global pnpm@11.10.0 && npm cache clean --force

# One non-root Linux user per service.
RUN set -eux; \
    for entry in vaultsvc:1001 buyersvc:1002 provalpha:1003 provbeta:1004; do \
      name="${entry%%:*}"; id="${entry##*:}"; \
      groupadd --gid "$id" "$name"; \
      useradd --uid "$id" --gid "$id" --no-create-home --shell /usr/sbin/nologin "$name"; \
    done; \
    mkdir -p /data && chmod 0755 /data

WORKDIR /app

# Dependencies first, so source edits do not reinstall them.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/services/package.json apps/services/package.json
RUN pnpm install --frozen-lockfile --prod --filter "@euthyna/services..."

COPY apps/services apps/services
COPY docker/init-data.sh docker/init-data.sh
COPY docker/addresses.json docker/addresses.json

ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=8080
WORKDIR /app/apps/services
EXPOSE 8080
CMD ["node", "src/main.ts"]
