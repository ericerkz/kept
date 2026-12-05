FROM node:24-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci --loglevel=error
COPY . .
RUN npm run build

FROM node:24-alpine
WORKDIR /app

# Pick up Alpine fixes published since the base image was built.
# su-exec is a small (~30 KB) replacement for gosu used to drop privileges
# from root to the unprivileged "node" user after the entrypoint has fixed
# bind-mount ownership.
RUN apk upgrade --no-cache && apk add --no-cache su-exec

# Only the server's packages are installed; the web app is already built into
# dist. npm, npx, corepack and yarn aren't used once the container runs, so
# they're removed after installing.
COPY --from=builder /app/package*.json ./
RUN npm ci --omit=dev --loglevel=error \
  && npm cache clean --force \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* /root/.npm
COPY --from=builder /app/server ./server
COPY --from=builder /app/shared ./shared
COPY --from=builder /app/mcp ./mcp
COPY --from=builder /app/dist ./dist
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# /app/data is the canonical data path; the bind mount or named volume is
# attached here at runtime.
RUN mkdir -p /app/data

ENV PORT=6767
ENV NODE_ENV=production
# When starting as root, the entrypoint drops to these IDs after preparing data.
# An explicit Docker/Compose user overrides them and skips ownership changes.
ENV PUID=1000
ENV PGID=1000

EXPOSE 6767
VOLUME ["/app/data"]

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "server/server.js"]
