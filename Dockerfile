# syntax=docker/dockerfile:1
#
# Runs the server over Streamable HTTP (MCP_WP_TRANSPORT=http) as a network
# service. Desktop clients keep using stdio via `npx @instawp/mcp-wp`; this
# image is for hosting it somewhere always-on.
#
#   docker build -t mcp-wp .
#   TOKEN=$(openssl rand -hex 32); echo "$TOKEN"   # give this to the client
#   docker run -p 8080:8080 -e MCP_WP_AUTH_TOKEN=$TOKEN \
#     -e WORDPRESS_API_URL=... -e WORDPRESS_USERNAME=... -e WORDPRESS_PASSWORD=... mcp-wp
#
# Clients then POST to http://host:8080/mcp with `Authorization: Bearer <token>`.

ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-slim AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
# --ignore-scripts: the `prepare` hook runs tsc, and the sources are not copied yet.
# package-lock.json is not tracked in this repo, so a fresh clone has none; without a
# lockfile npm's resolver crashes on the dependency tree's peer ranges, hence
# --legacy-peer-deps on that path. Build with a lockfile present for reproducible images.
RUN if [ -f package-lock.json ]; then npm ci --ignore-scripts; else npm install --ignore-scripts --legacy-peer-deps; fi

FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:${NODE_VERSION}-slim AS runtime
ENV NODE_ENV=production \
    MCP_WP_TRANSPORT=http \
    PORT=8080 \
    HOST=0.0.0.0
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/build ./build
COPY --from=build --chown=node:node /app/package.json ./
# Numeric uid so a Kubernetes runAsNonRoot check can verify it.
USER 1000:1000
EXPOSE 8080
HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "build/server.js"]
