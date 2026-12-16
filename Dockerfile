# syntax=docker/dockerfile:1

FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts

COPY src ./src
COPY data ./data

ARG SYNC_DOCS=false
RUN npm run build && \
    if [ "$SYNC_DOCS" = "true" ]; then npm run sync-docs -- --force; fi

FROM node:22-alpine AS runtime
WORKDIR /app

LABEL org.opencontainers.image.title="RuneScape Developer Docs MCP" \
      org.opencontainers.image.description="Fast, lightweight MCP server for RuneScape developer documentation" \
      org.opencontainers.image.source="https://github.com/Arham4/runescape-developer-docs-mcp" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production \
    RS_DOCS_CACHE_DIR=/data/cache

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && \
    npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/data ./data

RUN mkdir -p /data/cache && chown -R node:node /app /data/cache

USER node

EXPOSE 3000

ENTRYPOINT ["node", "dist/cli.js"]
