import {
    createControlHandler,
    createDataHandler,
    createStaticRuntimeAdapter,
    initializeRouterState,
    openRouterState,
    RuntimeAdapterRegistry,
    type RouterStore,
} from "@launchpad-kit/alias-router";
import { createFsBlobStore, type BlobStore } from "@launchpad-kit/blob-store";
import { createTestDatabase } from "@launchpad-kit/database/testing";
import {
    blockRestoredModel,
    createApp,
    createDeployment,
    createOrganization,
    createProject,
    DeploymentRecoveryError,
    getDeployment,
    markDeploymentRecoveryBlocked,
    parseDeploymentConfig,
    requestDeploymentDeletion,
    resolveLimits,
    uploadArtifact,
    type Principal,
} from "@launchpad-kit/services";
import { SITE, tarGz } from "@launchpad-kit/services/testing";
import { clearWithSettledFixtures as clearDeploymentRecovery } from "@launchpad-kit/services/testing/recovery";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createContainerDeployer, createDockerEngineDeployClient } from "../container-deployer";
import { workDeployments } from "../deployment-worker";
import { createLifecyclePorts } from "../lifecycle-ports";
import { createDeployPorts, type RouterControlSettings } from "../ports";
import {
    compactId,
    createStaticDeployer,
    RuntimeDeployerRegistry,
    staticPrefixFor,
} from "../runtime-deployer";
import { tempDir } from "../testing";

// End-to-end multi-runtime static acceptance: real PostgreSQL, real services, real worker loop,
// real StaticDeployer + FsBlobStore, real alias-router SQLite store + control/data plane, 0 containers.
let source: Awaited<ReturnType<typeof createTestDatabase>>;
let tmp: Awaited<ReturnType<typeof tempDir>>;
let routerStore: RouterStore;
let blobStore: BlobStore;
let controlServer: ReturnType<typeof Bun.serve>;
let dataServer: ReturnType<typeof Bun.serve>;
let routerSettings: RouterControlSettings;
let actor: Principal;
let org = "";
let project = "";
let app = "";
let artifactX = "";

const deps = () => ({
    dataDir: tmp.dir,
    settings: parseDeploymentConfig({
        LAUNCHPAD_DEPLOYMENTS: "on",
        LAUNCHPAD_BASE_URL: "https://manage.example.org",
        LAUNCHPAD_APPS_DOMAIN: "sites.example.net",
    }),
});

beforeAll(async () => {
    tmp = await tempDir();
    source = await createTestDatabase();
    await source.migrate();

    const stateFile = path.join(tmp.dir, "routes.sqlite");
    const instanceId = randomUUID();
    const epoch = randomUUID();
    const token = "a".repeat(64);
    const tokenFile = path.join(tmp.dir, "router-token");
    const epochFile = path.join(tmp.dir, "router-epoch");
    await fs.writeFile(tokenFile, token, { mode: 0o600 });
    await fs.writeFile(epochFile, epoch, { mode: 0o600 });

    initializeRouterState(
        stateFile,
        { instanceId, appsDomain: "sites.example.net" },
        { epoch, token },
    );
    routerStore = openRouterState(stateFile, { instanceId, appsDomain: "sites.example.net" });
    blobStore = createFsBlobStore(path.join(tmp.dir, "blobs"));
    const adapters = new RuntimeAdapterRegistry().register(createStaticRuntimeAdapter(blobStore));
    const controlHandler = createControlHandler(routerStore);
    const dataHandler = createDataHandler(routerStore, { adapters });

    controlServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => controlHandler(r) });
    dataServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => dataHandler(r) });
    routerSettings = {
        aliasControlUrl: new URL(`http://127.0.0.1:${controlServer.port}`),
        aliasInstanceId: instanceId,
        aliasControlTokenFile: tokenFile,
        aliasRouterEpochFile: epochFile,
    };

    actor = { userId: randomUUID(), instanceRole: "operator" };
    await source.db
        .insertInto("user")
        .values({
            id: actor.userId,
            name: "Owner",
            email: "owner@example.com",
            emailVerified: true,
            role: "operator",
        })
        .execute();
    org = (
        await createOrganization(source.db, actor, {
            name: "Acme",
            slug: "acme",
            ownerEmail: "owner@example.com",
        })
    ).id;
    project = (await createProject(source.db, actor, org, { name: "Web", slug: "web" })).id;
    app = (await createApp(source.db, actor, org, project, { slug: "docs" }, deps())).id;
});

afterAll(async () => {
    controlServer?.stop(true);
    dataServer?.stop(true);
    routerStore?.close();
    await source?.destroy();
    await tmp?.cleanup();
});

async function upload(files: typeof SITE) {
    const bytes = tarGz(files);
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(bytes);
            controller.close();
        },
    });
    return uploadArtifact(
        source.db,
        actor,
        org,
        body,
        { contentLength: bytes.length, projectId: project },
        { dataDir: tmp.dir, limits: {} },
    );
}

async function runUntil(
    stopOn: (entry: Record<string, unknown>) => boolean,
    extraDeployers?: (registry: RuntimeDeployerRegistry) => void,
) {
    const shutdown = new AbortController();
    const deployers = new RuntimeDeployerRegistry().register(
        createStaticDeployer({
            dataDir: tmp.dir,
            limits: resolveLimits({}),
            blobStore,
        }),
    );
    extraDeployers?.(deployers);
    await workDeployments({
        db: source.db,
        dataDir: tmp.dir,
        owner: "acceptance-worker",
        ports: createDeployPorts({
            deployers,
            router: routerSettings,
            loadUnits: async (deploymentId) => {
                const rows = await source.db
                    .selectFrom("deployment_unit as u")
                    .leftJoin("artifact as a", "a.id", "u.artifact_id")
                    .select(["u.name", "u.runtime", "u.spec", "a.storage_key as storageKey"])
                    .where("u.deployment_id", "=", deploymentId)
                    .orderBy("u.name")
                    .execute();
                return rows.map((r) => ({
                    name: r.name,
                    runtime: r.runtime,
                    spec: r.spec,
                    storageKey: r.storageKey ?? undefined,
                }));
            },
            probe: {
                proxyUrl: new URL(`http://127.0.0.1:${dataServer.port}`),
                timeoutMs: 5000,
                intervalMs: 50,
            },
        }),
        deletionPorts: createLifecyclePorts({ deployers, router: routerSettings }),
        shutdown: shutdown.signal,
        markHealthy: vi.fn(),
        log(entry) {
            if (stopOn(entry)) shutdown.abort();
        },
    });
}

describe("multi-runtime static deployment acceptance", () => {
    it("deploys static sites with 0 containers, serves over router data plane, and deletes cleanly", async () => {
        artifactX = (await upload(SITE)).id;
        const a = await createDeployment(
            source.db,
            actor,
            org,
            app,
            { artifactId: artifactX },
            deps(),
        );
        await runUntil((e) => e.event === "deployment-run-ended" && e.deploymentId === a.id);

        const settledA = await getDeployment(source.db, actor, org, a.id);
        expect(settledA.status).toBe("succeeded");

        const served = await fetch(`http://127.0.0.1:${dataServer.port}/`, {
            headers: { host: settledA.hostname },
        });
        expect(served.status).toBe(200);
        expect(served.headers.get("x-launchpad-deployment")).toBe(compactId(a.id));
        expect(served.headers.get("x-content-type-options")).toBe("nosniff");
        expect(await blobStore.hasPrefix(staticPrefixFor(a.id))).toBe(true);

        // Delete A -> tombstoned (404) + blobs removed
        await requestDeploymentDeletion(source.db, actor, org, a.id, deps());
        await runUntil((e) => e.event === "deletion-run-ended");

        const afterDelete = await fetch(`http://127.0.0.1:${dataServer.port}/`, {
            headers: { host: settledA.hostname },
        });
        expect(afterDelete.status).toBe(404);
        expect(await blobStore.hasPrefix(staticPrefixFor(a.id))).toBe(false);
    });

    it("gates mutations during recovery and resumes once cleared", async () => {
        await markDeploymentRecoveryBlocked(tmp.dir);
        await expect(
            createDeployment(source.db, actor, org, app, { artifactId: artifactX }, deps()),
        ).rejects.toThrow(DeploymentRecoveryError);
        await blockRestoredModel(source.db);
        await clearDeploymentRecovery(source.db, tmp.dir, true);

        const b = await createDeployment(
            source.db,
            actor,
            org,
            app,
            { artifactId: artifactX },
            deps(),
        );
        await runUntil((e) => e.event === "deployment-run-ended" && e.deploymentId === b.id);
        expect((await getDeployment(source.db, actor, org, b.id)).status).toBe("succeeded");
    });

    it("admits, persists, and dispatches multi-unit static + container deployments end-to-end", async () => {
        const multiArtifact = (await upload(SITE)).id;
        const createdContainers: string[] = [];
        const engine = createDockerEngineDeployClient({
            fetch: (async (input: URL | RequestInfo, init?: RequestInit) => {
                const url = new URL(input.toString());
                if (init?.method === "POST" && url.pathname === "/v1.45/containers/create") {
                    createdContainers.push(url.searchParams.get("name")!);
                    return Response.json({ Id: "c1" }, { status: 201 });
                }
                return new Response(null, { status: 204 });
            }) as typeof globalThis.fetch,
        });

        const c = await createDeployment(
            source.db,
            actor,
            org,
            app,
            {
                artifactId: multiArtifact,
                units: {
                    ui: { runtime: "static", artifactId: multiArtifact, spa: true },
                    jobs: {
                        runtime: "container",
                        image: `ghcr.io/example/jobs:1@sha256:${"a".repeat(64)}`,
                        port: 8080,
                        scale: "zero",
                    },
                },
            },
            deps(),
        );

        await runUntil(
            (e) => e.event === "deployment-run-ended" && e.deploymentId === c.id,
            (registry) =>
                registry.register(createContainerDeployer({ engine, network: "launchpad-apps" })),
        );

        const settledC = await getDeployment(source.db, actor, org, c.id);
        expect(settledC.status).toBe("succeeded");
        expect(createdContainers).toHaveLength(1);
        const stored = routerStore.readDeploymentByHostname(settledC.hostname);
        expect(Object.keys(stored?.manifest?.units ?? {}).sort()).toEqual(["jobs", "ui"]);
    });
});
