# Build from the repository root with BuildKit:
#   docker build -f apps/workerd-host/Dockerfile -t launchpad/workerd-host:dev .
#
# Self-hosted workerd runtime host: private control plane (8788) and isolate data plane (8787)
# backed by SQLite registration state and Launchpad's BlobStore (local fs or S3/RustFS).
# Base images and the official Cloudflare workerd binary are pinned by digest.
ARG BUN_VERSION=1.4.5
ARG BUN_DIGEST=sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18
ARG BUN_SLIM_DIGEST=sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
ARG WORKERD_VERSION=v1.20261214.1
ARG WORKERD_SHA256=065e22905f5a8ab872fdedf3386bc21a5ee0e301ffd84a83f53e9b422895983e

FROM oven/bun:${BUN_VERSION}@${BUN_DIGEST} AS build
ARG WORKERD_VERSION
ARG WORKERD_SHA256
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile
RUN bun run --filter @launchpad-kit/workerd-host build
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates gzip \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL "https://github.com/cloudflare/workerd/releases/download/${WORKERD_VERSION}/workerd-linux-64.gz" -o /tmp/workerd.gz \
    && echo "${WORKERD_SHA256}  /tmp/workerd.gz" | sha256sum -c - \
    && gunzip -c /tmp/workerd.gz > /usr/local/bin/workerd \
    && chmod 0755 /usr/local/bin/workerd \
    && rm -f /tmp/workerd.gz

FROM oven/bun:${BUN_VERSION}-slim@${BUN_SLIM_DIGEST} AS runtime
ARG LAUNCHPAD_UID=10001
ARG LAUNCHPAD_VERSION=unknown
ARG LAUNCHPAD_REVISION=
ARG LAUNCHPAD_CREATED=
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libstdc++6 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid "${LAUNCHPAD_UID}" launchpad \
    && useradd --uid "${LAUNCHPAD_UID}" --gid launchpad --no-create-home --shell /usr/sbin/nologin launchpad \
    && install -d -o launchpad -g launchpad -m 0700 /state
WORKDIR /app
ENV NODE_ENV=production LAUNCHPAD_VERSION=${LAUNCHPAD_VERSION} \
    LAUNCHPAD_WORKERD_STATE_FILE=/state/workers.sqlite \
    LAUNCHPAD_WORKERD_BINARY=/usr/local/bin/workerd
COPY --from=build --chown=root:root /app/LICENSE /app/THIRD_PARTY_NOTICES.md /licenses/
COPY --from=build --chown=root:root /usr/local/bin/workerd /usr/local/bin/workerd
COPY --from=build --chown=root:root /app/apps/workerd-host/dist ./dist
LABEL org.opencontainers.image.title="Launchpad workerd host" \
      org.opencontainers.image.description="Self-hosted workerd runtime host for Launchpad dynamic WinterCG workers" \
      org.opencontainers.image.source="https://github.com/launchpad-kit/launchpad" \
      org.opencontainers.image.url="https://github.com/launchpad-kit/launchpad" \
      org.opencontainers.image.documentation="https://github.com/launchpad-kit/launchpad/tree/main/docs" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${LAUNCHPAD_VERSION}" \
      org.opencontainers.image.revision="${LAUNCHPAD_REVISION}" \
      org.opencontainers.image.created="${LAUNCHPAD_CREATED}"
USER ${LAUNCHPAD_UID}:${LAUNCHPAD_UID}
VOLUME /state
HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
    CMD ["bun", "dist/index.js", "healthcheck"]
ENTRYPOINT ["bun", "dist/index.js"]
CMD ["serve"]
