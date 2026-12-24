import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTestDatabase } from "@launchpad-kit/database/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    acknowledgePromotionDispatch,
    addMember,
    beginPromotionStep,
    claimPromotion,
    createAlias,
    createApp,
    createCustomDomain,
    createOrganization,
    createProject,
    finalizePromotion,
    getCustomDomain,
    listAliases,
    listCustomDomains,
    parseAliasConfig,
    parseCustomDomainConfig,
    parseDeploymentConfig,
    requestAppShutdown,
    requestPromotion,
    ServiceError,
    verifyCustomDomain,
    withdrawCustomDomain,
    type CustomDomainDeps,
    type DnsTxtResolver,
    type Principal,
} from "../index";

let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
let dataDir = "";
let orgA = "";
let orgB = "";
let projA = "";
let projB = "";
const people: Record<string, Principal> = {};

const baseEnv = {
    LAUNCHPAD_DEPLOYMENTS: "on",
    LAUNCHPAD_ALIASES: "on",
    LAUNCHPAD_CUSTOM_DOMAINS: "on",
    LAUNCHPAD_BASE_URL: "https://control.example.com",
    LAUNCHPAD_APPS_DOMAIN: "sites.example.net",
    LAUNCHPAD_CUSTOM_DOMAIN_CNAME_TARGET: "ingress.example.net",
    LAUNCHPAD_CUSTOM_DOMAIN_APEX_IPV4: "203.0.113.10",
    LAUNCHPAD_MAX_APPS: "1000",
};

const txtStore = new Map<string, string[][]>();
const mockDnsResolver: DnsTxtResolver = async (name) => {
    const records = txtStore.get(name.toLowerCase());
    if (!records) {
        const err = new Error(`ENOTFOUND ${name}`) as Error & { code: string };
        err.code = "ENOTFOUND";
        throw err;
    }
    return records;
};

const deps = (extra: Record<string, string> = {}): CustomDomainDeps => ({
    dataDir,
    settings: parseDeploymentConfig({ ...baseEnv, ...extra }),
    aliases: parseAliasConfig({ ...baseEnv, ...extra }),
    customDomains: parseCustomDomainConfig({ ...baseEnv, ...extra }),
    dnsResolver: mockDnsResolver,
});

const code = (promise: Promise<unknown>) =>
    promise.then(
        () => "ok",
        (error) => (error instanceof ServiceError ? error.code : `unexpected: ${error}`),
    );

async function newUser(name: string, role: "user" | "operator" = "user") {
    const id = randomUUID();
    await testDb.db
        .insertInto("user")
        .values({ id, name, email: `${name}@example.com`, emailVerified: false, role })
        .execute();
    await testDb.db
        .insertInto("audit_event")
        .values({
            actor: "operator-cli",
            action: "user.provisioned",
            target_type: "user",
            target_id: id,
        })
        .execute();
    people[name] = { userId: id, instanceRole: role };
}

let appCount = 0;
const newApp = (project = projA, who = "ann", organization = orgA) =>
    createApp(
        testDb.db,
        people[who]!,
        organization,
        project,
        { slug: `app-${++appCount}` },
        deps(),
    );

let depCount = 0;
async function seedSucceededDeployment(organizationId: string, appId: string, requestedBy: string) {
    const seq = ++depCount;
    const artifact = await testDb.db
        .insertInto("artifact")
        .values({
            organization_id: organizationId,
            digest: String(seq).padStart(64, "0"),
            size_bytes: 10,
            expanded_bytes: 10,
            entry_count: 1,
            storage_key: `artifacts/${seq}.tar.gz`,
            created_by: requestedBy,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
    const appName = `lp-${String(seq).padStart(10, "0")}`;
    const hostname = `dep-${seq}.sites.example.net`;
    return testDb.db.transaction().execute(async (trx) => {
        const dep = await trx
            .insertInto("deployment")
            .values({
                organization_id: organizationId,
                app_id: appId,
                artifact_id: artifact.id,
                app_name: appName,
                hostname,
                status: "succeeded",
                image_tag: `img-${seq}`,
                image_id: `sha256:${String(seq).padStart(64, "a")}`,
                finished_at: new Date(),
                preview_expires_at: new Date(Date.now() + 86_400_000),
                requested_by: requestedBy,
            })
            .returning(["id", "hostname"])
            .executeTakeFirstOrThrow();
        await trx
            .insertInto("hostname_reservation")
            .values({
                hostname,
                owner_kind: "deployment",
                owner_id: dep.id,
                organization_id: organizationId,
            })
            .execute();
        await trx
            .insertInto("app_name_reservation")
            .values({
                app_name: appName,
                owner_kind: "deployment",
                owner_id: dep.id,
                organization_id: organizationId,
            })
            .execute();
        return dep;
    });
}

const instanceId = randomUUID();
const routerEpoch = randomUUID();

async function settleNextPromotion(targetHostname: string | null) {
    const claimed = await claimPromotion(testDb.db, dataDir, "test-worker");
    expect(claimed.kind).toBe("claimed");
    if (claimed.kind !== "claimed") throw new Error("Expected claimed promotion");
    await beginPromotionStep(testDb.db, dataDir, claimed.token, "dispatch");
    await acknowledgePromotionDispatch(testDb.db, dataDir, claimed.token);
    await beginPromotionStep(testDb.db, dataDir, claimed.token, "verify");
    const result = await finalizePromotion(
        testDb.db,
        dataDir,
        claimed.token,
        { instanceId, epoch: routerEpoch },
        async () => ({
            instanceId,
            epoch: routerEpoch,
            route: {
                aliasId: claimed.alias.id,
                hostname: claimed.alias.hostname,
                operationId: claimed.operation.id,
                generation: String(claimed.operation.generation),
                target:
                    claimed.operation.desired_target_deployment_id && targetHostname
                        ? {
                              deploymentId: claimed.operation.desired_target_deployment_id,
                              hostname: targetHostname,
                          }
                        : null,
            },
        }),
    );
    expect(result).not.toBeNull();
    return claimed;
}

beforeAll(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "launchpad-custom-domains-"));
    testDb = await createTestDatabase();
    await testDb.migrate();
    await newUser("root", "operator");
    await newUser("ann");
    await newUser("bob");
    orgA = (
        await createOrganization(testDb.db, people.root!, {
            name: "Org A",
            slug: "org-a",
            ownerEmail: "ann@example.com",
        })
    ).id;
    orgB = (
        await createOrganization(testDb.db, people.root!, {
            name: "Org B",
            slug: "org-b",
            ownerEmail: "bob@example.com",
        })
    ).id;
    projA = (await createProject(testDb.db, people.ann!, orgA, { name: "PA", slug: "pa" })).id;
    projB = (await createProject(testDb.db, people.bob!, orgB, { name: "PB", slug: "pb" })).id;
    await addMember(testDb.db, people.ann!, orgA, { email: "bob@example.com", role: "viewer" });
});

afterAll(async () => {
    await testDb.destroy();
    await fs.rm(dataDir, { recursive: true, force: true });
});

describe("custom domains (Slice 1)", () => {
    it("is gated behind LAUNCHPAD_CUSTOM_DOMAINS=on (default off)", async () => {
        const app = await newApp();
        expect(
            parseCustomDomainConfig({ ...baseEnv, LAUNCHPAD_CUSTOM_DOMAINS: "off" }).enabled,
        ).toBe(false);
        expect(
            await code(
                createCustomDomain(
                    testDb.db,
                    people.ann!,
                    orgA,
                    app.id,
                    { hostname: "gated.customer.org" },
                    deps({ LAUNCHPAD_CUSTOM_DOMAINS: "off" }),
                ),
            ),
        ).toBe("unavailable");
    });

    it("accepts apex domains and subdomains and rejects invalid, wildcard, IP, apps-domain, and management-origin hosts", async () => {
        const app = await newApp();
        const apex = await createCustomDomain(
            testDb.db,
            people.ann!,
            orgA,
            app.id,
            { hostname: "customer.org" },
            deps(),
        );
        expect(apex.dns.isApex).toBe(true);
        expect(apex.dns.routingTargetType).toBe("A_OR_ALIAS");
        expect(apex.dns.txtRecordName).toBe("_launchpad.customer.org");
        expect(apex.verificationState).toBe("pending");

        const sub = await createCustomDomain(
            testDb.db,
            people.ann!,
            orgA,
            app.id,
            { hostname: "app.customer.org" },
            deps(),
        );
        expect(sub.dns.isApex).toBe(false);
        expect(sub.dns.routingTargetType).toBe("CNAME");
        expect(sub.dns.routingTargetHint).toBe("CNAME ingress.example.net");

        // Custom domains stay separate from generated aliases list
        expect(await listAliases(testDb.db, people.ann!, orgA, app.id)).toHaveLength(0);
        expect(await listCustomDomains(testDb.db, people.ann!, orgA, app.id)).toHaveLength(2);

        for (const bad of [
            "*.customer.org",
            "127.0.0.1",
            "localhost",
            "foo.notatldinvalid",
            "sites.example.net",
            "sub.sites.example.net",
            "example.com",
            "control.example.com",
            "other.example.com",
        ]) {
            expect(
                await code(
                    createCustomDomain(
                        testDb.db,
                        people.ann!,
                        orgA,
                        app.id,
                        { hostname: bad },
                        deps(),
                    ),
                ),
            ).toBe("invalid");
        }
    });

    it("allows competing unverified claims and atomically awards ownership to the org that verifies DNS TXT", async () => {
        const appA = await newApp(projA, "ann", orgA);
        const appB = await newApp(projB, "bob", orgB);

        const claimA = await createCustomDomain(
            testDb.db,
            people.ann!,
            orgA,
            appA.id,
            { hostname: "race.customer.org" },
            deps(),
        );
        const claimB = await createCustomDomain(
            testDb.db,
            people.bob!,
            orgB,
            appB.id,
            { hostname: "race.customer.org" },
            deps(),
        );
        expect(claimA.dns.txtRecordValue).not.toBe(claimB.dns.txtRecordValue);

        // Missing TXT record returns verified: false without failing
        const miss = await verifyCustomDomain(testDb.db, people.ann!, orgA, claimA.id, deps());
        expect(miss.verified).toBe(false);

        // Publish Org A's TXT token -> Org A wins verification
        txtStore.set(claimA.dns.txtRecordName, [[claimA.dns.txtRecordValue]]);
        const win = await verifyCustomDomain(testDb.db, people.ann!, orgA, claimA.id, deps());
        expect(win.verified).toBe(true);
        expect(win.domain.verificationState).toBe("verified");

        // Even if Org B's TXT token is also published, Org B gets 409 conflict
        txtStore.set(claimB.dns.txtRecordName, [
            [claimA.dns.txtRecordValue],
            [claimB.dns.txtRecordValue],
        ]);
        expect(
            await code(verifyCustomDomain(testDb.db, people.bob!, orgB, claimB.id, deps())),
        ).toBe("conflict");
    });

    it("blocks promotion until verified, and initializes reclaimed hostname generation floor strictly above prior withdrawal", async () => {
        const appA = await newApp(projA, "ann", orgA);
        const appB = await newApp(projB, "bob", orgB);
        const depA = await seedSucceededDeployment(orgA, appA.id, people.ann!.userId);
        const depB = await seedSucceededDeployment(orgB, appB.id, people.bob!.userId);

        const domA = await createCustomDomain(
            testDb.db,
            people.ann!,
            orgA,
            appA.id,
            { hostname: "reclaim.customer.org" },
            deps(),
        );
        // Unverified custom domain cannot be promoted
        expect(
            await code(
                requestPromotion(
                    testDb.db,
                    people.ann!,
                    orgA,
                    domA.id,
                    { targetDeploymentId: depA.id, expectedGeneration: "0" },
                    "key-unverified",
                    deps(),
                ),
            ),
        ).toBe("conflict");

        // Verify Org A, promote (gen 1), withdraw (gen 2)
        txtStore.set(domA.dns.txtRecordName, [[domA.dns.txtRecordValue]]);
        const verifiedA = await verifyCustomDomain(testDb.db, people.ann!, orgA, domA.id, deps());
        expect(verifiedA.verified).toBe(true);

        // Promoting a verified custom domain is refused when LAUNCHPAD_CUSTOM_DOMAINS=off
        expect(
            await code(
                requestPromotion(
                    testDb.db,
                    people.ann!,
                    orgA,
                    domA.id,
                    { targetDeploymentId: depA.id, expectedGeneration: "0" },
                    "key-gated-off",
                    deps({ LAUNCHPAD_CUSTOM_DOMAINS: "off" }),
                ),
            ),
        ).toBe("unavailable");

        const opBindA = await requestPromotion(
            testDb.db,
            people.ann!,
            orgA,
            domA.id,
            { targetDeploymentId: depA.id, expectedGeneration: "0" },
            "key-bind-a",
            deps(),
        );
        expect(opBindA.generation).toBe("1");
        await settleNextPromotion(depA.hostname);

        // Simulate active TLS state before bound withdrawal finalizes
        await testDb.db
            .updateTable("app_alias")
            .set({ tls_status: "active", tls_error: "transient-notice" })
            .where("id", "=", domA.id)
            .execute();

        const withdrawA = await withdrawCustomDomain(
            testDb.db,
            people.ann!,
            orgA,
            domA.id,
            { expectedGeneration: "1" },
            "key-withdraw-a",
            deps(),
        );
        expect(withdrawA.mode).toBe("operation");
        if (withdrawA.mode === "operation") {
            expect(withdrawA.operation.generation).toBe("2");
        }
        await settleNextPromotion(null);

        const afterWithdrawA = await getCustomDomain(testDb.db, people.ann!, orgA, domA.id);
        expect(afterWithdrawA.state).toBe("withdrawn");
        expect(afterWithdrawA.committedGeneration).toBe("2");
        expect(afterWithdrawA.tlsStatus).toBe("none");
        expect(afterWithdrawA.tlsError).toBeNull();

        // Org B attaches the same hostname, gets a fresh TXT token, verifies -> generation floor is 2
        const domB = await createCustomDomain(
            testDb.db,
            people.bob!,
            orgB,
            appB.id,
            { hostname: "reclaim.customer.org" },
            deps(),
        );
        expect(domB.dns.txtRecordValue).not.toBe(domA.dns.txtRecordValue);
        txtStore.set(domB.dns.txtRecordName, [[domB.dns.txtRecordValue]]);
        const verifiedB = await verifyCustomDomain(testDb.db, people.bob!, orgB, domB.id, deps());
        expect(verifiedB.verified).toBe(true);
        expect(verifiedB.domain.reservedGeneration).toBe("2");

        // Org B's first promotion starts at generation 3 (> Org A's withdrawal generation 2)
        const opBindB = await requestPromotion(
            testDb.db,
            people.bob!,
            orgB,
            domB.id,
            { targetDeploymentId: depB.id, expectedGeneration: "2" },
            "key-bind-b",
            deps(),
        );
        expect(opBindB.generation).toBe("3");
        await settleNextPromotion(depB.hostname);
    });

    it("withdraws unbound and pending custom domains immediately and during app shutdown", async () => {
        const appA = await newApp(projA, "ann", orgA);
        const appB = await newApp(projB, "bob", orgB);

        // Generated alias on appA keeps permanent tombstone behavior
        const genAlias = await createAlias(
            testDb.db,
            people.ann!,
            orgA,
            appA.id,
            { slug: "prod" },
            deps(),
        );
        expect(genAlias.state).toBe("unbound");

        // Verified but unbound custom domain on appA
        const domVerified = await createCustomDomain(
            testDb.db,
            people.ann!,
            orgA,
            appA.id,
            { hostname: "shutdown-verified.customer.org" },
            deps(),
        );
        txtStore.set(domVerified.dns.txtRecordName, [[domVerified.dns.txtRecordValue]]);
        await verifyCustomDomain(testDb.db, people.ann!, orgA, domVerified.id, deps());

        // Pending custom domain on appA
        await createCustomDomain(
            testDb.db,
            people.ann!,
            orgA,
            appA.id,
            { hostname: "shutdown-pending.customer.org" },
            deps(),
        );

        // App shutdown withdraws both unbound/pending custom domains and deletes the app
        const shutdown = await requestAppShutdown(testDb.db, people.ann!, orgA, appA.id, deps());
        expect(shutdown.state).toBe("deleted");

        // Org B can now claim and verify shutdown-verified.customer.org without conflict
        const reclaimed = await createCustomDomain(
            testDb.db,
            people.bob!,
            orgB,
            appB.id,
            { hostname: "shutdown-verified.customer.org" },
            deps(),
        );
        txtStore.set(reclaimed.dns.txtRecordName, [[reclaimed.dns.txtRecordValue]]);
        const verified = await verifyCustomDomain(
            testDb.db,
            people.bob!,
            orgB,
            reclaimed.id,
            deps(),
        );
        expect(verified.verified).toBe(true);

        // Immediate withdrawal of unbound custom domain releases it too
        const immediate = await withdrawCustomDomain(
            testDb.db,
            people.bob!,
            orgB,
            reclaimed.id,
            undefined,
            undefined,
            deps(),
        );
        expect(immediate.mode).toBe("immediate");
        if (immediate.mode === "immediate") {
            expect(immediate.domain.state).toBe("withdrawn");
        }
    });
});
