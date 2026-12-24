import { describe, expect, it } from "vitest";
import {
    can,
    canAssignRole,
    canInstance,
    INSTANCE_ROLES,
    ORGANIZATION_ROLES,
    type InstanceAction,
    type OrganizationAction,
} from "./authorization";
import { getControllerInfo } from "./index";

describe("organization authorization matrix", () => {
    const table: Record<string, OrganizationAction[]> = {
        viewer: ["organization:read", "member:read", "project:read", "app:read", "settings:read"],
        deployer: [
            "organization:read",
            "member:read",
            "project:read",
            "app:read",
            "settings:read",
            "project:create",
            "app:deploy",
            "app:delete",
            "app:promote",
            "app:alias:manage",
        ],
        admin: [
            "organization:read",
            "member:read",
            "project:read",
            "app:read",
            "settings:read",
            "project:create",
            "app:deploy",
            "app:delete",
            "app:promote",
            "app:alias:manage",
            "app:shutdown",
            "app:request-reconciliation",
            "member:manage",
            "project:delete",
            "apikey:manage",
            "settings:manage",
        ],
        owner: [
            "organization:read",
            "member:read",
            "project:read",
            "app:read",
            "settings:read",
            "project:create",
            "app:deploy",
            "app:delete",
            "app:promote",
            "app:alias:manage",
            "app:shutdown",
            "app:request-reconciliation",
            "member:manage",
            "project:delete",
            "apikey:manage",
            "settings:manage",
            "organization:delete",
        ],
    };
    const all = new Set(Object.values(table).flat());

    it("grants exactly the documented actions to each role", () => {
        for (const role of ORGANIZATION_ROLES) {
            for (const action of all) {
                expect(can(role, action), `${role} ${action}`).toBe(table[role]!.includes(action));
            }
        }
    });

    it("lets owners assign any role and admins only lower roles", () => {
        for (const target of ORGANIZATION_ROLES) {
            expect(canAssignRole("owner", target)).toBe(true);
        }
        expect(canAssignRole("admin", "viewer")).toBe(true);
        expect(canAssignRole("admin", "deployer")).toBe(true);
        expect(canAssignRole("admin", "admin")).toBe(false);
        expect(canAssignRole("admin", "owner")).toBe(false);
        expect(canAssignRole("deployer", "viewer")).toBe(false);
        expect(canAssignRole("viewer", "viewer")).toBe(false);
    });
});

describe("instance authorization matrix", () => {
    const table: Record<string, InstanceAction[]> = {
        user: [],
        support: ["instance:status:read", "instance:users:read", "instance:settings:read"],
        operator: [
            "instance:status:read",
            "instance:users:read",
            "instance:settings:read",
            "instance:users:manage",
            "instance:settings:manage",
            "instance:gc:run",
            "instance:org:create",
        ],
    };
    const all = new Set(Object.values(table).flat());

    it("grants exactly the documented instance actions to each role", () => {
        for (const role of INSTANCE_ROLES) {
            for (const action of all) {
                expect(canInstance(role, action), `${role} ${action}`).toBe(
                    table[role]!.includes(action),
                );
            }
        }
    });
});

describe("controller info", () => {
    it("reports scaffold metadata", () => {
        expect(getControllerInfo()).toEqual({ name: "launchpad", phase: "bootstrap" });
    });
});
