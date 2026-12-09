# ---- build stage -----------------------------------------------------------
FROM node:22-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build \
 && npm prune --omit=dev \
 && mkdir -p node_modules

# ---- runtime stage ---------------------------------------------------------
FROM node:22-alpine AS runtime
# The commit the image was built from, served on /healthz so a deploy can tell the new
# container is live. Set by the deploy workflow (--build-arg GIT_SHA=...); empty locally.
ARG GIT_SHA=
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    GIT_SHA=$GIT_SHA
WORKDIR /app

COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1

# The server handles SIGTERM itself. Locally, `docker run --init` also reaps zombies.
# App Service ignores HEALTHCHECK and uses its own /healthz health check.
CMD ["node", "dist/index.js"]
