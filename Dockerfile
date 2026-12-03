# syntax=docker/dockerfile:1.7

############################ build ############################
FROM node:24-bookworm-slim AS build
WORKDIR /app
# Toolchain only for the rare case better-sqlite3 has no prebuilt binary for the platform.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci
COPY web/package.json web/package-lock.json ./web/
RUN npm --prefix web ci

COPY tsconfig.json ./
COPY src ./src
COPY web ./web
RUN npm run build && npm run build:web && npm prune --omit=dev

############################ runtime ############################
FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    DATA_DIR=/data \
    WEB_DIR=/app/web/dist
WORKDIR /app
# npm/npx are not needed at runtime; removing them shrinks the attack surface.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /usr/local/lib/node_modules/corepack /usr/local/bin/corepack \
 && mkdir -p /data && chown node:node /data

COPY --from=build --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/dist ./dist
COPY --from=build --chown=root:root /app/web/dist ./web/dist
COPY --chown=root:root console ./console
COPY --chown=root:root package.json ./
COPY --chown=root:root --chmod=0755 docker/entrypoint.sh /usr/local/bin/mcp-gateway-entrypoint

# The entrypoint starts as root only to make /data writable (NAS host folders), then drops
# to PUID:PGID (default 1000:1000 = "node") with setpriv. The gateway never runs as root.
# Running with --user <uid>:<gid> skips that step entirely.
#
# Defaults below show up pre-filled in container UIs (e.g. Synology Container Manager).
# Only PUBLIC_URL normally needs a value: the external https:// address of this gateway.
# "auto" means "not set / decide automatically" (some UIs reject empty values).
#   ADMIN_PORT=8081     admin UI/API on its own port (do not expose it to the internet)
#   TRUST_PROXY=true    trust one reverse-proxy hop (Tailscale Serve, Caddy, DSM, nginx)
#   COOKIE_SECURE=auto  Secure admin cookie on https, plain cookie on http://LAN
#   PUID/PGID=auto      run as the owner of /data (or 1000:1000 when /data is owned by root)
#   ADMIN_USERNAME/ADMIN_PASSWORD  first admin account, used only while the database is empty
#                       (password >= 12 chars; auto = one-time password printed to the log)
ENV PUBLIC_URL=auto \
    ADMIN_USERNAME=admin \
    ADMIN_PASSWORD=auto \
    ADMIN_PORT=8081 \
    TRUST_PROXY=true \
    COOKIE_SECURE=auto \
    PUID=auto \
    PGID=auto
VOLUME ["/data"]
EXPOSE 8080 8081
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["node", "dist/cli/healthcheck.js"]
ENTRYPOINT ["mcp-gateway-entrypoint"]
