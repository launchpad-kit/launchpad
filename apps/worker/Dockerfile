# Build from the repository root with BuildKit:
#   docker build -f apps/worker/Dockerfile -t launchpad/worker:dev .
#
# Runs as uid 10001 (the controller's uid: both share one /data directory or S3 BlobStore).
# No Docker socket or SSH client is required for static deployments.
ARG BUN_VERSION=1.4.4
# Index digests verified with `docker buildx imagetools inspect` on 2026-11-21; change them with the tag.
ARG BUN_DIGEST=sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d
ARG BUN_SLIM_DIGEST=sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4

FROM oven/bun:${BUN_VERSION}@${BUN_DIGEST} AS build
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile
RUN bun run --filter @launchpad-kit/worker build

FROM oven/bun:${BUN_VERSION}-slim@${BUN_SLIM_DIGEST} AS runtime
ARG LAUNCHPAD_UID=10001
ARG LAUNCHPAD_VERSION=unknown
ARG LAUNCHPAD_REVISION=
ARG LAUNCHPAD_CREATED=
RUN groupadd --gid "${LAUNCHPAD_UID}" launchpad \
    && useradd --uid "${LAUNCHPAD_UID}" --gid launchpad --no-create-home --shell /usr/sbin/nologin launchpad \
    && install -d -o launchpad -g launchpad -m 0700 /data
WORKDIR /app
ENV NODE_ENV=production LAUNCHPAD_DATA_DIR=/data LAUNCHPAD_VERSION=${LAUNCHPAD_VERSION} \
    LAUNCHPAD_WORKER_HEALTH_FILE=/tmp/launchpad-worker-health
# Licence and third-party notices (root-owned, read-only to the service user).
COPY --from=build --chown=root:root /app/LICENSE /app/THIRD_PARTY_NOTICES.md /licenses/
COPY --from=build --chown=root:root /app/apps/worker/dist ./dist
LABEL org.opencontainers.image.title="Launchpad worker" \
      org.opencontainers.image.description="Launchpad worker: prepares multi-runtime deployment units and publishes manifests" \
      org.opencontainers.image.source="https://github.com/launchpad-kit/launchpad" \
      org.opencontainers.image.url="https://github.com/launchpad-kit/launchpad" \
      org.opencontainers.image.documentation="https://github.com/launchpad-kit/launchpad/tree/main/docs" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${LAUNCHPAD_VERSION}" \
      org.opencontainers.image.revision="${LAUNCHPAD_REVISION}" \
      org.opencontainers.image.created="${LAUNCHPAD_CREATED}"
USER ${LAUNCHPAD_UID}:${LAUNCHPAD_UID}
VOLUME /data
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
    CMD test -n "$(find "$LAUNCHPAD_WORKER_HEALTH_FILE" -mmin -1 2>/dev/null)"
CMD ["bun", "dist/index.js"]
