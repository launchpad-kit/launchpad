import type { OrganizationRoleName } from "@launchpad-kit/contracts";

export type UiOrganizationAction =
    | "organization:read"
    | "member:read"
    | "member:manage"
    | "project:read"
    | "project:create"
    | "app:read"
    | "app:deploy"
    | "app:delete"
    | "app:promote"
    | "app:alias:manage"
    | "app:shutdown"
    | "app:request-reconciliation"
    | "apikey:manage";

const VIEWER: readonly UiOrganizationAction[] = [
    "organization:read",
    "member:read",
    "project:read",
    "app:read",
];
const DEPLOYER: readonly UiOrganizationAction[] = [
    ...VIEWER,
    "project:create",
    "app:deploy",
    "app:delete",
    "app:promote",
    "app:alias:manage",
];
const ADMIN: readonly UiOrganizationAction[] = [
    ...DEPLOYER,
    "app:shutdown",
    "app:request-reconciliation",
    "member:manage",
    "apikey:manage",
];
const OWNER: readonly UiOrganizationAction[] = [...ADMIN];

const MATRIX: Record<OrganizationRoleName, ReadonlySet<UiOrganizationAction>> = {
    viewer: new Set(VIEWER),
    deployer: new Set(DEPLOYER),
    admin: new Set(ADMIN),
    owner: new Set(OWNER),
};

export function canPerform(role: OrganizationRoleName, action: UiOrganizationAction): boolean {
    return MATRIX[role].has(action);
}

// Mirrors packages/services/src/authorization.ts#canAssignRole:
// owners assign any role; admins assign only deployer or viewer.
export function assignableRoles(actor: OrganizationRoleName): readonly OrganizationRoleName[] {
    if (actor === "owner") return ["viewer", "deployer", "admin", "owner"];
    if (actor === "admin") return ["viewer", "deployer"];
    return [];
}

export function canAssignRoleUi(
    actor: OrganizationRoleName,
    target: OrganizationRoleName,
): boolean {
    return assignableRoles(actor).includes(target);
}

// Members may always leave except when they are the sole remaining owner.
// Removing another member requires member:manage and canAssignRole(actor, target).
export function canRemoveMemberUi(params: {
    actorRole: OrganizationRoleName;
    targetRole: OrganizationRoleName;
    isSelf: boolean;
    ownerCount: number;
}): boolean {
    if (params.targetRole === "owner" && params.ownerCount <= 1) {
        return false;
    }
    if (params.isSelf) {
        return true;
    }
    return (
        canPerform(params.actorRole, "member:manage") &&
        canAssignRoleUi(params.actorRole, params.targetRole)
    );
}
