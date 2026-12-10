# Node.js LTS base image. Override with --build-arg NODE_VERSION=18 if needed.
ARG NODE_VERSION=22

# Stage 1: Install dependencies (needs build tools for native modules)
FROM node:${NODE_VERSION}-alpine AS deps
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Stage 2: Generate Prisma client
FROM deps AS prisma
COPY prisma ./prisma
RUN npx prisma generate \
    && rm -rf node_modules/.cache /root/.npm

# Stage 3: Final minimal image
FROM node:${NODE_VERSION}-alpine
WORKDIR /app
RUN apk add --no-cache su-exec

# Copy production deps and generated Prisma client.
# `--chown` applies ownership while copying; never run `chown -R /app` after
# this point — overlayfs would copy the whole dependency tree into a second
# layer and roughly double the image size.
COPY --chown=node:node --from=prisma /app /app

# Copy source code
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
COPY --chown=node:node views ./views
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

# Create persistent data directories (empty, so chown stays cheap)
RUN mkdir -p /app/data /app/uploads /app/backups \
    && chown node:node /app/data /app/uploads /app/backups \
    && chmod +x /usr/local/bin/docker-entrypoint.sh

EXPOSE 3000

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["npm", "start"]
