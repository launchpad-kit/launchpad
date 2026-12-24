import type { Database } from "@launchpad-kit/database";
import {
    addMember,
    createAlias,
    createApiKey,
    createApp,
    createOrganization,
    createProject,
    type AliasSettings,
    type AppDeps,
} from "@launchpad-kit/services";
import type { Kysely } from "kysely";
import { MOCK_ACCOUNTS } from "../lib/mock-accounts";
import type { MockAuthController } from "./mock-auth";

export const DEMO_WORKER_NAMES = ["worker-eu-west-1", "worker-us-east-1"] as const;

export async function seedMockDatabase(
    db: Kysely<Database>,
    authController: MockAuthController,
    deps: {
        deployments: AppDeps;
        aliases: AliasSettings;
    },
) {
    const now = new Date();
    const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);
    const daysFromNow = (d: number) => new Date(now.getTime() + d * 86_400_000);

    // 1. Seed users, credential accounts, and deployment recovery readiness in one transaction.
    const users = new Map<
        string,
        { id: string; email: string; role: "operator" | "support" | "user" }
    >();
    const extraUsers: ReadonlyArray<{
        name: string;
        email: string;
        role: "operator" | "support" | "user";
        emailVerified: boolean;
        disabledHoursAgo?: number;
        createdHoursAgo: number;
    }> = [
        {
            name: "Elena Vance",
            email: "elena@launchpad.local",
            role: "operator",
            emailVerified: true,
            createdHoursAgo: 120,
        },
        {
            name: "Omar Farooq",
            email: "omar@launchpad.local",
            role: "support",
            emailVerified: true,
            createdHoursAgo: 96,
        },
        {
            name: "Priya Nair",
            email: "priya@launchpad.local",
            role: "user",
            emailVerified: false,
            createdHoursAgo: 14,
        },
        {
            name: "Lucas Meyer",
            email: "lucas@launchpad.local",
            role: "user",
            emailVerified: false,
            createdHoursAgo: 8,
        },
        {
            name: "Hannah Park",
            email: "hannah@launchpad.local",
            role: "user",
            emailVerified: true,
            createdHoursAgo: 44,
        },
        {
            name: "Taylor Brooks",
            email: "taylor@launchpad.local",
            role: "user",
            emailVerified: true,
            createdHoursAgo: 30,
        },
        {
            name: "Derek Holloway",
            email: "derek@launchpad.local",
            role: "user",
            emailVerified: true,
            disabledHoursAgo: 24,
            createdHoursAgo: 180,
        },
        {
            name: "Nina Kowalski",
            email: "nina@launchpad.local",
            role: "user",
            emailVerified: false,
            disabledHoursAgo: 48,
            createdHoursAgo: 150,
        },
    ];
    const passwordHashes = await Promise.all(
        MOCK_ACCOUNTS.map((account) => authController.hashPassword(account.password)),
    );
    const extraPasswordHash = await authController.hashPassword("launchpad-demo-123");

    await db.transaction().execute(async (trx) => {
        await trx
            .insertInto("instance_state")
            .values({ key: "deployment_recovery", value: "ready", set_at: now })
            .onConflict((oc) => oc.column("key").doUpdateSet({ value: "ready", set_at: now }))
            .execute();

        for (let i = 0; i < MOCK_ACCOUNTS.length; i++) {
            const account = MOCK_ACCOUNTS[i]!;
            const userId = crypto.randomUUID();
            await trx
                .insertInto("user")
                .values({
                    id: userId,
                    name: account.name,
                    email: account.email,
                    emailVerified: true,
                    image: null,
                    createdAt: hoursAgo(72 - i * 4),
                    updatedAt: now,
                    role: account.instanceRole,
                })
                .execute();
            await trx
                .insertInto("account")
                .values({
                    id: crypto.randomUUID(),
                    accountId: userId,
                    providerId: "credential",
                    userId,
                    password: passwordHashes[i]!,
                    createdAt: hoursAgo(72 - i * 4),
                    updatedAt: now,
                })
                .execute();
            users.set(account.email, {
                id: userId,
                email: account.email,
                role: account.instanceRole,
            });
        }

        for (const extra of extraUsers) {
            const userId = crypto.randomUUID();
            await trx
                .insertInto("user")
                .values({
                    id: userId,
                    name: extra.name,
                    email: extra.email,
                    emailVerified: extra.emailVerified,
                    disabled_at:
                        extra.disabledHoursAgo !== undefined
                            ? hoursAgo(extra.disabledHoursAgo)
                            : null,
                    image: null,
                    createdAt: hoursAgo(extra.createdHoursAgo),
                    updatedAt: now,
                    role: extra.role,
                })
                .execute();
            await trx
                .insertInto("account")
                .values({
                    id: crypto.randomUUID(),
                    accountId: userId,
                    providerId: "credential",
                    userId,
                    password: extraPasswordHash,
                    createdAt: hoursAgo(extra.createdHoursAgo),
                    updatedAt: now,
                })
                .execute();
            users.set(extra.email, {
                id: userId,
                email: extra.email,
                role: extra.role,
            });
        }

        // Healthy worker heartbeats so /status renders live workers.
        await trx
            .insertInto("worker_heartbeat")
            .values([
                {
                    name: "worker-eu-west-1",
                    run_id: crypto.randomUUID(),
                    started_at: hoursAgo(18),
                    seen_at: new Date(now.getTime() - 5_000),
                    stopped_at: null,
                    beat_seconds: 15,
                },
                {
                    name: "worker-us-east-1",
                    run_id: crypto.randomUUID(),
                    started_at: hoursAgo(9),
                    seen_at: new Date(now.getTime() - 8_000),
                    stopped_at: null,
                    beat_seconds: 15,
                },
            ])
            .execute();
    });

    const maya = users.get("operator@launchpad.local")!;
    const alex = users.get("alex@launchpad.local")!;
    const sam = users.get("sam@launchpad.local")!;
    const jordan = users.get("jordan@launchpad.local")!;

    const mayaPrincipal = { userId: maya.id, instanceRole: "operator" as const };
    const alexPrincipal = { userId: alex.id, instanceRole: "user" as const };
    const samPrincipal = { userId: sam.id, instanceRole: "user" as const };

    // 2. Organizations & memberships matching MOCK_ACCOUNTS summaries.
    const acme = await createOrganization(db, mayaPrincipal, {
        name: "Acme Cloud",
        slug: "acme-cloud",
        ownerEmail: maya.email,
    });
    await addMember(db, mayaPrincipal, acme.id, { email: alex.email, role: "admin" });
    await addMember(db, mayaPrincipal, acme.id, { email: sam.email, role: "deployer" });
    await addMember(db, mayaPrincipal, acme.id, { email: jordan.email, role: "viewer" });

    const northstar = await createOrganization(db, mayaPrincipal, {
        name: "Northstar Labs",
        slug: "northstar-labs",
        ownerEmail: alex.email,
    });
    await addMember(db, alexPrincipal, northstar.id, { email: maya.email, role: "deployer" });

    const meridian = await createOrganization(db, mayaPrincipal, {
        name: "Meridian Staging",
        slug: "meridian-staging",
        ownerEmail: sam.email,
    });
    await addMember(db, samPrincipal, meridian.id, { email: maya.email, role: "viewer" });
    await addMember(db, mayaPrincipal, acme.id, {
        email: "hannah@launchpad.local",
        role: "deployer",
    });
    await addMember(db, alexPrincipal, northstar.id, {
        email: "hannah@launchpad.local",
        role: "viewer",
    });
    await addMember(db, alexPrincipal, northstar.id, {
        email: "elena@launchpad.local",
        role: "admin",
    });

    // 3. Projects.
    const acmeWeb = await createProject(db, mayaPrincipal, acme.id, {
        name: "Marketing Web",
        slug: "marketing-web",
    });
    const acmeDocs = await createProject(db, mayaPrincipal, acme.id, {
        name: "Developer Docs",
        slug: "developer-docs",
    });
    const northstarPortal = await createProject(db, alexPrincipal, northstar.id, {
        name: "Telemetry Portal",
        slug: "telemetry-portal",
    });
    const meridianPreview = await createProject(db, samPrincipal, meridian.id, {
        name: "Release Previews",
        slug: "release-previews",
    });

    // 4. Apps.
    const webApp = await createApp(
        db,
        mayaPrincipal,
        acme.id,
        acmeWeb.id,
        { slug: "web-site" },
        deps.deployments,
    );
    const docsApp = await createApp(
        db,
        mayaPrincipal,
        acme.id,
        acmeDocs.id,
        { slug: "docs-site" },
        deps.deployments,
    );
    const portalApp = await createApp(
        db,
        alexPrincipal,
        northstar.id,
        northstarPortal.id,
        { slug: "portal" },
        deps.deployments,
    );
    const previewApp = await createApp(
        db,
        samPrincipal,
        meridian.id,
        meridianPreview.id,
        { slug: "staging-ui" },
        deps.deployments,
    );

    // 5. Artifacts, deployments across states, events, and aliases in one transaction.
    const seedDeployments = async () => {
        const aliasDeps = { ...deps.deployments, aliases: deps.aliases };
        const aliasWebProd = await createAlias(
            db,
            mayaPrincipal,
            acme.id,
            webApp.id,
            { slug: "prod" },
            aliasDeps,
        );
        const aliasWebStaging = await createAlias(
            db,
            mayaPrincipal,
            acme.id,
            webApp.id,
            { slug: "staging" },
            aliasDeps,
        );
        await createAlias(
            db,
            alexPrincipal,
            northstar.id,
            portalApp.id,
            { slug: "live" },
            aliasDeps,
        );

        await db.transaction().execute(async (trx) => {
            const artWeb1 = await trx
                .insertInto("artifact")
                .values({
                    organization_id: acme.id,
                    digest: "a".repeat(64),
                    size_bytes: 284_120,
                    expanded_bytes: 912_400,
                    entry_count: 42,
                    storage_key: `artifacts/${"1".repeat(32)}/${"a".repeat(64)}.tar.gz`,
                    created_by: maya.id,
                    created_at: hoursAgo(12),
                    collected_at: null,
                })
                .returning("id")
                .executeTakeFirstOrThrow();
            const artWeb2 = await trx
                .insertInto("artifact")
                .values({
                    organization_id: acme.id,
                    digest: "b".repeat(64),
                    size_bytes: 310_480,
                    expanded_bytes: 1_042_000,
                    entry_count: 47,
                    storage_key: `artifacts/${"1".repeat(32)}/${"b".repeat(64)}.tar.gz`,
                    created_by: sam.id,
                    created_at: hoursAgo(3),
                    collected_at: null,
                })
                .returning("id")
                .executeTakeFirstOrThrow();
            const artDocs = await trx
                .insertInto("artifact")
                .values({
                    organization_id: acme.id,
                    digest: "c".repeat(64),
                    size_bytes: 520_100,
                    expanded_bytes: 1_820_000,
                    entry_count: 118,
                    storage_key: `artifacts/${"1".repeat(32)}/${"c".repeat(64)}.tar.gz`,
                    created_by: alex.id,
                    created_at: hoursAgo(5),
                    collected_at: null,
                })
                .returning("id")
                .executeTakeFirstOrThrow();
            const artPortal = await trx
                .insertInto("artifact")
                .values({
                    organization_id: northstar.id,
                    digest: "d".repeat(64),
                    size_bytes: 195_000,
                    expanded_bytes: 640_000,
                    entry_count: 28,
                    storage_key: `artifacts/${"2".repeat(32)}/${"d".repeat(64)}.tar.gz`,
                    created_by: alex.id,
                    created_at: hoursAgo(6),
                    collected_at: null,
                })
                .returning("id")
                .executeTakeFirstOrThrow();
            const artPreview = await trx
                .insertInto("artifact")
                .values({
                    organization_id: meridian.id,
                    digest: "e".repeat(64),
                    size_bytes: 148_000,
                    expanded_bytes: 490_000,
                    entry_count: 19,
                    storage_key: `artifacts/${"3".repeat(32)}/${"e".repeat(64)}.tar.gz`,
                    created_by: sam.id,
                    created_at: hoursAgo(4),
                    collected_at: null,
                })
                .returning("id")
                .executeTakeFirstOrThrow();

            await trx
                .insertInto("artifact_project")
                .values([
                    { artifact_id: artWeb1.id, organization_id: acme.id, project_id: acmeWeb.id },
                    { artifact_id: artWeb2.id, organization_id: acme.id, project_id: acmeWeb.id },
                    { artifact_id: artDocs.id, organization_id: acme.id, project_id: acmeDocs.id },
                    {
                        artifact_id: artPortal.id,
                        organization_id: northstar.id,
                        project_id: northstarPortal.id,
                    },
                    {
                        artifact_id: artPreview.id,
                        organization_id: meridian.id,
                        project_id: meridianPreview.id,
                    },
                ])
                .execute();

            const insertSeedDeployment = async (
                row: Parameters<ReturnType<typeof trx.insertInto<"deployment">>["values"]>[0] & {
                    organization_id: string;
                    app_name: string;
                    hostname: string;
                    created_at: Date;
                },
            ) => {
                const inserted = await trx
                    .insertInto("deployment")
                    .values(row)
                    .returning("id")
                    .executeTakeFirstOrThrow();
                await trx
                    .insertInto("hostname_reservation")
                    .values({
                        hostname: row.hostname,
                        owner_kind: "deployment",
                        owner_id: inserted.id,
                        organization_id: row.organization_id,
                        created_at: row.created_at,
                        released_at: null,
                    })
                    .execute();
                await trx
                    .insertInto("app_name_reservation")
                    .values({
                        app_name: row.app_name,
                        owner_kind: "deployment",
                        owner_id: inserted.id,
                        organization_id: row.organization_id,
                        created_at: row.created_at,
                        released_at: null,
                    })
                    .execute();
                return inserted;
            };

            const depWebLive = await insertSeedDeployment({
                organization_id: acme.id,
                app_id: webApp.id,
                app_name: "lp-acmeweb001",
                hostname: "web-live-01.apps.launchpad.local",
                artifact_id: artWeb1.id,
                spa: true,
                manifest: null,
                image_tag: "launchpad/lp-acmeweb001:v1",
                image_id: "sha256:" + "1".repeat(64),
                status: "succeeded",
                attempt: 1,
                preview_expires_at: daysFromNow(14),
                last_unpinned_at: null,
                desired_state: "active",
                deleted_at: null,
                failure_code: null,
                failure_message: null,
                requested_by: maya.id,
                created_at: hoursAgo(12),
                updated_at: hoursAgo(12),
                finished_at: hoursAgo(12),
                step_done: "verify",
                step_pending: null,
            });

            const depWebNext = await insertSeedDeployment({
                organization_id: acme.id,
                app_id: webApp.id,
                app_name: "lp-acmeweb002",
                hostname: "web-rc-02.apps.launchpad.local",
                artifact_id: artWeb2.id,
                spa: true,
                manifest: null,
                image_tag: "launchpad/lp-acmeweb002:v2",
                image_id: "sha256:" + "2".repeat(64),
                status: "succeeded",
                attempt: 1,
                preview_expires_at: daysFromNow(7),
                last_unpinned_at: null,
                desired_state: "active",
                deleted_at: null,
                failure_code: null,
                failure_message: null,
                requested_by: sam.id,
                created_at: hoursAgo(3),
                updated_at: hoursAgo(3),
                finished_at: hoursAgo(3),
                step_done: "verify",
                step_pending: null,
            });

            const depWebFailed = await insertSeedDeployment({
                organization_id: acme.id,
                app_id: webApp.id,
                app_name: "lp-acmeweb003",
                hostname: "web-bad-03.apps.launchpad.local",
                artifact_id: artWeb2.id,
                spa: true,
                manifest: null,
                status: "failed",
                attempt: 3,
                preview_expires_at: daysFromNow(7),
                last_unpinned_at: null,
                desired_state: "active",
                deleted_at: null,
                failure_code: "verify-timeout",
                failure_message: "Health probe did not return 200 within 30s.",
                requested_by: sam.id,
                created_at: hoursAgo(2),
                updated_at: hoursAgo(2),
                finished_at: hoursAgo(2),
                step_done: "publish",
                step_pending: "verify",
            });

            const depDocsRecon = await insertSeedDeployment({
                organization_id: acme.id,
                app_id: docsApp.id,
                app_name: "lp-acmedoc001",
                hostname: "docs-01.apps.launchpad.local",
                artifact_id: artDocs.id,
                spa: false,
                manifest: null,
                status: "reconciliation-needed",
                attempt: 2,
                preview_expires_at: daysFromNow(10),
                last_unpinned_at: null,
                desired_state: "active",
                deleted_at: null,
                failure_code: "router-uncertain",
                failure_message: "Router acknowledgement timed out during publish.",
                requested_by: alex.id,
                created_at: hoursAgo(5),
                updated_at: hoursAgo(5),
                finished_at: hoursAgo(5),
                step_done: "prepare",
                step_pending: "publish",
            });

            await insertSeedDeployment({
                organization_id: northstar.id,
                app_id: portalApp.id,
                app_name: "lp-nstar00001",
                hostname: "portal-01.apps.launchpad.local",
                artifact_id: artPortal.id,
                spa: true,
                manifest: null,
                image_tag: "launchpad/lp-nstar00001:v1",
                image_id: "sha256:" + "3".repeat(64),
                status: "succeeded",
                attempt: 1,
                preview_expires_at: daysFromNow(14),
                last_unpinned_at: null,
                desired_state: "active",
                deleted_at: null,
                failure_code: null,
                failure_message: null,
                requested_by: alex.id,
                created_at: hoursAgo(6),
                updated_at: hoursAgo(6),
                finished_at: hoursAgo(6),
                step_done: "verify",
                step_pending: null,
            });

            await insertSeedDeployment({
                organization_id: meridian.id,
                app_id: previewApp.id,
                app_name: "lp-merid00001",
                hostname: "staging-01.apps.launchpad.local",
                artifact_id: artPreview.id,
                spa: true,
                manifest: null,
                status: "queued",
                attempt: 0,
                preview_expires_at: daysFromNow(7),
                last_unpinned_at: null,
                desired_state: "active",
                deleted_at: null,
                failure_code: null,
                failure_message: null,
                requested_by: sam.id,
                created_at: hoursAgo(1),
                updated_at: hoursAgo(1),
                finished_at: null,
                step_done: null,
                step_pending: null,
            });

            // Bind prod alias to depWebLive and record a completed promotion operation.
            await trx
                .updateTable("app_alias")
                .set({
                    state: "bound",
                    target_deployment_id: depWebLive.id,
                    reserved_generation: "1",
                    committed_generation: "1",
                    updated_at: hoursAgo(11),
                })
                .where("id", "=", aliasWebProd.id)
                .execute();

            await trx
                .insertInto("promotion_operation")
                .values({
                    organization_id: acme.id,
                    app_id: webApp.id,
                    alias_id: aliasWebProd.id,
                    action: "bind",
                    idempotency_key: "seed-bind-web-prod-1",
                    previous_target_deployment_id: null,
                    desired_target_deployment_id: depWebLive.id,
                    expected_generation: "0",
                    generation: "1",
                    status: "succeeded",
                    attempt: 1,
                    step_done: "verify",
                    step_pending: null,
                    requested_by: maya.id,
                    created_at: hoursAgo(11),
                    updated_at: hoursAgo(11),
                    finished_at: hoursAgo(11),
                })
                .execute();

            // Leave staging alias unbound so users can exercise promote/bind.
            void aliasWebStaging;

            // Deployment event timelines.
            await trx
                .insertInto("app_deployment_event")
                .values([
                    {
                        organization_id: acme.id,
                        deployment_id: depWebLive.id,
                        seq: 1,
                        phase: "prepare",
                        level: "info",
                        message:
                            "Verified artifact digest and unpacked static bundle (42 entries).",
                        created_at: hoursAgo(12),
                    },
                    {
                        organization_id: acme.id,
                        deployment_id: depWebLive.id,
                        seq: 2,
                        phase: "publish",
                        level: "info",
                        message:
                            "Published route web-live-01.apps.launchpad.local to alias router.",
                        created_at: hoursAgo(12),
                    },
                    {
                        organization_id: acme.id,
                        deployment_id: depWebLive.id,
                        seq: 3,
                        phase: "verify",
                        level: "info",
                        message: "Origin health check returned 200 OK in 42ms.",
                        created_at: hoursAgo(12),
                    },
                    {
                        organization_id: acme.id,
                        deployment_id: depWebNext.id,
                        seq: 1,
                        phase: "prepare",
                        level: "info",
                        message: "Unpacked candidate bundle (47 entries).",
                        created_at: hoursAgo(3),
                    },
                    {
                        organization_id: acme.id,
                        deployment_id: depWebNext.id,
                        seq: 2,
                        phase: "verify",
                        level: "info",
                        message: "Preview ready at web-rc-02.apps.launchpad.local.",
                        created_at: hoursAgo(3),
                    },
                    {
                        organization_id: acme.id,
                        deployment_id: depWebFailed.id,
                        seq: 1,
                        phase: "publish",
                        level: "info",
                        message: "Published preview route.",
                        created_at: hoursAgo(2),
                    },
                    {
                        organization_id: acme.id,
                        deployment_id: depWebFailed.id,
                        seq: 2,
                        phase: "verify",
                        level: "error",
                        message: "Health probe timed out after 30s (status 504).",
                        created_at: hoursAgo(2),
                    },
                    {
                        organization_id: acme.id,
                        deployment_id: depDocsRecon.id,
                        seq: 1,
                        phase: "publish",
                        level: "warn",
                        message: "Router acknowledgement uncertain; reconciliation required.",
                        created_at: hoursAgo(5),
                    },
                ])
                .execute();
        });
    };

    await seedDeployments();

    // 6. Create active sessions so /operator/users shows realistic session counts and Maya starts signed in.
    const mayaSession = await authController.createSessionForUser(maya.id);
    authController.setActiveToken(mayaSession.token);
    await authController.createSessionForUser(alex.id);
    await authController.createSessionForUser(alex.id);
    await authController.createSessionForUser(users.get("elena@launchpad.local")!.id);
    await authController.createSessionForUser(users.get("riley@launchpad.local")!.id);
    await authController.createSessionForUser(users.get("omar@launchpad.local")!.id);
    await authController.createSessionForUser(users.get("hannah@launchpad.local")!.id);

    // 7. Seed API keys via the real service (requires a real session row!).
    await createApiKey(
        db,
        mayaPrincipal,
        acme.id,
        {
            name: "CI Deployer",
            scopes: ["organization:read", "project:read", "app:deploy", "app:promote"],
            expiresInDays: 90,
        },
        mayaSession.id,
    );
    const revokedKey = await createApiKey(
        db,
        mayaPrincipal,
        acme.id,
        {
            name: "Legacy Staging Script",
            scopes: ["organization:read", "project:read"],
            expiresInDays: 30,
        },
        mayaSession.id,
    );
    await db
        .updateTable("api_key")
        .set({ revoked_at: hoursAgo(10) })
        .where("id", "=", revokedKey.id)
        .execute();
}
