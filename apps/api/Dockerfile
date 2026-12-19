# Build from the repo root: docker build -f apps/api/Dockerfile .
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS build
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY apps/web/package.json apps/web/package.json
COPY apps/api ./apps/api
RUN pnpm install --frozen-lockfile --filter @agent-permit/api \
 && pnpm --filter @agent-permit/api build \
 && pnpm --filter @agent-permit/api deploy --prod --legacy /out \
 && rm -rf /out/src /out/test /out/load

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
# npm and corepack are never run here; removing them drops their bundled CVEs. apk upgrade picks up OS fixes newer than the pinned base.
RUN apk upgrade --no-cache && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out .
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
STOPSIGNAL SIGTERM
CMD ["node", "dist/server.js"]
