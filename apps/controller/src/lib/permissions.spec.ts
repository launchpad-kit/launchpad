import { describe, expect, it } from "vitest";
import { assignableRoles, canPerform, canRemoveMemberUi } from "./permissions";

describe("UI permission helpers", () => {
    it("gates actions by organization role", () => {
        expect(canPerform("viewer", "app:read")).toBe(true);
        expect(canPerform("viewer", "project:create")).toBe(false);
        expect(canPerform("viewer", "apikey:manage")).toBe(false);

        expect(canPerform("deployer", "project:create")).toBe(true);
        expect(canPerform("deployer", "app:deploy")).toBe(true);
        expect(canPerform("deployer", "app:promote")).toBe(true);
        expect(canPerform("deployer", "app:shutdown")).toBe(false);
        expect(canPerform("deployer", "apikey:manage")).toBe(false);

        expect(canPerform("admin", "member:manage")).toBe(true);
        expect(canPerform("admin", "apikey:manage")).toBe(true);
        expect(canPerform("admin", "app:shutdown")).toBe(true);
        expect(canPerform("admin", "app:request-reconciliation")).toBe(true);

        expect(canPerform("owner", "apikey:manage")).toBe(true);
    });

    it("limits assignable roles to viewer and deployer for admins", () => {
        expect(assignableRoles("viewer")).toEqual([]);
        expect(assignableRoles("deployer")).toEqual([]);
        expect(assignableRoles("admin")).toEqual(["viewer", "deployer"]);
        expect(assignableRoles("owner")).toEqual(["viewer", "deployer", "admin", "owner"]);
    });

    it("enforces member removal and sole-owner protection", () => {
        expect(
            canRemoveMemberUi({
                actorRole: "owner",
                targetRole: "owner",
                isSelf: true,
                ownerCount: 1,
            }),
        ).toBe(false);
        expect(
            canRemoveMemberUi({
                actorRole: "owner",
                targetRole: "owner",
                isSelf: true,
                ownerCount: 2,
            }),
        ).toBe(true);
        expect(
            canRemoveMemberUi({
                actorRole: "admin",
                targetRole: "admin",
                isSelf: false,
                ownerCount: 1,
            }),
        ).toBe(false);
        expect(
            canRemoveMemberUi({
                actorRole: "admin",
                targetRole: "deployer",
                isSelf: false,
                ownerCount: 1,
            }),
        ).toBe(true);
        expect(
            canRemoveMemberUi({
                actorRole: "viewer",
                targetRole: "viewer",
                isSelf: true,
                ownerCount: 1,
            }),
        ).toBe(true);
        expect(
            canRemoveMemberUi({
                actorRole: "viewer",
                targetRole: "viewer",
                isSelf: false,
                ownerCount: 1,
            }),
        ).toBe(false);
    });
});
