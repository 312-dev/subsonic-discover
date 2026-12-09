# syntax=docker/dockerfile:1

# Both stages use the same Alpine release, so musl in the runtime matches the one node and
# the sharp binary were built against.
ARG NODE_VERSION=24
ARG ALPINE_VERSION=3.25

FROM node:${NODE_VERSION}-alpine${ALPINE_VERSION} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# The runtime image is plain Alpine with only the node binary copied in: no npm, yarn or
# corepack.
FROM alpine:${ALPINE_VERSION}
# libstdc++ for node; tzdata lets TZ set the time zone the weekly schedule runs in.
RUN apk add --no-cache libstdc++ tzdata \
  && addgroup -g 1000 node \
  && adduser -u 1000 -G node -s /bin/sh -D node \
  && mkdir -p /data /app \
  && chown node:node /data
COPY --from=build /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
ENV NODE_ENV=production \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning \
    SD_DATA_DIR=/data \
    SD_PORT=4534
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY templates ./templates
COPY genres ./genres
USER node
VOLUME ["/data"]
EXPOSE 4534
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${SD_PORT}/healthz" || exit 1
CMD ["node", "dist/server.js"]
