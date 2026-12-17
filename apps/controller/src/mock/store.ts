import {
    apiKeySummarySchema,
    createAliasSchema,
    createApiKeySchema,
    createAppSchema,
    createDeploymentSchema,
    createProjectSchema,
    nameSchema,
    slugSchema,
    type OrganizationRoleName,
} from "@launchpad-kit/contracts";
import { z } from "zod";

const createOrganizationSchema = z.object({
    name: nameSchema,
    slug: slugSchema,
    ownerEmail: z.email(),
});
import { keySessionFreshness } from "../lib/api-keys";
import { MOCK_ACCOUNTS } from "../lib/mock-accounts";
import { canAssignRoleUi, canPerform, canRemoveMemberUi } from "../lib/permissions";

export class MockHttpError extends Error {
    constructor(
        public readonly status: number,
        public readonly code: string,
        public readonly title: string,
        public readonly detail?: string,
    ) {
        super(detail ?? title);
    }
}

export interface MockUser {
    id: string;
    name: string;
    email: string;
    password: string;
    role: "user" | "operator";
}

export interface MockSession {
    id: string;
    userId: string;
    createdAt: string;
}

export interface MockOrganization {
    id: string;
    name: string;
    slug: string;
    createdAt: string;
}

export interface MockMember {
    organizationId: string;
    userId: string;
    email: string;
    name: string;
    role: OrganizationRoleName;
}

export interface MockProject {
    id: string;
    organizationId: string;
    name: string;
    slug: string;
    createdAt: string;
}

export interface MockInvitation {
    id: string;
    organizationId: string;
    email: string;
    role: OrganizationRoleName;
    token: string;
    createdAt: string;
    expiresAt: string;
    acceptedAt: string | null;
    revokedAt: string | null;
}

export interface MockApiKey {
    id: string;
    organizationId: string;
    name: string;
    prefix: string;
    scopes: string[];
    projectIds: string[] | null;
    createdBy: string;
    createdAt: string;
    expiresAt: string;
    revokedAt: string | null;
    lastUsedAt: string | null;
}

export interface MockArtifact {
    id: string;
    organizationId: string;
    projectId: string;
    digest: string;
    sizeBytes: number;
    expandedBytes: number;
    entryCount: number;
    createdAt: string;
}

export interface MockApp {
    id: string;
    organizationId: string;
    projectId: string;
    slug: string;
    state: "active" | "shutting-down" | "deleted";
    createdAt: string;
}

export interface MockDeployment {
    id: string;
    organizationId: string;
    appId: string;
    appName: string;
    hostname: string;
    artifactId: string;
    spa: boolean;
    status: "queued" | "preparing" | "verifying" | "succeeded" | "failed" | "reconciliation-needed";
    desiredState: "active" | "deleting" | "deleted";
    failureCode: string | null;
    failureMessage: string | null;
    previewExpiresAt: string;
    createdAt: string;
    updatedAt: string;
    finishedAt: string | null;
}

export interface MockDeploymentEvent {
    id: string;
    deploymentId: string;
    seq: number;
    phase: string;
    level: "info" | "warn" | "error";
    message: string;
    createdAt: string;
}

export interface MockAlias {
    id: string;
    organizationId: string;
    appId: string;
    slug: string;
    hostname: string;
    state: "unbound" | "bound" | "binding" | "withdrawing" | "withdrawn";
    targetDeploymentId: string | null;
    reservedGeneration: string;
    committedGeneration: string;
    createdAt: string;
    updatedAt: string;
}

export interface MockPromotionOp {
    id: string;
    organizationId: string;
    appId: string;
    aliasId: string;
    action: "bind" | "withdraw";
    previousTargetDeploymentId: string | null;
    desiredTargetDeploymentId: string | null;
    generation: string;
    status: "queued" | "applying" | "verifying" | "succeeded" | "failed" | "reconciliation-needed";
    failureCode: string | null;
    failureMessage: string | null;
    createdAt: string;
    updatedAt: string;
    finishedAt: string | null;
}

const SESSION_STORAGE_KEY = "launchpad:mock:session:v1";

function newId(): string {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
    }
    return `mock-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
}

function randomSecret(): string {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let body = "";
    for (let i = 0; i < 42; i++) {
        body += alphabet[Math.floor(Math.random() * alphabet.length)];
    }
    return `lp_${body}`;
}

export class MockStore {
    readonly users: MockUser[] = [];
    readonly organizations: MockOrganization[] = [];
    readonly members: MockMember[] = [];
    readonly projects: MockProject[] = [];
    readonly invitations: MockInvitation[] = [];
    readonly apiKeys: MockApiKey[] = [];
    readonly artifacts: MockArtifact[] = [];
    readonly apps: MockApp[] = [];
    readonly deployments: MockDeployment[] = [];
    readonly events: MockDeploymentEvent[] = [];
    readonly aliases: MockAlias[] = [];
    readonly promotionOps: MockPromotionOp[] = [];
    private currentSession: MockSession | null = null;

    constructor() {
        this.seed();
        this.currentSession = this.loadPersistedSession();
    }

    private loadPersistedSession(): MockSession | null {
        try {
            if (typeof sessionStorage === "undefined") return null;
            const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw) as MockSession;
            if (this.users.some((u) => u.id === parsed.userId)) {
                return parsed;
            }
        } catch {
            // Ignore storage errors.
        }
        return null;
    }

    private persistSession(session: MockSession | null) {
        this.currentSession = session;
        try {
            if (typeof sessionStorage === "undefined") return;
            if (session) {
                sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
            } else {
                sessionStorage.removeItem(SESSION_STORAGE_KEY);
            }
        } catch {
            // Ignore storage errors.
        }
    }

    private seed() {
        const now = Date.now();
        const hour = 3_600_000;
        const day = 86_400_000;
        const iso = (offsetMs = 0) => new Date(now + offsetMs).toISOString();

        // Users
        const userIds = ["user-operator", "user-alex", "user-sam", "user-jordan"];
        MOCK_ACCOUNTS.forEach((acc, i) => {
            this.users.push({
                id: userIds[i]!,
                name: acc.name,
                email: acc.email,
                password: acc.password,
                role: acc.instanceRole,
            });
        });

        const [operator, alex, sam, jordan] = this.users as [
            MockUser,
            MockUser,
            MockUser,
            MockUser,
        ];

        // Organizations (operator has owner, deployer, viewer roles across the 3 orgs)
        this.organizations.push(
            { id: "org-acme", name: "Acme Cloud", slug: "acme-cloud", createdAt: iso(-90 * day) },
            {
                id: "org-northstar",
                name: "Northstar Labs",
                slug: "northstar-labs",
                createdAt: iso(-60 * day),
            },
            {
                id: "org-meridian",
                name: "Meridian Staging",
                slug: "meridian-staging",
                createdAt: iso(-30 * day),
            },
        );

        const addMem = (orgId: string, u: MockUser, role: OrganizationRoleName) =>
            this.members.push({
                organizationId: orgId,
                userId: u.id,
                email: u.email,
                name: u.name,
                role,
            });

        addMem("org-acme", operator, "owner");
        addMem("org-acme", alex, "admin");
        addMem("org-acme", sam, "deployer");
        addMem("org-acme", jordan, "viewer");

        addMem("org-northstar", alex, "owner");
        addMem("org-northstar", operator, "deployer");
        addMem("org-northstar", jordan, "viewer");

        addMem("org-meridian", sam, "owner");
        addMem("org-meridian", operator, "viewer");

        // Projects
        this.projects.push(
            {
                id: "proj-storefront",
                organizationId: "org-acme",
                name: "Web Storefront",
                slug: "web-storefront",
                createdAt: iso(-45 * day),
            },
            {
                id: "proj-docs",
                organizationId: "org-acme",
                name: "Docs Portal",
                slug: "docs-portal",
                createdAt: iso(-35 * day),
            },
            {
                id: "proj-tools",
                organizationId: "org-acme",
                name: "Internal Tools",
                slug: "internal-tools",
                createdAt: iso(-20 * day),
            },
            {
                id: "proj-telemetry",
                organizationId: "org-northstar",
                name: "Edge Telemetry",
                slug: "edge-telemetry",
                createdAt: iso(-25 * day),
            },
            {
                id: "proj-qa",
                organizationId: "org-meridian",
                name: "QA Sandbox",
                slug: "qa-sandbox",
                createdAt: iso(-10 * day),
            },
        );

        // Apps
        this.apps.push(
            {
                id: "app-shop",
                organizationId: "org-acme",
                projectId: "proj-storefront",
                slug: "shop-web",
                state: "active",
                createdAt: iso(-30 * day),
            },
            {
                id: "app-checkout",
                organizationId: "org-acme",
                projectId: "proj-storefront",
                slug: "checkout-preview",
                state: "active",
                createdAt: iso(-18 * day),
            },
            {
                id: "app-docs",
                organizationId: "org-acme",
                projectId: "proj-docs",
                slug: "developer-docs",
                state: "active",
                createdAt: iso(-28 * day),
            },
            {
                id: "app-pulse",
                organizationId: "org-northstar",
                projectId: "proj-telemetry",
                slug: "pulse-ui",
                state: "active",
                createdAt: iso(-15 * day),
            },
            {
                id: "app-qa",
                organizationId: "org-meridian",
                projectId: "proj-qa",
                slug: "qa-smoke",
                state: "active",
                createdAt: iso(-7 * day),
            },
        );

        // Artifacts
        this.artifacts.push(
            {
                id: "art-shop-v2",
                organizationId: "org-acme",
                projectId: "proj-storefront",
                digest: "b21e8d3f".padEnd(64, "0"),
                sizeBytes: 1_915_400,
                expandedBytes: 4_596_960,
                entryCount: 42,
                createdAt: iso(-2 * hour),
            },
            {
                id: "art-shop-v1",
                organizationId: "org-acme",
                projectId: "proj-storefront",
                digest: "a10f9c2e".padEnd(64, "0"),
                sizeBytes: 1_842_120,
                expandedBytes: 4_421_088,
                entryCount: 40,
                createdAt: iso(-26 * hour),
            },
            {
                id: "art-docs-v1",
                organizationId: "org-acme",
                projectId: "proj-docs",
                digest: "c32d7a4b".padEnd(64, "0"),
                sizeBytes: 940_210,
                expandedBytes: 2_256_504,
                entryCount: 64,
                createdAt: iso(-12 * hour),
            },
            {
                id: "art-pulse-v1",
                organizationId: "org-northstar",
                projectId: "proj-telemetry",
                digest: "d43c6b5a".padEnd(64, "0"),
                sizeBytes: 612_880,
                expandedBytes: 1_470_912,
                entryCount: 28,
                createdAt: iso(-10 * 60_000),
            },
            {
                id: "art-qa-v1",
                organizationId: "org-meridian",
                projectId: "proj-qa",
                digest: "e54b5a69".padEnd(64, "0"),
                sizeBytes: 428_000,
                expandedBytes: 1_027_200,
                entryCount: 19,
                createdAt: iso(-4 * hour),
            },
        );

        // Deployments + Events
        const addDep = (
            dep: MockDeployment,
            evs: Array<{ phase: string; level: "info" | "warn" | "error"; message: string }>,
        ) => {
            this.deployments.push(dep);
            evs.forEach((ev, idx) => {
                this.events.push({
                    id: `${dep.id}-ev-${idx + 1}`,
                    deploymentId: dep.id,
                    seq: idx + 1,
                    phase: ev.phase,
                    level: ev.level,
                    message: ev.message,
                    createdAt: new Date(
                        new Date(dep.createdAt).getTime() + (idx + 1) * 10_000,
                    ).toISOString(),
                });
            });
        };

        addDep(
            {
                id: "dep-shop-live",
                organizationId: "org-acme",
                appId: "app-shop",
                appName: "lp-shop000002",
                hostname: "shop-web-000002.launchpad-apps.test",
                artifactId: "art-shop-v2",
                spa: true,
                status: "succeeded",
                desiredState: "active",
                failureCode: null,
                failureMessage: null,
                previewExpiresAt: iso(14 * day),
                createdAt: iso(-2 * hour),
                updatedAt: iso(-2 * hour + 45_000),
                finishedAt: iso(-2 * hour + 45_000),
            },
            [
                {
                    phase: "prepare",
                    level: "info",
                    message: "Validated archive b21e8d3f (42 entries).",
                },
                {
                    phase: "publish",
                    level: "info",
                    message: "Published static bundle to blob store and router manifest.",
                },
                {
                    phase: "verify",
                    level: "info",
                    message: "HTTP 200 health probe succeeded in 38ms.",
                },
            ],
        );

        addDep(
            {
                id: "dep-shop-prev",
                organizationId: "org-acme",
                appId: "app-shop",
                appName: "lp-shop000001",
                hostname: "shop-web-000001.launchpad-apps.test",
                artifactId: "art-shop-v1",
                spa: true,
                status: "succeeded",
                desiredState: "active",
                failureCode: null,
                failureMessage: null,
                previewExpiresAt: iso(6 * day),
                createdAt: iso(-26 * hour),
                updatedAt: iso(-26 * hour + 42_000),
                finishedAt: iso(-26 * hour + 42_000),
            },
            [
                { phase: "prepare", level: "info", message: "Validated archive a10f9c2e." },
                { phase: "publish", level: "info", message: "Published static bundle." },
                {
                    phase: "verify",
                    level: "info",
                    message: "HTTP 200 health probe succeeded in 44ms.",
                },
            ],
        );

        addDep(
            {
                id: "dep-checkout-fail",
                organizationId: "org-acme",
                appId: "app-checkout",
                appName: "lp-chk0000001",
                hostname: "checkout-preview-000001.launchpad-apps.test",
                artifactId: "art-shop-v2",
                spa: false,
                status: "failed",
                desiredState: "active",
                failureCode: "verify-timeout",
                failureMessage: "Health check timed out after 15s waiting for /healthz.",
                previewExpiresAt: iso(3 * day),
                createdAt: iso(-5 * hour),
                updatedAt: iso(-5 * hour + 30_000),
                finishedAt: iso(-5 * hour + 30_000),
            },
            [
                { phase: "prepare", level: "info", message: "Prepared container runtime spec." },
                {
                    phase: "verify",
                    level: "warn",
                    message: "Probe attempt 1 failed with connection refused.",
                },
                {
                    phase: "verify",
                    level: "error",
                    message: "Health check timed out after 15s waiting for /healthz.",
                },
            ],
        );

        addDep(
            {
                id: "dep-checkout-reconcile",
                organizationId: "org-acme",
                appId: "app-checkout",
                appName: "lp-chk0000002",
                hostname: "checkout-preview-000002.launchpad-apps.test",
                artifactId: "art-shop-v1",
                spa: false,
                status: "reconciliation-needed",
                desiredState: "active",
                failureCode: "lease-expired",
                failureMessage:
                    "Worker lease lapsed during publish; awaiting operator reconciliation.",
                previewExpiresAt: iso(7 * day),
                createdAt: iso(-30 * 60_000),
                updatedAt: iso(-25 * 60_000),
                finishedAt: null,
            },
            [
                { phase: "prepare", level: "info", message: "Prepared static + workerd units." },
                {
                    phase: "publish",
                    level: "warn",
                    message: "Worker lease expired before publish ack.",
                },
            ],
        );

        addDep(
            {
                id: "dep-docs-live",
                organizationId: "org-acme",
                appId: "app-docs",
                appName: "lp-docs000001",
                hostname: "developer-docs-000001.launchpad-apps.test",
                artifactId: "art-docs-v1",
                spa: false,
                status: "succeeded",
                desiredState: "active",
                failureCode: null,
                failureMessage: null,
                previewExpiresAt: iso(30 * day),
                createdAt: iso(-12 * hour),
                updatedAt: iso(-12 * hour + 35_000),
                finishedAt: iso(-12 * hour + 35_000),
            },
            [
                { phase: "prepare", level: "info", message: "Validated docs archive." },
                { phase: "publish", level: "info", message: "Published static docs site." },
                {
                    phase: "verify",
                    level: "info",
                    message: "Verified index.html and search index.",
                },
            ],
        );

        addDep(
            {
                id: "dep-pulse-queued",
                organizationId: "org-northstar",
                appId: "app-pulse",
                appName: "lp-puls000001",
                hostname: "pulse-ui-000001.launchpad-apps.test",
                artifactId: "art-pulse-v1",
                spa: true,
                status: "queued",
                desiredState: "active",
                failureCode: null,
                failureMessage: null,
                previewExpiresAt: iso(7 * day),
                createdAt: iso(-5 * 60_000),
                updatedAt: iso(-5 * 60_000),
                finishedAt: null,
            },
            [
                {
                    phase: "queue",
                    level: "info",
                    message: "Queued for next available deployment worker.",
                },
            ],
        );

        addDep(
            {
                id: "dep-qa-live",
                organizationId: "org-meridian",
                appId: "app-qa",
                appName: "lp-qasm000001",
                hostname: "qa-smoke-000001.launchpad-apps.test",
                artifactId: "art-qa-v1",
                spa: true,
                status: "succeeded",
                desiredState: "active",
                failureCode: null,
                failureMessage: null,
                previewExpiresAt: iso(7 * day),
                createdAt: iso(-4 * hour),
                updatedAt: iso(-4 * hour + 20_000),
                finishedAt: iso(-4 * hour + 20_000),
            },
            [
                { phase: "prepare", level: "info", message: "Prepared QA static bundle." },
                { phase: "verify", level: "info", message: "Smoke check passed." },
            ],
        );

        // Aliases & promotion ops
        this.aliases.push(
            {
                id: "alias-shop-prod",
                organizationId: "org-acme",
                appId: "app-shop",
                slug: "shop",
                hostname: "shop.launchpad-apps.test",
                state: "bound",
                targetDeploymentId: "dep-shop-live",
                reservedGeneration: "1",
                committedGeneration: "1",
                createdAt: iso(-14 * day),
                updatedAt: iso(-hour),
            },
            {
                id: "alias-shop-beta",
                organizationId: "org-acme",
                appId: "app-shop",
                slug: "shop-beta",
                hostname: "shop-beta.launchpad-apps.test",
                state: "unbound",
                targetDeploymentId: null,
                reservedGeneration: "0",
                committedGeneration: "0",
                createdAt: iso(-5 * day),
                updatedAt: iso(-5 * day),
            },
            {
                id: "alias-docs-prod",
                organizationId: "org-acme",
                appId: "app-docs",
                slug: "docs",
                hostname: "docs.launchpad-apps.test",
                state: "bound",
                targetDeploymentId: "dep-docs-live",
                reservedGeneration: "1",
                committedGeneration: "1",
                createdAt: iso(-20 * day),
                updatedAt: iso(-10 * hour),
            },
        );

        this.promotionOps.push({
            id: "op-shop-bind-1",
            organizationId: "org-acme",
            appId: "app-shop",
            aliasId: "alias-shop-prod",
            action: "bind",
            previousTargetDeploymentId: null,
            desiredTargetDeploymentId: "dep-shop-live",
            generation: "1",
            status: "succeeded",
            failureCode: null,
            failureMessage: null,
            createdAt: iso(-hour - 15_000),
            updatedAt: iso(-hour),
            finishedAt: iso(-hour),
        });

        // API keys
        this.apiKeys.push(
            {
                id: "key-ci-storefront",
                organizationId: "org-acme",
                name: "GitHub Actions · Storefront",
                prefix: "lp_ghAct1",
                scopes: ["project:read", "app:deploy", "app:promote"],
                projectIds: ["proj-storefront"],
                createdBy: operator.id,
                createdAt: iso(-12 * day),
                expiresAt: iso(78 * day),
                revokedAt: null,
                lastUsedAt: iso(-2 * hour),
            },
            {
                id: "key-legacy-bot",
                organizationId: "org-acme",
                name: "Legacy Release Bot",
                prefix: "lp_legcy9",
                scopes: ["project:read", "app:deploy"],
                projectIds: ["proj-tools"],
                createdBy: operator.id,
                createdAt: iso(-40 * day),
                expiresAt: iso(20 * day),
                revokedAt: iso(-3 * day),
                lastUsedAt: iso(-10 * day),
            },
        );

        // Pending invitation
        this.invitations.push({
            id: "inv-new-eng",
            organizationId: "org-acme",
            email: "new-engineer@acme.example",
            role: "deployer",
            token: "mock-invite-token-acme",
            createdAt: iso(-day),
            expiresAt: iso(6 * day),
            acceptedAt: null,
            revokedAt: null,
        });
    }

    // ---- Auth / Session ----

    getSession(): { session: MockSession; user: MockUser } | null {
        if (!this.currentSession) return null;
        const user = this.users.find((u) => u.id === this.currentSession!.userId);
        if (!user) return null;
        return { session: this.currentSession, user };
    }

    signIn(email: string, password: string): { session: MockSession; user: MockUser } {
        const normalized = email.trim().toLowerCase();
        const user = this.users.find(
            (u) => u.email.toLowerCase() === normalized && u.password === password,
        );
        if (!user) {
            throw new MockHttpError(401, "invalid-credentials", "Invalid email or password.");
        }
        const session: MockSession = {
            id: newId(),
            userId: user.id,
            createdAt: new Date().toISOString(),
        };
        this.persistSession(session);
        return { session, user };
    }

    signOut(): void {
        this.persistSession(null);
    }

    requireSession(): { session: MockSession; user: MockUser } {
        const active = this.getSession();
        if (!active) {
            throw new MockHttpError(401, "unauthenticated", "Sign in required.");
        }
        return active;
    }

    requireMember(orgId: string, action: Parameters<typeof canPerform>[1]) {
        const { user, session } = this.requireSession();
        const org = this.organizations.find((o) => o.id === orgId);
        const member = this.members.find((m) => m.organizationId === orgId && m.userId === user.id);
        if (!org || !member) {
            throw new MockHttpError(404, "not-found", "Organization not found.");
        }
        if (!canPerform(member.role, action)) {
            throw new MockHttpError(403, "forbidden", "You do not have permission to do that.");
        }
        return { user, session, org, member };
    }

    // ---- Queries & Mutations ----

    listMyOrganizations() {
        const { user } = this.requireSession();
        return this.members
            .filter((m) => m.userId === user.id)
            .map((m) => {
                const org = this.organizations.find((o) => o.id === m.organizationId)!;
                return { id: org.id, name: org.name, slug: org.slug, role: m.role };
            });
    }

    createOrganization(input: unknown) {
        const { user } = this.requireSession();
        if (user.role !== "operator") {
            throw new MockHttpError(403, "forbidden", "Only the instance operator may do that.");
        }
        const parsed = createOrganizationSchema.safeParse(input);
        if (!parsed.success) {
            throw new MockHttpError(
                400,
                "invalid",
                "Invalid organization input.",
                parsed.error.issues[0]?.message,
            );
        }
        if (this.organizations.some((o) => o.slug === parsed.data.slug)) {
            throw new MockHttpError(
                409,
                "conflict",
                "An organization with that slug already exists.",
            );
        }
        const owner = this.users.find(
            (u) => u.email.toLowerCase() === parsed.data.ownerEmail.toLowerCase(),
        );
        if (!owner) {
            throw new MockHttpError(404, "not-found", "Owner account not found.");
        }
        const org: MockOrganization = {
            id: newId(),
            name: parsed.data.name,
            slug: parsed.data.slug,
            createdAt: new Date().toISOString(),
        };
        this.organizations.push(org);
        this.members.push({
            organizationId: org.id,
            userId: owner.id,
            email: owner.email,
            name: owner.name,
            role: "owner",
        });
        return org;
    }

    getOperatorStatus() {
        const { user } = this.requireSession();
        if (user.role !== "operator") {
            throw new MockHttpError(403, "forbidden", "Only the instance operator may read this.");
        }
        const now = Date.now();
        const bytes = this.artifacts.reduce((sum, a) => sum + a.sizeBytes, 0);
        const inFlight = this.deployments.filter((d) => d.status === "queued").length;
        return {
            generatedAt: new Date(now).toISOString(),
            dependencies: { database: "ok" as const },
            artifacts: { stored: this.artifacts.length, bytes },
            workers: {
                state: "ok" as const,
                items: [
                    {
                        name: "worker-eu-west-1a",
                        state: "ok" as const,
                        lastSeenSecondsAgo: 8,
                        runStartedAt: new Date(now - 18 * 3_600_000).toISOString(),
                    },
                    {
                        name: "worker-us-east-1b",
                        state: "ok" as const,
                        lastSeenSecondsAgo: 12,
                        runStartedAt: new Date(now - 72 * 3_600_000).toISOString(),
                    },
                ],
            },
            leases: { inFlight, expiring: 0, expired: 0 },
            warnings: [],
        };
    }

    getOrganizationContext(orgId: string) {
        const { user, session, org, member } = this.requireMember(orgId, "organization:read");
        const freshness = keySessionFreshness(new Date(session.createdAt).getTime(), Date.now());
        return {
            organization: { id: org.id, name: org.name, slug: org.slug, role: member.role },
            organizations: this.listMyOrganizations(),
            you: user.id,
            instanceRole: user.role,
            sessionFresh: freshness.fresh,
            sessionFreshForMs: freshness.remainingMs,
            features: {
                invitations: true,
                deployments: true,
                aliases: true,
                docs: false,
            },
            can: {
                createProject: canPerform(member.role, "project:create"),
                manageMembers: canPerform(member.role, "member:manage"),
                manageApiKeys: canPerform(member.role, "apikey:manage"),
                deploy: canPerform(member.role, "app:deploy"),
                promote: canPerform(member.role, "app:promote"),
                manageAliases: canPerform(member.role, "app:alias:manage"),
                deleteDeployment: canPerform(member.role, "app:delete"),
                shutdownApp: canPerform(member.role, "app:shutdown"),
                requestReconciliation: canPerform(member.role, "app:request-reconciliation"),
            },
        };
    }

    getOrganizationView(orgId: string) {
        const { user, session, org, member } = this.requireMember(orgId, "organization:read");
        const freshness = keySessionFreshness(new Date(session.createdAt).getTime(), Date.now());
        const projects = this.projects.filter((p) => p.organizationId === orgId);
        const members = this.members
            .filter((m) => m.organizationId === orgId)
            .map(({ userId, email, name, role }) => ({ userId, email, name, role }));
        const apps = this.apps.filter((a) => a.organizationId === orgId && a.state !== "deleted");
        const canManage = canPerform(member.role, "member:manage");
        const apiKeys = canPerform(member.role, "apikey:manage") ? this.listApiKeys(orgId) : null;
        const invitations = canManage
            ? this.invitations
                  .filter(
                      (i) =>
                          i.organizationId === orgId &&
                          i.acceptedAt === null &&
                          i.revokedAt === null,
                  )
                  .map(({ id, email, role, createdAt, expiresAt }) => ({
                      id,
                      email,
                      role,
                      createdAt,
                      expiresAt,
                  }))
            : null;
        return {
            apiKeys,
            keySessionFreshForMs: freshness.remainingMs,
            keySessionFresh: freshness.fresh,
            invitations,
            organization: { id: org.id, name: org.name, slug: org.slug, role: member.role },
            projects,
            apps,
            members,
            can: {
                createProject: canPerform(member.role, "project:create"),
                manageMembers: canManage,
                manageApiKeys: canPerform(member.role, "apikey:manage"),
            },
            you: user.id,
        };
    }

    createProject(orgId: string, input: unknown) {
        this.requireMember(orgId, "project:create");
        const parsed = createProjectSchema.safeParse(input);
        if (!parsed.success) {
            throw new MockHttpError(
                400,
                "invalid",
                "Invalid project input.",
                parsed.error.issues[0]?.message,
            );
        }
        if (this.projects.some((p) => p.organizationId === orgId && p.slug === parsed.data.slug)) {
            throw new MockHttpError(409, "conflict", "A project with that slug already exists.");
        }
        const project: MockProject = {
            id: newId(),
            organizationId: orgId,
            name: parsed.data.name,
            slug: parsed.data.slug,
            createdAt: new Date().toISOString(),
        };
        this.projects.push(project);
        return project;
    }

    addMember(orgId: string, input: { email?: string; role?: OrganizationRoleName }) {
        const { member: actor } = this.requireMember(orgId, "member:manage");
        const email = (input.email ?? "").trim().toLowerCase();
        const role = input.role;
        if (!email || !role || !canAssignRoleUi(actor.role, role)) {
            throw new MockHttpError(403, "forbidden", "You cannot assign that role.");
        }
        const target = this.users.find((u) => u.email.toLowerCase() === email);
        if (!target) {
            throw new MockHttpError(
                404,
                "not-found",
                "No user exists with that email. Use Send invitation instead.",
            );
        }
        const existing = this.members.find(
            (m) => m.organizationId === orgId && m.userId === target.id,
        );
        if (existing) {
            existing.role = role;
            return existing;
        }
        const added: MockMember = {
            organizationId: orgId,
            userId: target.id,
            email: target.email,
            name: target.name,
            role,
        };
        this.members.push(added);
        return added;
    }

    removeMember(orgId: string, targetUserId: string) {
        const { user, member: actor } = this.requireMember(orgId, "organization:read");
        const idx = this.members.findIndex(
            (m) => m.organizationId === orgId && m.userId === targetUserId,
        );
        if (idx === -1) {
            throw new MockHttpError(404, "not-found", "Member not found.");
        }
        const target = this.members[idx]!;
        const ownerCount = this.members.filter(
            (m) => m.organizationId === orgId && m.role === "owner",
        ).length;
        if (
            !canRemoveMemberUi({
                actorRole: actor.role,
                targetRole: target.role,
                isSelf: user.id === targetUserId,
                ownerCount,
            })
        ) {
            throw new MockHttpError(403, "forbidden", "Cannot remove this member.");
        }
        this.members.splice(idx, 1);
    }

    createInvitation(orgId: string, input: { email?: string; role?: OrganizationRoleName }) {
        const { member: actor } = this.requireMember(orgId, "member:manage");
        const email = (input.email ?? "").trim().toLowerCase();
        const role = input.role;
        if (!email || !role || !canAssignRoleUi(actor.role, role)) {
            throw new MockHttpError(403, "forbidden", "You cannot invite that role.");
        }
        const inv: MockInvitation = {
            id: newId(),
            organizationId: orgId,
            email,
            role,
            token: `mock-invite-${newId().slice(0, 8)}`,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
            acceptedAt: null,
            revokedAt: null,
        };
        this.invitations.push(inv);
        return inv;
    }

    revokeInvitation(orgId: string, invitationId: string) {
        this.requireMember(orgId, "member:manage");
        const inv = this.invitations.find(
            (i) => i.organizationId === orgId && i.id === invitationId,
        );
        if (!inv) {
            throw new MockHttpError(404, "not-found", "Invitation not found.");
        }
        inv.revokedAt = new Date().toISOString();
    }

    previewInvitation(token: string) {
        const inv = this.invitations.find(
            (i) => i.token === token && i.acceptedAt === null && i.revokedAt === null,
        );
        if (!inv) return null;
        const org = this.organizations.find((o) => o.id === inv.organizationId);
        if (!org) return null;
        const active = this.getSession();
        return {
            signedIn: Boolean(active),
            organizationName: org.name,
            role: inv.role,
            email: inv.email,
            accountExists: this.users.some(
                (u) => u.email.toLowerCase() === inv.email.toLowerCase(),
            ),
            signedInAsInvitee: active?.user.email.toLowerCase() === inv.email.toLowerCase(),
        };
    }

    listApiKeys(orgId: string) {
        this.requireMember(orgId, "apikey:manage");
        const now = Date.now();
        return this.apiKeys
            .filter((k) => k.organizationId === orgId)
            .map((k) =>
                apiKeySummarySchema.parse({
                    id: k.id,
                    name: k.name,
                    prefix: k.prefix,
                    scopes: k.scopes,
                    projectIds: k.projectIds,
                    createdBy: k.createdBy,
                    createdAt: k.createdAt,
                    expiresAt: k.expiresAt,
                    revokedAt: k.revokedAt,
                    lastUsedAt: k.lastUsedAt,
                    status: k.revokedAt
                        ? "revoked"
                        : new Date(k.expiresAt).getTime() <= now
                          ? "expired"
                          : "active",
                }),
            );
    }

    createApiKey(orgId: string, input: unknown) {
        const { user, session } = this.requireMember(orgId, "apikey:manage");
        const freshness = keySessionFreshness(new Date(session.createdAt).getTime(), Date.now());
        if (!freshness.fresh) {
            throw new MockHttpError(403, "session-stale", "Sign in again to issue an API key.");
        }
        const parsed = createApiKeySchema.safeParse(input);
        if (!parsed.success) {
            throw new MockHttpError(
                400,
                "invalid",
                "Invalid API key input.",
                parsed.error.issues[0]?.message,
            );
        }
        const secret = randomSecret();
        const key: MockApiKey = {
            id: newId(),
            organizationId: orgId,
            name: parsed.data.name,
            prefix: secret.slice(0, 9),
            scopes: [...parsed.data.scopes],
            projectIds: parsed.data.projectIds ? [...parsed.data.projectIds] : null,
            createdBy: user.id,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + parsed.data.expiresInDays * 86_400_000).toISOString(),
            revokedAt: null,
            lastUsedAt: null,
        };
        this.apiKeys.unshift(key);
        return {
            id: key.id,
            name: key.name,
            prefix: key.prefix,
            scopes: key.scopes,
            projectIds: key.projectIds,
            createdBy: key.createdBy,
            createdAt: key.createdAt,
            expiresAt: key.expiresAt,
            secret,
        };
    }

    revokeApiKey(orgId: string, keyId: string) {
        this.requireMember(orgId, "apikey:manage");
        const key = this.apiKeys.find((k) => k.organizationId === orgId && k.id === keyId);
        if (!key) {
            throw new MockHttpError(404, "not-found", "API key not found.");
        }
        key.revokedAt = new Date().toISOString();
    }

    uploadArtifact(orgId: string, projectId: string, sizeBytes: number) {
        this.requireMember(orgId, "app:deploy");
        const art: MockArtifact = {
            id: newId(),
            organizationId: orgId,
            projectId,
            digest: newId().replace(/-/g, "").padEnd(64, "0").slice(0, 64),
            sizeBytes: Math.max(1024, sizeBytes),
            expandedBytes: Math.max(2048, sizeBytes * 2),
            entryCount: 16,
            createdAt: new Date().toISOString(),
        };
        this.artifacts.unshift(art);
        return art;
    }

    createApp(orgId: string, projectId: string, input: unknown) {
        this.requireMember(orgId, "app:deploy");
        const parsed = createAppSchema.safeParse(input);
        if (!parsed.success) {
            throw new MockHttpError(
                400,
                "invalid",
                "Invalid app input.",
                parsed.error.issues[0]?.message,
            );
        }
        if (
            this.apps.some(
                (a) =>
                    a.organizationId === orgId &&
                    a.slug === parsed.data.slug &&
                    a.state !== "deleted",
            )
        ) {
            throw new MockHttpError(409, "conflict", "An app with that slug already exists.");
        }
        const app: MockApp = {
            id: newId(),
            organizationId: orgId,
            projectId,
            slug: parsed.data.slug,
            state: "active",
            createdAt: new Date().toISOString(),
        };
        this.apps.unshift(app);
        return app;
    }

    listApps(orgId: string) {
        this.requireMember(orgId, "app:read");
        return this.apps.filter((a) => a.organizationId === orgId && a.state !== "deleted");
    }

    listDeployments(orgId: string, appId: string) {
        this.requireMember(orgId, "app:read");
        return this.deployments.filter(
            (d) => d.organizationId === orgId && d.appId === appId && d.desiredState !== "deleted",
        );
    }

    createDeployment(orgId: string, appId: string, input: unknown) {
        this.requireMember(orgId, "app:deploy");
        const app = this.apps.find((a) => a.organizationId === orgId && a.id === appId);
        if (!app) {
            throw new MockHttpError(404, "not-found", "App not found.");
        }
        const parsed = createDeploymentSchema.safeParse(input);
        if (!parsed.success) {
            throw new MockHttpError(
                400,
                "invalid",
                "Invalid deployment input.",
                parsed.error.issues[0]?.message,
            );
        }
        const id = newId();
        const short = id.replace(/-/g, "").slice(0, 10);
        const nowIso = new Date().toISOString();
        const dep: MockDeployment = {
            id,
            organizationId: orgId,
            appId,
            appName: `lp-${short}`,
            hostname: `${app.slug}-${short.slice(0, 8)}.launchpad-apps.test`,
            artifactId: parsed.data.artifactId ?? "art-mock-unit",
            spa: parsed.data.spa ?? false,
            status: "succeeded",
            desiredState: "active",
            failureCode: null,
            failureMessage: null,
            previewExpiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
            createdAt: nowIso,
            updatedAt: nowIso,
            finishedAt: nowIso,
        };
        this.deployments.unshift(dep);
        this.events.push(
            {
                id: `${id}-ev-1`,
                deploymentId: id,
                seq: 1,
                phase: "prepare",
                level: "info",
                message: "Validated deployment input in mock mode.",
                createdAt: nowIso,
            },
            {
                id: `${id}-ev-2`,
                deploymentId: id,
                seq: 2,
                phase: "verify",
                level: "info",
                message: `Mock deployment ready at https://${dep.hostname}.`,
                createdAt: nowIso,
            },
        );
        return dep;
    }

    deleteDeployment(orgId: string, appId: string, depId: string) {
        this.requireMember(orgId, "app:delete");
        const dep = this.deployments.find(
            (d) => d.organizationId === orgId && d.appId === appId && d.id === depId,
        );
        if (!dep) {
            throw new MockHttpError(404, "not-found", "Deployment not found.");
        }
        const pinned = this.aliases.some(
            (a) => a.appId === appId && a.targetDeploymentId === depId && a.state === "bound",
        );
        if (pinned) {
            throw new MockHttpError(
                409,
                "conflict",
                "Deployment is pinned by a bound alias. Withdraw the alias first.",
            );
        }
        dep.desiredState = "deleted";
        return { id: newId(), deploymentId: depId, status: "succeeded" };
    }

    listDeploymentEvents(orgId: string, depId: string) {
        this.requireMember(orgId, "app:read");
        return this.events.filter((e) => e.deploymentId === depId);
    }

    listAliases(orgId: string, appId: string) {
        this.requireMember(orgId, "app:read");
        return this.aliases.filter((a) => a.organizationId === orgId && a.appId === appId);
    }

    createAlias(orgId: string, appId: string, input: unknown) {
        this.requireMember(orgId, "app:alias:manage");
        const parsed = createAliasSchema.safeParse(input);
        if (!parsed.success) {
            throw new MockHttpError(
                400,
                "invalid",
                "Invalid alias input.",
                parsed.error.issues[0]?.message,
            );
        }
        const hostname = `${parsed.data.slug}.launchpad-apps.test`;
        if (this.aliases.some((a) => a.hostname === hostname)) {
            throw new MockHttpError(409, "conflict", "An alias with that slug already exists.");
        }
        const nowIso = new Date().toISOString();
        const alias: MockAlias = {
            id: newId(),
            organizationId: orgId,
            appId,
            slug: parsed.data.slug,
            hostname,
            state: "unbound",
            targetDeploymentId: null,
            reservedGeneration: "0",
            committedGeneration: "0",
            createdAt: nowIso,
            updatedAt: nowIso,
        };
        this.aliases.unshift(alias);
        return alias;
    }

    promoteAlias(orgId: string, appId: string, aliasId: string, deploymentId: string) {
        this.requireMember(orgId, "app:promote");
        const alias = this.aliases.find(
            (a) => a.organizationId === orgId && a.appId === appId && a.id === aliasId,
        );
        if (!alias) {
            throw new MockHttpError(404, "not-found", "Alias not found.");
        }
        const nowIso = new Date().toISOString();
        const nextGen = String(Number(alias.committedGeneration) + 1);
        const prev = alias.targetDeploymentId;
        alias.state = "bound";
        alias.targetDeploymentId = deploymentId;
        alias.reservedGeneration = nextGen;
        alias.committedGeneration = nextGen;
        alias.updatedAt = nowIso;
        const op: MockPromotionOp = {
            id: newId(),
            organizationId: orgId,
            appId,
            aliasId,
            action: "bind",
            previousTargetDeploymentId: prev,
            desiredTargetDeploymentId: deploymentId,
            generation: nextGen,
            status: "succeeded",
            failureCode: null,
            failureMessage: null,
            createdAt: nowIso,
            updatedAt: nowIso,
            finishedAt: nowIso,
        };
        this.promotionOps.unshift(op);
        return op;
    }

    withdrawAlias(orgId: string, appId: string, aliasId: string) {
        this.requireMember(orgId, "app:alias:manage");
        const alias = this.aliases.find(
            (a) => a.organizationId === orgId && a.appId === appId && a.id === aliasId,
        );
        if (!alias) {
            throw new MockHttpError(404, "not-found", "Alias not found.");
        }
        const nowIso = new Date().toISOString();
        const nextGen = String(Number(alias.committedGeneration) + 1);
        const prev = alias.targetDeploymentId;
        alias.state = "withdrawn";
        alias.targetDeploymentId = null;
        alias.reservedGeneration = nextGen;
        alias.committedGeneration = nextGen;
        alias.updatedAt = nowIso;
        const op: MockPromotionOp = {
            id: newId(),
            organizationId: orgId,
            appId,
            aliasId,
            action: "withdraw",
            previousTargetDeploymentId: prev,
            desiredTargetDeploymentId: null,
            generation: nextGen,
            status: "succeeded",
            failureCode: null,
            failureMessage: null,
            createdAt: nowIso,
            updatedAt: nowIso,
            finishedAt: nowIso,
        };
        this.promotionOps.unshift(op);
        return op;
    }

    listAliasOperations(orgId: string, aliasId: string) {
        this.requireMember(orgId, "app:read");
        return this.promotionOps.filter(
            (op) => op.organizationId === orgId && op.aliasId === aliasId,
        );
    }

    shutdownApp(orgId: string, appId: string) {
        this.requireMember(orgId, "app:shutdown");
        const app = this.apps.find((a) => a.organizationId === orgId && a.id === appId);
        if (!app) {
            throw new MockHttpError(404, "not-found", "App not found.");
        }
        app.state = "deleted";
        return {
            appId,
            state: "deleted" as const,
            withdrawnAliases: 0,
            deletedDeployments: 0,
        };
    }

    requestReconciliation(orgId: string, appId: string) {
        this.requireMember(orgId, "app:request-reconciliation");
        return { id: newId(), appId, status: "recorded" };
    }
}

let sharedStore: MockStore | undefined;

export function getMockStore(): MockStore {
    sharedStore ??= new MockStore();
    return sharedStore;
}
