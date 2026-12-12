# One Node image for every service (api, worker, migrate, reconciler, leaderboard,
# analytics); compose picks the command.

# node:22-bookworm-slim, multi-arch index digest as of 2026-12-12.
FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS base
WORKDIR /app
# Dev-only diagram tooling pulls in puppeteer; never download Chromium in images.
ENV PUPPETEER_SKIP_DOWNLOAD=1

FROM base AS build
COPY package.json package-lock.json ./
# npm's download cache lives in a BuildKit cache mount: it survives failed builds and
# cache-busting package.json edits, so a retry after a network error resumes instead
# of downloading everything again.
RUN --mount=type=cache,target=/root/.npm npm ci --fetch-retries=5 --fetch-retry-maxtimeout=120000
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build

FROM base AS runtime
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --fetch-retries=5 --fetch-retry-maxtimeout=120000
# Docker CLI only (no daemon): the worker starts sandboxes through the host's
# socket, mounted at /var/run/docker.sock.
COPY --from=docker:27.5.1-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
COPY web ./web
USER node
CMD ["node", "dist/src/api/server.js"]
