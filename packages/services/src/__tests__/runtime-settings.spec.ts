import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTestDatabase } from "@launchpad-kit/database/testing";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
    addMember,
    createAlias,
    createApp,
    createDeployment,
    createOrganization,
    createProject,
    inspectSettings,
    parseAliasConfig,
    parseDeploymentConfig,
    resetSetting,
    resolveEffectiveSettings,
    ServiceError,
    updateSetting,
    uploadArtifact,
    type AliasDeps,
    type AppDeps,
    type Principal,
    type SettingPolicyProvider,
} from "../index";
import { SITE, tarGz } from "../testing/tar-fixtures";

let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
let dataDir = "";

const people: Record<string, Principal> = {};
let orgA = "";
let orgB = "";
let projectP = "";
let projectOther = "";
let appWeb = "";

const baseEnv = {
    LAUNCHPAD_DEPLOYMENTS: "on",
    LAUNCHPAD_ALIASES: "on",
    LAUNCHPAD_BASE_URL: "https://control.example.com",
    LAUNCHPAD_APPS_DOMAIN: "sites.example.net",
    LAUNCHPAD_MAX_DEPLOYMENTS_PER_APP: "20",
    LAUNCHPAD_MAX_DEPLOYMENTS: "100",
    LAUNCHPAD_MAX_APPS: "100",
};

const appDeps = (extra: Partial<AppDeps> = {}): AppDeps => ({
    dataDir,
    settings: parseDeploymentConfig(baseEnv),
    runtimeSettingsEnv: baseEnv,
    ...extra,
});

const aliasDeps = (): AliasDeps => ({
    ...appDeps(),
    aliases: parseAliasConfig(baseEnv),
});

const code = (promise: Promise<unknown>) =>
    promise.then(
        () => "ok",
        (e) => (e instanceof ServiceError ? e.code : `unexpected: ${e}`),
    );

async function newUser(
    name: string,
    role: "user" | "operator" = "user",
): Promise<{ principal: Principal; email: string }> {
    const id = randomUUID();
    const email = `${name}-${id.slice(0, 8)}@example.com`;
    await testDb.db
        .insertInto("user")
        .values({
            id,
            name,
            email,
            emailVerified: true,
            role,
        })
        .execute();
    return { principal: { userId: id, instanceRole: role }, email };
}

async function createFinishedDeployment(
    orgId: string,
    projectId: string,
    appId: string,
    principal: Principal,
    depsOverride?: Partial<AppDeps>,
) {
    const bytes = tarGz([...SITE, { name: "nonce.txt", content: randomUUID() }]);
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(bytes);
            controller.close();
        },
    });
    const artifact = await uploadArtifact(
        testDb.db,
        principal,
        orgId,
        body,
        { contentLength: bytes.length, projectId },
        { dataDir },
    );
    const deployment = await createDeployment(
        testDb.db,
        principal,
        orgId,
        appId,
        { artifactId: artifact.id },
        appDeps(depsOverride),
    );
    const compact = deployment.id.replaceAll("-", "");
    await testDb.db
        .updateTable("deployment")
        .set({
            status: "succeeded",
            finished_at: sql`now()`,
            image_tag: `launchpad/site:${compact}`,
            image_id: `sha256:${"c".repeat(64)}`,
        })
        .where("id", "=", deployment.id)
        .execute();
    return deployment;
}

beforeAll(async () => {
    testDb = await createTestDatabase();
    await testDb.migrate();
    people.operator = (await newUser("op", "operator")).principal;
});

afterAll(async () => {
    await testDb.destroy();
});

beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "lp-settings-"));
    await testDb.db.deleteFrom("runtime_setting").execute();
    await testDb.db.deleteFrom("audit_event").execute();

    const ownerA = await newUser("owner-a");
    const adminA = await newUser("admin-a");
    const deployerA = await newUser("deployer-a");
    const viewerA = await newUser("viewer-a");
    const ownerB = await newUser("owner-b");
    people.ownerA = ownerA.principal;
    people.adminA = adminA.principal;
    people.deployerA = deployerA.principal;
    people.viewerA = viewerA.principal;
    people.outsider = (await newUser("outsider")).principal;
    people.ownerB = ownerB.principal;

    const createdA = await createOrganization(testDb.db, people.operator, {
        name: "Org A",
        slug: `org-a-${randomUUID().slice(0, 8)}`,
        ownerEmail: ownerA.email,
    });
    orgA = createdA.id;
    await addMember(testDb.db, people.ownerA, orgA, {
        email: adminA.email,
        role: "admin",
    });
    await addMember(testDb.db, people.ownerA, orgA, {
        email: deployerA.email,
        role: "deployer",
    });
    await addMember(testDb.db, people.ownerA, orgA, {
        email: viewerA.email,
        role: "viewer",
    });

    const createdB = await createOrganization(testDb.db, people.operator, {
        name: "Org B",
        slug: `org-b-${randomUUID().slice(0, 8)}`,
        ownerEmail: ownerB.email,
    });
    orgB = createdB.id;

    projectP = (
        await createProject(testDb.db, people.ownerA, orgA, {
            name: "Project P",
            slug: `proj-p-${randomUUID().slice(0, 6)}`,
        })
    ).id;
    projectOther = (
        await createProject(testDb.db, people.ownerA, orgA, {
            name: "Project Other",
            slug: `proj-o-${randomUUID().slice(0, 6)}`,
        })
    ).id;

    appWeb = (
        await createApp(
            testDb.db,
            people.ownerA,
            orgA,
            projectP,
            { slug: `web-${randomUUID().slice(0, 6)}` },
            appDeps(),
        )
    ).id;
});

afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
});

describe("hierarchical runtime settings (worked example)", () => {
    it("seeds all 12 built-in settings and resolves env/default fallbacks", async () => {
        const globalList = await inspectSettings(
            testDb.db,
            people.operator!,
            { level: "global" },
            { env: baseEnv },
        );
        expect(globalList.items).toHaveLength(12);

        const appScope = {
            level: "app" as const,
            organizationId: orgA,
            projectId: projectP,
            appId: appWeb,
        };
        const appList = await inspectSettings(testDb.db, people.adminA!, appScope, {
            env: baseEnv,
        });
        const maxPerApp = appList.items.find((i) => i.meta.key === "deployments.maxPerApp")!;
        expect(maxPerApp.effectiveValue).toBe(20);
        expect(maxPerApp.source).toBe("env");
        expect(maxPerApp.editable).toBe(false);
        expect(maxPerApp.lockReason).toBe("locked_by_parent");

        const autoEvict = appList.items.find((i) => i.meta.key === "deployments.autoEvictOnMax")!;
        expect(autoEvict.effectiveValue).toBe(false);
        expect(autoEvict.source).toBe("default");
    });

    it("enforces monotonic bounds, read-time clamping, child_policy narrowing, and policy providers", async () => {
        const orgScope = { level: "organization" as const, organizationId: orgA };
        const projScope = {
            level: "project" as const,
            organizationId: orgA,
            projectId: projectP,
        };
        const appScope = {
            level: "app" as const,
            organizationId: orgA,
            projectId: projectP,
            appId: appWeb,
        };

        // Operator enables delegation at global.
        await updateSetting(
            testDb.db,
            people.operator!,
            { level: "global" },
            "deployments.maxPerApp",
            { value: 10, childPolicy: "editable" },
            { env: baseEnv },
        );
        await updateSetting(
            testDb.db,
            people.operator!,
            { level: "global" },
            "deployments.autoEvictOnMax",
            { value: true, childPolicy: "editable" },
            { env: baseEnv },
        );

        // Org -> Project -> App narrowing.
        await updateSetting(
            testDb.db,
            people.adminA!,
            orgScope,
            "deployments.maxPerApp",
            { value: 5, childPolicy: "editable" },
            { env: baseEnv },
        );
        await updateSetting(
            testDb.db,
            people.adminA!,
            projScope,
            "deployments.maxPerApp",
            { value: 3, childPolicy: "editable" },
            { env: baseEnv },
        );

        // App cannot exceed project's 3.
        expect(
            await code(
                updateSetting(
                    testDb.db,
                    people.adminA!,
                    appScope,
                    "deployments.maxPerApp",
                    { value: 4 },
                    { env: baseEnv },
                ),
            ),
        ).toBe("invalid");

        const appUpdated = await updateSetting(
            testDb.db,
            people.adminA!,
            appScope,
            "deployments.maxPerApp",
            { value: 2 },
            { env: baseEnv },
        );
        expect(appUpdated.effectiveValue).toBe(2);
        expect(appUpdated.clamped).toBe(false);

        // Parent lowers global cap to 1 -> app resolves to 1 (clamped) without destructive rewrite.
        await updateSetting(
            testDb.db,
            people.operator!,
            { level: "global" },
            "deployments.maxPerApp",
            { value: 1 },
            { env: baseEnv },
        );
        const clampedList = await inspectSettings(testDb.db, people.adminA!, appScope, {
            env: baseEnv,
        });
        const clampedItem = clampedList.items.find((i) => i.meta.key === "deployments.maxPerApp")!;
        expect(clampedItem.effectiveValue).toBe(1);
        expect(clampedItem.configuredValue).toBe(2);
        expect(clampedItem.clamped).toBe(true);

        // Raise global back to 10 -> app intent (2) is restored.
        await updateSetting(
            testDb.db,
            people.operator!,
            { level: "global" },
            "deployments.maxPerApp",
            { value: 10 },
            { env: baseEnv },
        );
        const restored = await resolveEffectiveSettings(
            testDb.db,
            appScope,
            ["deployments.maxPerApp"],
            { env: baseEnv },
        );
        expect(restored["deployments.maxPerApp"]).toBe(2);

        // Org locks -> app override is ignored and read-only.
        await updateSetting(
            testDb.db,
            people.adminA!,
            orgScope,
            "deployments.maxPerApp",
            { childPolicy: "locked" },
            { env: baseEnv },
        );
        const lockedList = await inspectSettings(testDb.db, people.adminA!, appScope, {
            env: baseEnv,
        });
        const lockedItem = lockedList.items.find((i) => i.meta.key === "deployments.maxPerApp")!;
        expect(lockedItem.effectiveValue).toBe(5);
        expect(lockedItem.editable).toBe(false);
        expect(lockedItem.lockReason).toBe("locked_by_parent");

        // Org hides -> omitted from app inspection and descendant override ignored.
        await updateSetting(
            testDb.db,
            people.adminA!,
            orgScope,
            "deployments.maxPerApp",
            { childPolicy: "hidden" },
            { env: baseEnv },
        );
        const hiddenList = await inspectSettings(testDb.db, people.adminA!, appScope, {
            env: baseEnv,
        });
        expect(
            hiddenList.items.find((i) => i.meta.key === "deployments.maxPerApp"),
        ).toBeUndefined();

        // Pluggable SettingPolicyProvider (simulated plan gate on Org B).
        await updateSetting(
            testDb.db,
            people.ownerB!,
            { level: "organization", organizationId: orgB },
            "deployments.autoEvictOnMax",
            { value: true },
            { env: baseEnv },
        );
        const planProvider: SettingPolicyProvider = {
            id: "plan",
            evaluate: ({ settingKey, scope }) => {
                if (
                    settingKey === "deployments.autoEvictOnMax" &&
                    scope.level === "organization" &&
                    scope.organizationId === orgB
                ) {
                    return {
                        visible: true,
                        editable: false,
                        enabled: false,
                        reason: "plan_required",
                        reasonMessage: "Pro plan required.",
                    };
                }
                return {};
            },
        };
        const orgBEffective = await resolveEffectiveSettings(
            testDb.db,
            { level: "organization", organizationId: orgB },
            ["deployments.autoEvictOnMax"],
            { env: baseEnv, policyProviders: [planProvider] },
        );
        // Global is true, orgB stored override is disabled by planProvider -> falls back to global true?
        // Wait: set global autoEvictOnMax to false first to verify orgB's stored true is ignored!
        await updateSetting(
            testDb.db,
            people.operator!,
            { level: "global" },
            "deployments.autoEvictOnMax",
            { value: false, childPolicy: "editable" },
            { env: baseEnv },
        );
        const orgBEffectiveAfter = await resolveEffectiveSettings(
            testDb.db,
            { level: "organization", organizationId: orgB },
            ["deployments.autoEvictOnMax"],
            { env: baseEnv, policyProviders: [planProvider] },
        );
        expect(orgBEffective["deployments.autoEvictOnMax"]).toBe(true);
        expect(orgBEffectiveAfter["deployments.autoEvictOnMax"]).toBe(false);
        expect(
            await code(
                updateSetting(
                    testDb.db,
                    people.ownerB!,
                    { level: "organization", organizationId: orgB },
                    "deployments.autoEvictOnMax",
                    { value: true },
                    { env: baseEnv, policyProviders: [planProvider] },
                ),
            ),
        ).toBe("forbidden");

        // Reset deletes the row and records setting.reset audit event.
        await resetSetting(
            testDb.db,
            people.ownerB!,
            { level: "organization", organizationId: orgB },
            "deployments.autoEvictOnMax",
            { env: baseEnv },
        );
        const audits = await testDb.db
            .selectFrom("audit_event")
            .select("action")
            .where("target_type", "=", "runtime_setting")
            .execute();
        expect(audits.map((a) => a.action)).toContain("setting.updated");
        expect(audits.map((a) => a.action)).toContain("setting.reset");
    });

    it("supports auto-eviction in createDeployment while skipping pinned deployments", async () => {
        await updateSetting(
            testDb.db,
            people.operator!,
            { level: "global" },
            "deployments.maxPerApp",
            { value: 2, childPolicy: "editable" },
            { env: baseEnv },
        );
        await updateSetting(
            testDb.db,
            people.operator!,
            { level: "global" },
            "deployments.autoEvictOnMax",
            { value: true, childPolicy: "editable" },
            { env: baseEnv },
        );

        const d1 = await createFinishedDeployment(orgA, projectP, appWeb, people.ownerA!);
        const d2 = await createFinishedDeployment(orgA, projectP, appWeb, people.ownerA!);

        // Pin d2 to alias 'prod'.
        const alias = await createAlias(
            testDb.db,
            people.ownerA!,
            orgA,
            appWeb,
            { slug: "prod" },
            aliasDeps(),
        );
        await testDb.db
            .updateTable("app_alias")
            .set({
                state: "bound",
                target_deployment_id: d2.id,
                reserved_generation: "1",
                committed_generation: "1",
            })
            .where("id", "=", alias.id)
            .execute();

        // Creating d3 evicts unpinned d1 (skipping pinned d2) and admits d3 immediately.
        const d3 = await createFinishedDeployment(orgA, projectP, appWeb, people.ownerA!);
        expect(d3.desiredState).toBe("active");

        const d1After = await testDb.db
            .selectFrom("deployment")
            .select("desired_state")
            .where("id", "=", d1.id)
            .executeTakeFirstOrThrow();
        expect(d1After.desired_state).toBe("deleting");

        const delOp = await testDb.db
            .selectFrom("deployment_deletion_operation")
            .select(["reason", "status"])
            .where("deployment_id", "=", d1.id)
            .executeTakeFirstOrThrow();
        expect(delOp.reason).toBe("evicted");
        expect(delOp.status).toBe("queued");

        // Pin d3 as well -> both active deployments (d2 and d3) are pinned -> 409 conflict.
        const alias2 = await createAlias(
            testDb.db,
            people.ownerA!,
            orgA,
            appWeb,
            { slug: "staging" },
            aliasDeps(),
        );
        await testDb.db
            .updateTable("app_alias")
            .set({
                state: "bound",
                target_deployment_id: d3.id,
                reserved_generation: "1",
                committed_generation: "1",
            })
            .where("id", "=", alias2.id)
            .execute();

        expect(await code(createFinishedDeployment(orgA, projectP, appWeb, people.ownerA!))).toBe(
            "conflict",
        );
    });

    it("enforces role, membership, operator, and project-restricted API key authorization", async () => {
        // Non-operator cannot read or mutate global settings.
        expect(await code(inspectSettings(testDb.db, people.ownerA!, { level: "global" }))).toBe(
            "forbidden",
        );
        expect(
            await code(
                inspectSettings(
                    testDb.db,
                    { ...people.operator!, credentialId: "key-1" },
                    { level: "global" },
                ),
            ),
        ).toBe("forbidden");

        // Enable delegation so authz (not parent lock) is tested.
        await updateSetting(
            testDb.db,
            people.operator!,
            { level: "global" },
            "deployments.maxPerApp",
            { value: 10, childPolicy: "editable" },
        );

        const orgScope = { level: "organization" as const, organizationId: orgA };
        const projScope = {
            level: "project" as const,
            organizationId: orgA,
            projectId: projectP,
        };

        // Non-member receives 404.
        expect(await code(inspectSettings(testDb.db, people.outsider!, orgScope))).toBe(
            "not-found",
        );

        // Viewer & deployer can read, cannot mutate.
        expect(
            (await inspectSettings(testDb.db, people.viewerA!, orgScope)).items.length,
        ).toBeGreaterThan(0);
        expect(
            await code(
                updateSetting(testDb.db, people.deployerA!, orgScope, "deployments.maxPerApp", {
                    value: 5,
                }),
            ),
        ).toBe("forbidden");

        // Project-restricted API key cannot access org-level settings (403) or another project (404).
        const restrictedPrincipal: Principal = { ...people.adminA!, credentialId: "key-proj" };
        expect(
            await code(
                updateSetting(
                    testDb.db,
                    restrictedPrincipal,
                    orgScope,
                    "deployments.maxPerApp",
                    { value: 5 },
                    { restrictTo: [projectOther] },
                ),
            ),
        ).toBe("forbidden");
        expect(
            await code(
                inspectSettings(testDb.db, restrictedPrincipal, projScope, {
                    restrictTo: [projectOther],
                }),
            ),
        ).toBe("not-found");
    });

    it("supports dynamic runtime_setting_meta rows compiled via z.fromJSONSchema()", async () => {
        await testDb.db
            .insertInto("runtime_setting_meta")
            .values({
                key: "custom.featureLimit",
                label: "Custom feature limit",
                description: "Added dynamically via DB metadata.",
                category: "Custom",
                value_schema: sql`'{"type":"integer","minimum":1,"maximum":50}'::jsonb`,
                allowed_scopes: ["global", "organization"],
                constraint_kind: "max",
                default_value: sql`'25'::jsonb`,
                default_child_policy: "editable",
                env_var: null,
                ui_hints: sql`'{}'::jsonb`,
            })
            .execute();
        try {
            const updated = await updateSetting(
                testDb.db,
                people.adminA!,
                { level: "organization", organizationId: orgA },
                "custom.featureLimit",
                { value: 12 },
            );
            expect(updated.effectiveValue).toBe(12);
            expect(
                await code(
                    updateSetting(
                        testDb.db,
                        people.adminA!,
                        { level: "organization", organizationId: orgA },
                        "custom.featureLimit",
                        { value: 99 },
                    ),
                ),
            ).toBe("invalid");
        } finally {
            await testDb.db
                .deleteFrom("runtime_setting")
                .where("key", "=", "custom.featureLimit")
                .execute();
            await testDb.db
                .deleteFrom("runtime_setting_meta")
                .where("key", "=", "custom.featureLimit")
                .execute();
        }
    });
});
