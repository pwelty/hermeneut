# One immutable image for both `web` and `worker`. Runs as non-root; state lives on the /data volume.
FROM node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
RUN apt-get update && apt-get install -y --no-install-recommends git openssh-client ca-certificates tini && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY migrations ./migrations
COPY public ./public
COPY themes ./themes
COPY examples ./examples
COPY scripts ./scripts
ARG HERMENEUT_BUILD_SHA=unknown
ENV HERMENEUT_BUILD_SHA=$HERMENEUT_BUILD_SHA HERMENEUT_DATA_DIR=/data HERMENEUT_CONFIG_DIR=/config NODE_NO_WARNINGS=1
RUN useradd --system --uid 10001 --home /data hermeneut && mkdir -p /data && chown hermeneut /data && chmod 0700 /data
USER hermeneut
EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/server.ts"]
