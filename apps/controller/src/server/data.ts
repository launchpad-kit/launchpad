import { apiKeySummarySchema, type InstanceRoleName } from "@launchpad-kit/contracts";
import { z } from "zod";
import { keySessionFreshness } from "../lib/api-keys";

const orgIdSchema = z.string().min(1).max(64);
const previewTokenSchema = z.string().max(200);

function toInstanceRole(role: string | undefined): InstanceRoleName {
    if (role === "operator" || role === "support") {
        return role;
    }
    return "user";
}

async function guarded<T>(run: () => Promise<T>): Promise<T> {
    const { withDatabaseProblems } = await import("./database-problem");
    return withDatabaseProblems(run);
}

async function principal() {
    const { getReadyRuntime } = await import("./runtime");
    const runtime = await getReadyRuntime();
    const { readSession } = await import("./auth-session");
    const session = await readSession(runtime.auth);
    if (!session) {
        throw new Error("unauthenticated");
    }
    const user = session.user as { role?: string; disabledAt?: Date | string | null };
    if (user.disabledAt != null) {
        throw new Error("unauthenticated");
    }
    return {
        runtime,
        sessionCreatedAt: session.session.createdAt,
        who: {
            userId: session.user.id,
            instanceRole: toInstanceRole(user.role),
        },
    };
}

export async function listOrganizationsFn() {
    "use server";
    return guarded(async () => {
        const { listMyOrganizations } = await import("@launchpad-kit/services");
        const { runtime, who } = await principal();
        return listMyOrganizations(runtime.db, who);
    });
}

export async function getOperatorStatusFn() {
    "use server";
    return guarded(async () => {
        const { DEFAULT_HEARTBEAT, getStatus, parseHeartbeatConfig } =
            await import("@launchpad-kit/services");
        const { runtime, who } = await principal();
        return getStatus(runtime.db, who, {
            deploymentsEnabled: runtime.deployments.settings.enabled,
            thresholds: parseHeartbeatConfig(process.env, "controller") ?? DEFAULT_HEARTBEAT,
        });
    });
}

export async function getOrganizationContextFn(orgIdInput: string) {
    "use server";
    const orgId = orgIdSchema.parse(orgIdInput);
    return guarded(async () => {
        const services = await import("@launchpad-kit/services");
        const { runtime, who, sessionCreatedAt } = await principal();
        const organization = await services.getOrganization(runtime.db, who, orgId);
        const organizations = await services.listMyOrganizations(runtime.db, who);
        const freshness = keySessionFreshness(new Date(sessionCreatedAt).getTime(), Date.now());
        return {
            organization,
            organizations,
            you: who.userId,
            instanceRole: who.instanceRole,
            sessionFresh: freshness.fresh,
            sessionFreshForMs: freshness.remainingMs,
            features: {
                invitations: runtime.features.invitations,
                deployments: runtime.deployments.settings.enabled,
                aliases: runtime.aliases.enabled,
                docs: runtime.features.docs,
            },
            can: {
                createProject: services.can(organization.role, "project:create"),
                manageMembers: services.can(organization.role, "member:manage"),
                manageApiKeys: services.can(organization.role, "apikey:manage"),
                deploy: services.can(organization.role, "app:deploy"),
                promote: services.can(organization.role, "app:promote"),
                manageAliases: services.can(organization.role, "app:alias:manage"),
                deleteDeployment: services.can(organization.role, "app:delete"),
                shutdownApp: services.can(organization.role, "app:shutdown"),
                requestReconciliation: services.can(
                    organization.role,
                    "app:request-reconciliation",
                ),
            },
        };
    });
}

export async function getOrganizationViewFn(orgIdInput: string) {
    "use server";
    const orgId = orgIdSchema.parse(orgIdInput);
    return guarded(async () => {
        const services = await import("@launchpad-kit/services");
        const { runtime, who, sessionCreatedAt } = await principal();
        const organization = await services.getOrganization(runtime.db, who, orgId);
        const projects = await services.listProjects(runtime.db, who, orgId);
        const members = await services.listMembers(runtime.db, who, orgId);
        const apps = await services.listApps(runtime.db, who, orgId);
        const canManage = services.can(organization.role, "member:manage");
        const apiKeys = services.can(organization.role, "apikey:manage")
            ? (await services.listApiKeys(runtime.db, who, orgId)).map((key) =>
                  apiKeySummarySchema.parse({
                      id: key.id,
                      name: key.name,
                      prefix: key.prefix,
                      scopes: key.scopes,
                      projectIds: key.projectIds,
                      createdBy: key.createdBy,
                      createdAt: key.createdAt.toISOString(),
                      expiresAt: key.expiresAt.toISOString(),
                      revokedAt: key.revokedAt?.toISOString() ?? null,
                      lastUsedAt: key.lastUsedAt?.toISOString() ?? null,
                      status: key.status,
                  }),
              )
            : null;
        const freshness = keySessionFreshness(new Date(sessionCreatedAt).getTime(), Date.now());
        const invitations =
            canManage && runtime.features.invitations
                ? (await services.listInvitations(runtime.db, who, orgId)).map((i) => ({
                      id: i.id,
                      email: i.email,
                      role: i.role,
                      createdAt: i.createdAt.toISOString(),
                      expiresAt: i.expiresAt.toISOString(),
                  }))
                : null;
        return {
            apiKeys,
            keySessionFreshForMs: freshness.remainingMs,
            keySessionFresh: freshness.fresh,
            invitations,
            organization,
            projects: projects.map((p) => ({ ...p, createdAt: p.createdAt.toISOString() })),
            apps: apps.map((a) => ({ ...a, createdAt: a.createdAt.toISOString() })),
            members,
            can: {
                createProject: services.can(organization.role, "project:create"),
                manageMembers: services.can(organization.role, "member:manage"),
                manageApiKeys: services.can(organization.role, "apikey:manage"),
            },
            you: who.userId,
        };
    });
}

export async function getOperatorUsersViewFn() {
    "use server";
    return guarded(async () => {
        const { canInstance, listUsersPage } = await import("@launchpad-kit/services");
        const { runtime, who, sessionCreatedAt } = await principal();
        const page = await listUsersPage(runtime.db, who, { limit: 50 });
        const freshness = keySessionFreshness(new Date(sessionCreatedAt).getTime(), Date.now());
        return {
            users: page.items,
            next: page.next,
            you: who.userId,
            instanceRole: who.instanceRole,
            canManage: canInstance(who.instanceRole, "instance:users:manage"),
            sessionFresh: freshness.fresh,
            sessionFreshForMs: freshness.remainingMs,
            singleOperatorMode: runtime.governance.singleOperatorMode,
        };
    });
}

// Safe to show before sign-in: whether optional email flows exist at all.
export async function getFeaturesFn() {
    "use server";
    return guarded(async () => {
        const { getReadyRuntime } = await import("./runtime");
        const runtime = await getReadyRuntime();
        return {
            ...runtime.features,
        };
    });
}

export async function getInvitationPreviewFn(tokenInput: string) {
    "use server";
    const token = previewTokenSchema.parse(tokenInput);
    return guarded(async () => {
        const { previewInvitation } = await import("@launchpad-kit/services");
        const { getReadyRuntime } = await import("./runtime");
        const runtime = await getReadyRuntime();
        const { databaseProblem } = await import("./database-problem");
        const preview = await previewInvitation(runtime.db, token, runtime.invitations).catch(
            (error) => {
                // A bad or expired token is "no invitation"; a database problem is not.
                if (databaseProblem(error)) throw error;
                return null;
            },
        );
        if (!preview) {
            return null;
        }
        const { readSession } = await import("./auth-session");
        const session = await readSession(runtime.auth);
        return {
            signedIn: Boolean(session),
            organizationName: preview.organizationName,
            role: preview.role,
            email: preview.email,
            accountExists: preview.accountExists,
            signedInAsInvitee: session?.user.email.toLowerCase() === preview.email,
        };
    });
}
