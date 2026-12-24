FROM node:24-bookworm-slim AS build
ARG VERSION=dev
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run check && npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
ARG VERSION=dev
ARG VCS_REF
LABEL org.opencontainers.image.title="Teacup"
LABEL org.opencontainers.image.description="A standalone, single-user development agent"
LABEL org.opencontainers.image.source="https://github.com/mercurywave/teacup-pi"
LABEL org.opencontainers.image.url="https://github.com/mercurywave/teacup-pi"
LABEL org.opencontainers.image.version="${VERSION}"
LABEL org.opencontainers.image.revision="${VCS_REF}"
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    chromium \
    curl \
    git \
    jq \
    openssh-client \
    procps \
    ripgrep \
    sqlite3 \
    unzip \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data && chown node:node /data
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 DATA_DIR=/data HOME=/data/home
COPY --from=build --chown=node:node /app/package.json /app/package-lock.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
RUN chmod +x /app/dist/server/plugin-cli.js && ln -s /app/dist/server/plugin-cli.js /usr/local/bin/teacup-plugins
RUN chmod +x /app/dist/server/git-credential-cli.js && ln -s /app/dist/server/git-credential-cli.js /usr/local/bin/teacup-git-credentials
RUN chmod +x /app/dist/server/board-cli.js && ln -s /app/dist/server/board-cli.js /usr/local/bin/teacup-board
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server/index.js"]
