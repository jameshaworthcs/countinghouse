# The hosted demo's image (docs/HOSTED_DEMO.md): invented data, read-only, no keys. It is not for your own
# data: it always runs with FINANCE_PUBLIC_DEMO=1, which refuses to start on anything else.
#
# Dockerfile.dockerignore lets in only the files named here. The base is pinned by digest; change it on purpose.

FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS base

# What the server needs to run. No install scripts, here or below: none is needed, and one could run anything.
FROM base AS packages
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM base AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.web.json vite.config.ts ./
COPY src src
COPY scripts/demo-data.ts scripts/demo-data.ts
COPY tests/pdf.ts tests/pdf.ts
RUN npx vite build && find dist/web -name '*.map' -delete
# The server and the demo's generator as plain JavaScript, two folders down as src/server is, so what is found
# from there (package.json, dist/web) still is. Packages stay outside it.
RUN npx esbuild server=src/server/main.ts demo-data=scripts/demo-data.ts \
      --bundle --splitting --platform=node --target=node24 --format=esm --packages=external --outdir=dist/server

FROM base
# What a server never needs, and an intruder might like.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn*
WORKDIR /app
COPY --from=packages /app/package.json ./
COPY --from=packages /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY deploy/demo/start.sh start.sh
ENV NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=256 \
    HOST=0.0.0.0 \
    PORT=4770 \
    FINANCE_PUBLIC_DEMO=1 \
    FINANCE_DATA_DIR=/demo/demo-data \
    FINANCE_WORK_DIR=/demo/work \
    FINANCE_INBOX_DIR=/demo/inbox \
    FINANCE_WATCH=0 \
    FINANCE_AUDIT_DEVICES=0
# A user of its own, with no name on any host. Everything above is root's, so it can change none of it.
USER 64770:64770
EXPOSE 4770
# Often while it starts, then once a minute: each look starts a node of its own.
HEALTHCHECK --start-period=60s --start-interval=2s --interval=60s --timeout=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4770/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["/bin/sh", "/app/start.sh"]
