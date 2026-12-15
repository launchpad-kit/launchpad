import { randomUUID } from "node:crypto";
import { createDatabase } from "@launchpad-kit/database";
import { createTestDatabase } from "@launchpad-kit/database/testing";
import {
    beginDeploymentStep,
    claimDeployment,
    collectArtifacts,
    createApp,
    createDeployment,
    createOrganization,
    createProject,
    enqueueExpiredDeployments,
    requestDeploymentDeletion,
    lockDeploymentRecovery,
    markDeploymentRecoveryBlocked,
    beatHeartbeat,
    parseDeploymentConfig,
    startHeartbeat,
    stopHeartbeat,
    sweepOrphanArtifactFiles,
    uploadArtifact,
} from "@launchpad-kit/services";
import { SITE, tarGz } from "@launchpad-kit/services/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DeletionRunnerPorts } from "../deletion-runner";
import type { DeploymentRunnerPorts } from "../deployment-runner";
import { workDeployments } from "../deployment-worker";
import { createHeartbeat } from "../heartbeat";
import { staticPrefixFor } from "../runtime-deployer";
import { tempDir } from "../testing";

let source: Awaited<ReturnType<typeof createTestDatabase>>;
let tmp: Awaited<ReturnType<typeof tempDir>>;

beforeEach(async () => {
    tmp = await tempDir();
    source = await createTestDatabase();
    await source.migrate();
});

afterEach(async () => {
    await source?.destroy();
    await tmp?.cleanup();
});

async function enqueue() {
    const { db } = source;
    const actor = { userId: randomUUID(), instanceRole: "operator" } as const;
    const email = "owner@example.com";
    await db
        .insertInto("user")
        .values({
            id: actor.userId,
            name: "Owner",
            email,
            emailVerified: true,
            role: "operator",
        })
        .execute();
    const org = await createOrganization(db, actor, {
        name: "Acme",
        slug: "acme",
        ownerEmail: email,
    });
    const project = await createProject(db, actor, org.id, { name: "Site", slug: "site" });
    const dataDir = tmp.dir;
    const deps = {
        dataDir,
        settings: parseDeploymentConfig({
            LAUNCHPAD_DEPLOYMENTS: "on",
            LAUNCHPAD_BASE_URL: "https://manage.example.org",
            LAUNCHPAD_APPS_DOMAIN: "sites.example.net",
        }),
    };
    const app = await createApp(db, actor, org.id, project.id, { slug: "site" }, deps);
    const bytes = tarGz(SITE);
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(bytes);
            controller.close();
        },
    });
    const artifact = await uploadArtifact(
        db,
        actor,
        org.id,
        body,
        { contentLength: bytes.length, projectId: project.id },
        { dataDir, limits: {} },
    );
    const deployment = await createDeployment(
        db,
        actor,
        org.id,
        app.id,
        { artifactId: artifact.id },
        deps,
    );
    return { ...deployment, actor, orgId: org.id, deps };
}

function fixture() {
    const shutdown = new AbortController();
    const ports = {
        prepare: vi.fn<DeploymentRunnerPorts["prepare"]>(
            async ({ deploymentId, hostname, spa }) => ({
                version: 1 as const,
                deploymentId,
                hostname,
                units: {
                    web: { runtime: "static" as const, prefix: staticPrefixFor(deploymentId), spa },
                },
                routes: [{ type: "fallback" as const, unit: "web" }],
            }),
        ),
        publish: vi.fn<DeploymentRunnerPorts["publish"]>(async () => {}),
        verify: vi.fn<DeploymentRunnerPorts["verify"]>(async () => {}),
    } satisfies DeploymentRunnerPorts;
    const deletionPorts = {
        unpublish: vi.fn<DeletionRunnerPorts["unpublish"]>(async () => {}),
        removeUnits: vi.fn<DeletionRunnerPorts["removeUnits"]>(async () => {}),
    } satisfies DeletionRunnerPorts;
    const markHealthy = vi.fn();
    return { shutdown, ports, deletionPorts, markHealthy };
}

it("rejects a delayed result through the worker's real PostgreSQL store", async () => {
    const queued = await enqueue();
    const { shutdown, ports, deletionPorts, markHealthy } = fixture();
    const release = Promise.withResolvers<void>();
    ports.verify.mockImplementationOnce(() => release.promise);
    const log = vi.fn((entry: Record<string, unknown>) => {
        if (entry.event === "deployment-run-ended" || entry.event === "deployment-worker-error")
            shutdown.abort();
    });
    const { db } = source;
    const worker = workDeployments({
        db,
        dataDir: tmp.dir,
        owner: "old",
        ports,
        deletionPorts,
        markHealthy,
        log,
        shutdown: shutdown.signal,
    });
    try {
        await vi.waitFor(() => expect(ports.verify).toHaveBeenCalledOnce(), 10_000);
        expect(markHealthy).toHaveBeenCalled();
        await db
            .updateTable("deployment")
            .set({ lease_expires_at: new Date(0) })
            .where("id", "=", queued.id)
            .execute();
        const current = await claimDeployment(db, tmp.dir, "new");
        if (current.kind !== "claimed") throw new Error("Expected replacement claim");
        const before = await beginDeploymentStep(db, tmp.dir, current.token, "verify");
        expect(before).toMatchObject({ lease_owner: "new", step_pending: "verify" });
        const events = () =>
            db
                .selectFrom("app_deployment_event")
                .selectAll()
                .where("deployment_id", "=", queued.id)
                .orderBy("seq")
                .execute();
        const existing = await events();
        release.resolve();
        await worker;
        expect(log).toHaveBeenCalledWith({
            event: "deployment-run-ended",
            deploymentId: queued.id,
            status: "authority-lost",
        });
        expect(
            await db
                .selectFrom("deployment")
                .selectAll()
                .where("id", "=", queued.id)
                .executeTakeFirstOrThrow(),
        ).toEqual(before);
        expect(await events()).toEqual(existing);
        expect(ports.verify).toHaveBeenCalledOnce();
        expect(ports.publish).toHaveBeenCalledOnce();
    } finally {
        shutdown.abort();
        release.resolve();
        await worker;
    }
});

it("does not dispatch or touch the health marker while recovery blocks the queue", async () => {
    const job = await enqueue();
    const { shutdown, ports, deletionPorts, markHealthy } = fixture();
    await markDeploymentRecoveryBlocked(tmp.dir);
    const log = vi.fn(() => shutdown.abort());
    await workDeployments({
        db: source.db,
        dataDir: tmp.dir,
        owner: "blocked",
        ports,
        deletionPorts,
        markHealthy,
        log,
        shutdown: shutdown.signal,
    });
    expect(log).toHaveBeenCalledExactlyOnceWith({ event: "deployment-recovery-blocked" });
    expect(markHealthy).not.toHaveBeenCalled();
    expect(ports.prepare).not.toHaveBeenCalled();
    expect(
        await source.db
            .selectFrom("deployment")
            .select("status")
            .where("id", "=", job.id)
            .executeTakeFirstOrThrow(),
    ).toEqual({ status: "queued" });
});

it("fails the worker loop on a stalled claim and lets the caller close the pool", async () => {
    const job = await enqueue();
    const { shutdown, ports, deletionPorts, markHealthy } = fixture();
    const db = createDatabase(source.url, { max: 2, closeTimeout: 0 });
    try {
        await source.db.transaction().execute(async (trx) => {
            await lockDeploymentRecovery(trx, true);
            await expect(
                workDeployments({
                    db,
                    dataDir: tmp.dir,
                    owner: "stalled",
                    ports,
                    deletionPorts,
                    markHealthy,
                    log: vi.fn(),
                    shutdown: shutdown.signal,
                    databaseTimeoutMs: 100,
                }),
            ).rejects.toThrow("Deployment worker database deadline exceeded.");
            // Close while the server still holds the lock; do not let the
            // abandoned transaction claim after the timeout.
            await db.destroy();
        });
        expect(ports.prepare).not.toHaveBeenCalled();
        expect(markHealthy).not.toHaveBeenCalled();
        expect(
            await source.db
                .selectFrom("deployment")
                .select("status")
                .where("id", "=", job.id)
                .executeTakeFirstOrThrow(),
        ).toEqual({ status: "queued" });
    } finally {
        await db.destroy();
    }
}, 5000);

it("deletes a finished deployment through the real store and keeps its names reserved", async () => {
    const job = await enqueue();
    const { db } = source;
    const manifest = {
        version: 1 as const,
        deploymentId: job.id,
        hostname: job.hostname,
        units: { web: { runtime: "static" as const, prefix: staticPrefixFor(job.id), spa: false } },
        routes: [{ type: "fallback" as const, unit: "web" }],
    };
    await db
        .updateTable("deployment")
        .set({
            status: "succeeded",
            finished_at: new Date(),
            step_done: "verify",
            manifest: JSON.stringify(manifest),
        })
        .where("id", "=", job.id)
        .execute();
    const { app_name: appName } = await db
        .selectFrom("deployment")
        .select("app_name")
        .where("id", "=", job.id)
        .executeTakeFirstOrThrow();
    await requestDeploymentDeletion(db, job.actor, job.orgId, job.id, job.deps);
    const { shutdown, ports, deletionPorts, markHealthy } = fixture();
    const log = vi.fn((entry: Record<string, unknown>) => {
        if (entry.event === "deletion-run-ended") shutdown.abort();
    });
    await workDeployments({
        db,
        dataDir: tmp.dir,
        owner: "worker",
        ports,
        deletionPorts,
        markHealthy,
        log,
        shutdown: shutdown.signal,
    });
    expect(log).toHaveBeenCalledWith({
        event: "deletion-run-ended",
        operationId: expect.any(String),
        status: "succeeded",
    });
    expect(deletionPorts.unpublish).toHaveBeenCalledExactlyOnceWith(
        job.id,
        expect.any(AbortSignal),
    );
    expect(deletionPorts.removeUnits).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ deploymentId: job.id, appName }),
        expect.any(AbortSignal),
    );
    expect(ports.prepare).not.toHaveBeenCalled();
    expect(
        await db
            .selectFrom("deployment")
            .select(["desired_state", "deleted_at"])
            .where("id", "=", job.id)
            .executeTakeFirstOrThrow(),
    ).toMatchObject({ desired_state: "deleted", deleted_at: expect.any(Date) });
    expect(
        await db
            .selectFrom("dokku_name_reservation")
            .select("released_at")
            .where("app_name", "=", appName)
            .executeTakeFirstOrThrow(),
    ).toEqual({ released_at: null });
});

it("keeps working, healthy and within its deadlines while the heartbeat fails, on a pool of two", async () => {
    const job = await enqueue();
    // The heartbeat's table is gone: every heartbeat statement fails, as with a lost table.
    await source.db.schema.dropTable("worker_heartbeat").execute();
    const db = createDatabase(source.url, {
        max: 2,
        connectionTimeout: 5,
        closeTimeout: 0,
        connection: { statement_timeout: "5s" },
    });
    const { shutdown, ports, deletionPorts, markHealthy } = fixture();
    const lines: Record<string, unknown>[] = [];
    const log = (entry: Record<string, unknown>) => {
        lines.push(entry);
        if (entry.event === "deployment-run-ended") shutdown.abort();
    };
    const identity = { name: "w", runId: randomUUID(), beatSeconds: 5 };
    const heartbeat = createHeartbeat({
        intervalMs: 50,
        log,
        store: {
            start: () => startHeartbeat(db, identity, 60),
            beat: () => beatHeartbeat(db, identity),
            stop: () => stopHeartbeat(db, identity),
            cleanup: async () => {},
        },
    });
    try {
        heartbeat.start();
        await workDeployments({
            db,
            dataDir: tmp.dir,
            owner: "w",
            ports,
            deletionPorts,
            markHealthy,
            log,
            shutdown: shutdown.signal,
        });
    } finally {
        await heartbeat.stop();
        await db.destroy();
    }
    expect(lines).toContainEqual({
        event: "deployment-run-ended",
        deploymentId: job.id,
        status: "succeeded",
    });
    expect(lines.filter((line) => line.event === "worker-heartbeat-error")).toHaveLength(1);
    expect(lines.some((line) => line.event === "deployment-worker-error")).toBe(false);
    expect(markHealthy).toHaveBeenCalled();
}, 15_000);

it("expires past-deadline deployments and collects their artifacts via the retention sweep", async () => {
    const { db } = source;
    const job = await enqueue();

    // Mark deployment succeeded and past its preview deadline, and backdate its artifact.
    const { app_name: appName } = await db
        .selectFrom("deployment")
        .select("app_name")
        .where("id", "=", job.id)
        .executeTakeFirstOrThrow();
    await db
        .updateTable("deployment")
        .set({
            status: "succeeded",
            step_done: "verify",
            image_tag: `dokku/${appName}:v1`,
            image_id: `sha256:${"a".repeat(64)}`,
            finished_at: new Date(Date.now() - 86_400_000),
            preview_expires_at: new Date(Date.now() - 3600_000),
        })
        .where("id", "=", job.id)
        .execute();
    await db
        .updateTable("artifact")
        .set({ created_at: new Date(Date.now() - 86_400_000) })
        .execute();

    const { shutdown, ports, deletionPorts, markHealthy } = fixture();
    const lines: Record<string, unknown>[] = [];
    let nowMs = 1_000;
    const log = (entry: Record<string, unknown>) => {
        lines.push(entry);
        if (entry.event === "deletion-run-ended") {
            // Advance fake clock past the sweep interval so the next sweep collects the artifact.
            nowMs += 60_000;
        }
        if (
            entry.event === "retention-sweep" &&
            typeof entry.artifactsCollected === "number" &&
            entry.artifactsCollected > 0
        ) {
            shutdown.abort();
        }
    };

    await workDeployments({
        db,
        dataDir: tmp.dir,
        owner: "retention-worker",
        ports,
        deletionPorts,
        retention: {
            intervalMs: 30_000,
            now: () => nowMs,
            sweep: async () => {
                const { queued } = await enqueueExpiredDeployments(db, {
                    dataDir: tmp.dir,
                    rollbackRetentionSeconds: 0,
                });
                const { collected } = await collectArtifacts(db, {
                    dataDir: tmp.dir,
                    retentionSeconds: 0,
                });
                const { removed, restored } = await sweepOrphanArtifactFiles(db, {
                    dataDir: tmp.dir,
                    retentionSeconds: 0,
                });
                return {
                    expiredQueued: queued.length,
                    artifactsCollected: collected.length,
                    orphanFilesRemoved: removed,
                    orphanFilesRestored: restored,
                };
            },
        },
        markHealthy,
        log,
        shutdown: shutdown.signal,
    });

    expect(deletionPorts.unpublish).toHaveBeenCalledExactlyOnceWith(
        job.id,
        expect.any(AbortSignal),
    );
    expect(deletionPorts.removeUnits).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ deploymentId: job.id }),
        expect.any(AbortSignal),
    );
    expect(
        await db
            .selectFrom("deployment")
            .select(["desired_state", "deleted_at"])
            .where("id", "=", job.id)
            .executeTakeFirstOrThrow(),
    ).toMatchObject({ desired_state: "deleted", deleted_at: expect.any(Date) });
    expect(
        await db
            .selectFrom("deployment_deletion_operation")
            .select(["reason", "status", "requested_by"])
            .where("deployment_id", "=", job.id)
            .executeTakeFirstOrThrow(),
    ).toEqual({ reason: "expired", status: "succeeded", requested_by: null });
    expect(
        await db.selectFrom("artifact").select("collected_at").executeTakeFirstOrThrow(),
    ).toMatchObject({ collected_at: expect.any(Date) });
}, 15_000);
