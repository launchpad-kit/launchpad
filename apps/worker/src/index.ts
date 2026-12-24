import { createBlobStore, parseBlobStoreConfig } from "@launchpad-kit/blob-store";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { createDatabase } from "@launchpad-kit/database";
import {
    artifactLimitsFromEnv,
    collectArtifacts,
    DeploymentRecoveryError,
    enqueueExpiredDeployments,
    loadSecretsKeyring,
    parseAliasConfig,
    parseAppRoutingConfig,
    beatHeartbeat,
    parseDeploymentConfig,
    parseHeartbeatConfig,
    parseRetentionConfig,
    pickRuntimeSettingsEnv,
    pruneHeartbeats,
    readDecryptedUnitEnv,
    recoverInterruptedCollections,
    resolveEffectiveSettings,
    resolveLimits,
    startHeartbeat,
    stopHeartbeat,
    sweepOrphanArtifactFiles,
} from "@launchpad-kit/services";
import { DeadlineExceeded, withinDeadline } from "./deadline";
import { workDeployments } from "./deployment-worker";
import { createHeartbeat } from "./heartbeat";
import { DEFAULT_HEALTH_TOUCH_MS, createHealthMarker, healthFileFromEnv } from "./health";
import { createLifecyclePorts } from "./lifecycle-ports";
import { createPromotionPorts } from "./promotion-ports";
import { createDeployPorts } from "./ports";
import { createStaticDeployer, RuntimeDeployerRegistry } from "./runtime-deployer";
import { parseProxyUrl } from "./verify";
import { createContainerDeployer, createDockerEngineDeployClient } from "./container-deployer";
import { createWorkerdControlClient, createWorkerdDeployer } from "./workerd-deployer";
import { workerNameFromEnv } from "./worker-id";

const log = (line: Record<string, unknown>) => console.log(JSON.stringify(line));

function required(name: string) {
    const value = process.env[name];
    if (!value?.trim()) throw new Error(`${name} is required when deployments are on.`);
    return value;
}

async function main() {
    const config = parseDeploymentConfig(process.env);
    // Validate retention prerequisites before the deployments gate so misconfigured
    // `LAUNCHPAD_DEPLOYMENTS=off` + `LAUNCHPAD_RETENTION_EXPIRY=on` fails fast at startup.
    const retentionConfig = parseRetentionConfig(process.env);
    const markHealthy = createHealthMarker(healthFileFromEnv(process.env));
    const shutdown = new AbortController();
    for (const name of ["SIGINT", "SIGTERM"] as const) {
        process.on(name, () => shutdown.abort());
    }
    if (config.enabled) {
        const { name: owner, deprecatedAlias } = workerNameFromEnv(process.env);
        const runId = randomUUID();
        const heartbeatConfig = parseHeartbeatConfig(process.env, "worker");
        const databaseUrl = required("DATABASE_URL");
        const dataDir = path.resolve(required("LAUNCHPAD_DATA_DIR"));
        const routing = parseAppRoutingConfig(process.env);
        if (!routing.enabled) {
            throw new Error("Router settings are required when deployments are on.");
        }
        const blobStore = createBlobStore(parseBlobStoreConfig(process.env, dataDir));
        const limits = resolveLimits(artifactLimitsFromEnv(process.env));
        const secretsKeyring = loadSecretsKeyring(process.env);
        const db = createDatabase(databaseUrl, {
            max: 2,
            connectionTimeout: 5,
            closeTimeout: 0,
            connection: { statement_timeout: "5s", idle_in_transaction_session_timeout: "10s" },
        });
        const deployers = new RuntimeDeployerRegistry().register(
            createStaticDeployer({ dataDir, limits, blobStore }),
        );
        const workerdControlUrl = process.env.LAUNCHPAD_WORKERD_CONTROL_URL?.trim();
        if (workerdControlUrl) {
            const workerd = createWorkerdControlClient({
                baseUrl: new URL(workerdControlUrl),
                tokenFile: process.env.LAUNCHPAD_WORKERD_TOKEN_FILE?.trim() || undefined,
            });
            deployers.register(
                createWorkerdDeployer({
                    dataDir,
                    limits,
                    blobStore,
                    workerd,
                    readUnitEnv: secretsKeyring
                        ? (deploymentId, unitName) =>
                              readDecryptedUnitEnv(db, deploymentId, unitName, secretsKeyring)
                        : undefined,
                }),
            );
        }
        const containerEngineSocket = process.env.LAUNCHPAD_CONTAINER_ENGINE_SOCKET?.trim();
        const containerEngineUrl = process.env.LAUNCHPAD_CONTAINER_ENGINE_URL?.trim();
        if (containerEngineSocket || containerEngineUrl) {
            const engine = createDockerEngineDeployClient({
                ...(containerEngineSocket ? { socketPath: containerEngineSocket } : {}),
                ...(containerEngineUrl ? { baseUrl: new URL(containerEngineUrl) } : {}),
            });
            deployers.register(
                createContainerDeployer({
                    engine,
                    network: process.env.LAUNCHPAD_APPS_NETWORK?.trim() || "launchpad-apps",
                    readUnitEnv: secretsKeyring
                        ? (deploymentId, unitName) =>
                              readDecryptedUnitEnv(db, deploymentId, unitName, secretsKeyring)
                        : undefined,
                }),
            );
        }
        const deletionPorts = createLifecyclePorts({ deployers, router: routing });
        const ports = createDeployPorts({
            deployers,
            router: routing,
            loadUnits: async (deploymentId) => {
                const rows = await db
                    .selectFrom("deployment_unit as u")
                    .leftJoin("artifact as a", "a.id", "u.artifact_id")
                    .select(["u.name", "u.runtime", "u.spec", "a.storage_key as storageKey"])
                    .where("u.deployment_id", "=", deploymentId)
                    .orderBy("u.name")
                    .execute();
                return rows.map((row) => ({
                    name: row.name,
                    runtime: row.runtime,
                    spec: row.spec,
                    storageKey: row.storageKey ?? undefined,
                }));
            },
            probe: {
                proxyUrl: parseProxyUrl(routing.aliasProbeUrl.href, "LAUNCHPAD_ALIAS_PROBE_URL"),
                timeoutMs: 120_000,
                intervalMs: 2000,
            },
        });
        const promotionPorts = parseAliasConfig(process.env).enabled
            ? createPromotionPorts({ settings: routing })
            : undefined;
        let orphanSweepCursor: string | null = null;
        const runtimeSettingsEnv = pickRuntimeSettingsEnv(process.env);
        const retention = retentionConfig.enabled
            ? {
                  intervalMs: retentionConfig.sweepIntervalSeconds * 1000,
                  sweep: async () => {
                      const resolved = await resolveEffectiveSettings(
                          db,
                          { level: "global" },
                          ["retention.rollbackSeconds", "retention.artifactSeconds"],
                          { env: runtimeSettingsEnv },
                      );
                      const rollbackRetentionSeconds = resolved["retention.rollbackSeconds"];
                      const artifactRetentionSeconds = resolved["retention.artifactSeconds"];
                      const { queued } = await enqueueExpiredDeployments(db, {
                          dataDir,
                          rollbackRetentionSeconds,
                      });
                      const { collected } = await collectArtifacts(db, {
                          dataDir,
                          retentionSeconds: artifactRetentionSeconds,
                      });
                      const { removed, restored, nextCursor } = await sweepOrphanArtifactFiles(db, {
                          dataDir,
                          retentionSeconds: artifactRetentionSeconds,
                          cursor: orphanSweepCursor,
                      });
                      orphanSweepCursor = nextCursor;
                      return {
                          expiredQueued: queued.length,
                          artifactsCollected: collected.length,
                          orphanFilesRemoved: removed,
                          orphanFilesRestored: restored,
                      };
                  },
              }
            : undefined;
        const identity = { name: owner, runId, beatSeconds: heartbeatConfig.beatSeconds };
        const heartbeat = createHeartbeat({
            intervalMs: heartbeatConfig.beatSeconds * 1000,
            log,
            store: {
                start: () => startHeartbeat(db, identity, heartbeatConfig.staleAfterSeconds),
                beat: () => beatHeartbeat(db, identity),
                stop: () => stopHeartbeat(db, identity),
                cleanup: async () => {
                    await pruneHeartbeats(db, heartbeatConfig.pruneAfterSeconds);
                },
            },
        });
        let exitAfterCleanup = false;
        try {
            log({ event: "deployment-worker-started", worker: owner, runId });
            if (deprecatedAlias) {
                log({
                    event: "worker-name-deprecated",
                    message: "LAUNCHPAD_WORKER_ID is deprecated; use LAUNCHPAD_WORKER_NAME.",
                });
            }
            // Repair any interrupted artifact collections before dispatching deployments, even
            // when scheduled expiry is currently off. Bound the wait and cancel the scan on
            // timeout or shutdown so a stalled filesystem or database cannot hang startup or
            // delay SIGTERM exit.
            const recoveryAbort = new AbortController();
            const recoverySignal = AbortSignal.any([shutdown.signal, recoveryAbort.signal]);
            try {
                const { restored } = await withinDeadline(
                    () => recoverInterruptedCollections(db, { dataDir, signal: recoverySignal }),
                    30_000,
                    shutdown.signal,
                );
                if (restored > 0) {
                    log({ event: "artifact-collections-recovered", restored });
                }
            } catch (error) {
                recoveryAbort.abort();
                if (shutdown.signal.aborted) {
                    // Explicit exit after cleanup so a stalled threadpool I/O call cannot keep
                    // the Bun process alive past SIGTERM/SIGINT.
                    exitAfterCleanup = true;
                    return;
                }
                if (error instanceof DeploymentRecoveryError) {
                    log({ event: "deployment-recovery-blocked" });
                } else {
                    if (error instanceof DeadlineExceeded) {
                        log({ event: "artifact-collection-recovery-timeout" });
                    }
                    throw error;
                }
            }
            if (shutdown.signal.aborted) {
                exitAfterCleanup = true;
                return;
            }
            heartbeat.start();
            await workDeployments({
                db,
                dataDir,
                owner,
                ports,
                deletionPorts,
                promotionPorts,
                retention,
                shutdown: shutdown.signal,
                markHealthy,
                log,
            });
        } finally {
            await heartbeat.stop();
            await db.destroy();
            if (exitAfterCleanup) process.exit(0);
        }
        log({ event: "stopped" });
        return;
    }
    log({ event: "deployment-worker-idle" });
    markHealthy();
    const keepAlive = setInterval(markHealthy, DEFAULT_HEALTH_TOUCH_MS);
    await new Promise<void>((resolve) =>
        shutdown.signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    clearInterval(keepAlive);
    log({ event: "stopped" });
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "The worker failed to start.");
    process.exit(1);
});
