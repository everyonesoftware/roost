# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY scripts/copy-web.mjs scripts/
COPY services/server services/server
RUN --mount=type=tmpfs,target=/test-data ROOST_TEST_TMP=/test-data npm test \
    && npm audit --omit=dev --audit-level=high \
    && npm prune --omit=dev --no-audit --no-fund && rm -f dist/*.test.js

FROM node:24-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/everyonesoftware/roost" \
      org.opencontainers.image.title="Roost"
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN install -d -m 0700 -o node -g node /data
USER node
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["node", "-e", "fetch('http://127.0.0.1:8080/healthz',{signal:AbortSignal.timeout(3000)}).then(r=>{if(!r.ok)process.exitCode=1}).catch(()=>process.exitCode=1)"]
ENTRYPOINT ["node", "dist/main.js", "--db", "/data/roost.sqlite", "--port", "8080"]
