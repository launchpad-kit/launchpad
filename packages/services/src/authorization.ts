import {
    API_KEY_SCOPES as KEY_SCOPES,
    INSTANCE_ROLES as INST_ROLES,
    ORGANIZATION_ROLES as ROLES,
    type InstanceRoleName,
} from "@launchpad-kit/contracts";
import type { OrganizationRole } from "@launchpad-kit/database";

export const ORGANIZATION_ROLES = ROLES;
export const INSTANCE_ROLES = INST_ROLES;
export type InstanceRole = InstanceRoleName;

export type InstanceAction =
    | "instance:status:read"
    | "instance:users:read"
    | "instance:users:manage"
    | "instance:settings:read"
    | "instance:settings:manage"
    | "instance:gc:run"
    | "instance:org:create";

const INSTANCE_USER: InstanceAction[] = [];
const INSTANCE_SUPPORT: InstanceAction[] = [
    "instance:status:read",
    "instance:users:read",
    "instance:settings:read",
];
const INSTANCE_OPERATOR: InstanceAction[] = [
    ...INSTANCE_SUPPORT,
    "instance:users:manage",
    "instance:settings:manage",
    "instance:gc:run",
    "instance:org:create",
];

// Single source of truth for instance-level authorization. Neither `support`
// nor `operator` gains automatic access inside tenant organizations.
const INSTANCE_MATRIX: Record<InstanceRole, ReadonlySet<InstanceAction>> = {
    user: new Set(INSTANCE_USER),
    support: new Set(INSTANCE_SUPPORT),
    operator: new Set(INSTANCE_OPERATOR),
};

export function canInstance(role: InstanceRole, action: InstanceAction): boolean {
    return INSTANCE_MATRIX[role].has(action);
}

export type OrganizationAction =
    | "organization:read"
    | "organization:delete"
    | "member:read"
    | "member:manage"
    | "project:read"
    | "project:create"
    | "project:delete"
    | "app:read"
    | "app:deploy"
    | "app:delete"
    | "app:promote"
    | "app:alias:manage"
    | "app:shutdown"
    | "app:request-reconciliation"
    | "apikey:manage"
    | "settings:read"
    | "settings:manage";

const VIEWER: OrganizationAction[] = [
    "organization:read",
    "member:read",
    "project:read",
    "app:read",
    "settings:read",
];
const DEPLOYER: OrganizationAction[] = [
    ...VIEWER,
    "project:create",
    "app:deploy",
    "app:delete",
    "app:promote",
    "app:alias:manage",
];
const ADMIN: OrganizationAction[] = [
    ...DEPLOYER,
    // Destroys every deployment of an app. A key also needs app:delete, app:promote and
    // app:alias:manage (there is no scope for this action of its own).
    "app:shutdown",
    "app:request-reconciliation",
    "member:manage",
    "project:delete",
    "apikey:manage",
    "settings:manage",
];
const OWNER: OrganizationAction[] = [...ADMIN, "organization:delete"];

// The single source of organization authorization. See
// docs/decisions/organization-roles-and-operator-access.md.
const MATRIX: Record<OrganizationRole, ReadonlySet<OrganizationAction>> = {
    viewer: new Set(VIEWER),
    deployer: new Set(DEPLOYER),
    admin: new Set(ADMIN),
    owner: new Set(OWNER),
};

export function can(role: OrganizationRole, action: OrganizationAction): boolean {
    return MATRIX[role].has(action);
}

// Owners assign any role; admins assign only roles below their own.
export function canAssignRole(actor: OrganizationRole, target: OrganizationRole): boolean {
    if (actor === "owner") return true;
    if (actor === "admin") return target === "deployer" || target === "viewer";
    return false;
}

// What an API key may be granted (the list lives in the contracts); a compile-time
// check that each scope is a real action.
export const API_KEY_SCOPES = KEY_SCOPES satisfies readonly OrganizationAction[];
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

// Principals are identities already verified by the transport adapter. The
// instance role grants no access inside an organization.
export interface Principal {
    userId: string;
    instanceRole: InstanceRole;
    // Set when the caller is an API key; audit events then name the key.
    credentialId?: string;
}
