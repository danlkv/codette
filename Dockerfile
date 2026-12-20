# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Danylo Lykov

# ── Stage 1: build client ─────────────────────────────────────────────────────
FROM node:20-alpine AS client-builder
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY client/package*.json client/
RUN npm --prefix client ci
COPY client/ client/
COPY shared/ shared/
RUN npm --prefix client run build

# ── Stage 2: runtime ─────────────────────────────────────────────────────────
FROM node:20-alpine
WORKDIR /app/server
COPY server/package*.json ./
RUN npm ci --omit=dev
COPY server/ ./
COPY shared/ /app/shared/
COPY host/ /app/host/
COPY cli/ /app/cli/
COPY web/ /app/web/
COPY adapters/ /app/adapters/
COPY package*.json /app/
COPY --from=client-builder /app/node_modules /app/node_modules
COPY install.sh /app/install.sh
# Copy the committed template plus any operator overlay (e.g. oidc-providers.deploy.jsonc)
# present in the build context. Prod points CODETTE_OIDC_PROVIDERS_FILE at the overlay.
COPY oidc-providers*.jsonc /app/
COPY --from=client-builder /app/client/dist /app/client/dist
RUN mkdir -p /data
EXPOSE 3000
CMD ["node", "src/index.js"]
