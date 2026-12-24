import type { RuntimeSettingTable } from "@launchpad-kit/database";
import type { Selectable } from "kysely";
import { describe, expect, it, vi } from "vitest";
import {
    assertSafeJsonSchema,
    canSetChildPolicy,
    clearSettingValidatorCache,
    compileSettingValidator,
    evaluatePolicyProviders,
    evaluateSettingForScope,
    narrowChildPolicy,
    resolveScopeChain,
    type SettingMetaRecord,
    type SettingPolicyProvider,
    type SettingScopeRef,
} from "./index";

function makeMeta(overrides: Partial<SettingMetaRecord> = {}): SettingMetaRecord {
    return {
        key: "deployments.maxPerApp",
        label: "Max deployments per app",
        description: "Max active deployments.",
        category: "Deployments",
        valueSchema: { type: "integer", minimum: 1, maximum: 1000 },
        allowedScopes: ["global", "organization", "project", "app"],
        constraintKind: "max",
        defaultValue: 20,
        defaultChildPolicy: "locked",
        envVar: "LAUNCHPAD_MAX_DEPLOYMENTS_PER_APP",
        uiHints: {},
        updatedAt: new Date("2026-12-24T00:00:00.000Z"),
        ...overrides,
    };
}

function makeRow(
    scopeLevel: SettingScopeRef["level"],
    key: string,
    value: unknown | null,
    childPolicy: "hidden" | "locked" | "editable" | null = null,
): Selectable<RuntimeSettingTable> {
    return {
        id: "00000000-0000-0000-0000-000000000001",
        scope_level: scopeLevel,
        organization_id: scopeLevel === "global" ? null : "org-1",
        project_id: scopeLevel === "project" || scopeLevel === "app" ? "proj-1" : null,
        app_id: scopeLevel === "app" ? "app-1" : null,
        key,
        value,
        child_policy: childPolicy,
        updated_by: "user-1",
        updated_at: new Date("2026-12-24T00:00:00.000Z"),
    };
}

describe("settings JSON Schema safety and compilation", () => {
    it("rejects forbidden JSON Schema keywords and excessive nesting", () => {
        expect(() => assertSafeJsonSchema({ $ref: "https://evil.example/schema.json" })).toThrow();
        expect(() =>
            assertSafeJsonSchema({ properties: { a: { $dynamicRef: "#foo" } } }),
        ).toThrow();
        expect(() => assertSafeJsonSchema("not-an-object")).toThrow();
        let nested: Record<string, unknown> = { type: "string" };
        for (let i = 0; i < 10; i++) nested = { properties: { x: nested } };
        expect(() => assertSafeJsonSchema(nested)).toThrow();
        expect(assertSafeJsonSchema({ type: "integer", minimum: 1, maximum: 10 })).toEqual({
            type: "integer",
            minimum: 1,
            maximum: 10,
        });
    });

    it("enforces hard code-side safety guards even if DB value_schema is loosened", () => {
        clearSettingValidatorCache();
        const loosenedMeta = makeMeta({
            valueSchema: { type: "integer", minimum: 1, maximum: 50_000 },
        });
        const validator = compileSettingValidator(loosenedMeta);
        expect(validator.safeParse(1000).success).toBe(true);
        expect(validator.safeParse(1001).success).toBe(false);
    });
});

describe("child_policy monotonic narrowing and policy providers", () => {
    it("narrows child_policy monotonically and prevents widening", () => {
        expect(narrowChildPolicy("editable", "locked")).toBe("locked");
        expect(narrowChildPolicy("locked", "editable")).toBe("locked");
        expect(narrowChildPolicy("locked", "hidden")).toBe("hidden");
        expect(narrowChildPolicy("hidden", "editable")).toBe("hidden");
        expect(canSetChildPolicy("editable", "locked")).toBe(true);
        expect(canSetChildPolicy("locked", "hidden")).toBe(true);
        expect(canSetChildPolicy("locked", "editable")).toBe(false);
        expect(canSetChildPolicy("hidden", "locked")).toBe(false);
    });

    it("intersects policy provider decisions fail-closed and propagates errors", async () => {
        const p1: SettingPolicyProvider = {
            id: "plan",
            evaluate: () => ({
                visible: true,
                editable: false,
                enabled: false,
                maxBound: 5,
                reason: "plan_required",
                reasonMessage: "Upgrade to Pro.",
            }),
        };
        const p2: SettingPolicyProvider = {
            id: "promo",
            evaluate: () => ({
                visible: true,
                editable: true,
                enabled: true,
                maxBound: 10,
                minBound: 2,
            }),
        };
        const decision = await evaluatePolicyProviders([p1, p2], {
            settingKey: "deployments.maxPerApp",
            scope: { level: "organization", organizationId: "org-1" },
        });
        expect(decision).toEqual({
            visible: true,
            editable: false,
            enabled: false,
            maxBound: 5,
            minBound: 2,
            reason: "plan_required",
            reasonMessage: "Upgrade to Pro.",
        });

        const failing: SettingPolicyProvider = {
            id: "broken",
            evaluate: () => {
                throw new Error("billing service unreachable");
            },
        };
        await expect(
            evaluatePolicyProviders([failing], {
                settingKey: "deployments.maxPerApp",
                scope: { level: "organization", organizationId: "org-1" },
            }),
        ).rejects.toThrow("billing service unreachable");
    });
});

describe("hierarchical resolution and read-time clamping", () => {
    const appScope: SettingScopeRef = {
        level: "app",
        organizationId: "org-1",
        projectId: "proj-1",
        appId: "app-1",
    };

    it("clamps child overrides at read time when an ancestor lowers its cap", async () => {
        const meta = makeMeta();
        const chain = resolveScopeChain(appScope);
        const rows = new Map([
            ["global:deployments.maxPerApp", makeRow("global", meta.key, 1, "editable")],
            [
                "organization:deployments.maxPerApp",
                makeRow("organization", meta.key, 5, "editable"),
            ],
            ["app:deployments.maxPerApp", makeRow("app", meta.key, 2, null)],
        ]);
        const result = await evaluateSettingForScope(meta, chain, rows, appScope, {
            env: { LAUNCHPAD_MAX_DEPLOYMENTS_PER_APP: "20" },
            canManage: true,
        });
        expect(result.inspected.effectiveValue).toBe(1);
        expect(result.inspected.configuredValue).toBe(2);
        expect(result.inspected.clamped).toBe(true);
        expect(result.inspected.bounds).toEqual({ min: 1, max: 1 });
    });

    it("applies policy maxBound to inherited defaults even when no runtime_setting row exists", async () => {
        const meta = makeMeta();
        const chain = resolveScopeChain(appScope);
        const planCap: SettingPolicyProvider = {
            id: "plan",
            evaluate: ({ scope }) => (scope.level === "organization" ? { maxBound: 3 } : {}),
        };
        const result = await evaluateSettingForScope(meta, chain, new Map(), appScope, {
            env: { LAUNCHPAD_MAX_DEPLOYMENTS_PER_APP: "20" },
            policyProviders: [planCap],
            canManage: true,
        });
        expect(result.inspected.effectiveValue).toBe(3);
        expect(result.inspected.bounds).toEqual({ min: 1, max: 3 });
    });

    it("ignores corrupt DB values gracefully without crashing resolution", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            const meta = makeMeta();
            const chain = resolveScopeChain(appScope);
            const rows = new Map([
                [
                    "global:deployments.maxPerApp",
                    makeRow("global", meta.key, "corrupt", "editable"),
                ],
            ]);
            const result = await evaluateSettingForScope(meta, chain, rows, appScope, {
                env: { LAUNCHPAD_MAX_DEPLOYMENTS_PER_APP: "15" },
            });
            expect(result.inspected.effectiveValue).toBe(15);
            expect(result.inspected.source).toBe("env");
            expect(warn).toHaveBeenCalledOnce();
        } finally {
            warn.mockRestore();
        }
    });

    it("refuses non-allowlisted env vars even for dynamic metadata", async () => {
        const meta = makeMeta({
            key: "custom.secretLeak",
            envVar: "DATABASE_URL",
            valueSchema: { type: "string" },
            defaultValue: "safe-default",
            constraintKind: "none",
        });
        const chain = resolveScopeChain(appScope);
        const result = await evaluateSettingForScope(meta, chain, new Map(), appScope, {
            env: { DATABASE_URL: "postgres://secret:pass@db/prod" },
        });
        expect(result.inspected.effectiveValue).toBe("safe-default");
        expect(result.inspected.source).toBe("default");
    });

    it("preserves narrower descendant childPolicy when an ancestor later locks overrides", async () => {
        const meta = makeMeta();
        const chain = resolveScopeChain(appScope);
        const rows = new Map([
            ["global:deployments.maxPerApp", makeRow("global", meta.key, 10, "locked")],
            ["organization:deployments.maxPerApp", makeRow("organization", meta.key, 5, "hidden")],
        ]);
        const result = await evaluateSettingForScope(meta, chain, rows, appScope, {
            canManage: true,
        });
        expect(result.inspected.effectiveValue).toBe(10);
        expect(result.inspected.source).toBe("global");
        expect(result.inspected.visible).toBe(false);
        expect(result.inspected.editable).toBe(false);
        expect(result.inspected.effectiveChildPolicy).toBe("hidden");
    });

    it("fails closed when policy bounds conflict (min > max)", async () => {
        const meta = makeMeta();
        const chain = resolveScopeChain(appScope);
        const impossibleCap: SettingPolicyProvider = {
            id: "impossible",
            evaluate: ({ scope }) => (scope.level === "organization" ? { maxBound: 0 } : {}),
        };
        await expect(
            evaluateSettingForScope(meta, chain, new Map(), appScope, {
                policyProviders: [impossibleCap],
            }),
        ).rejects.toMatchObject({ code: "conflict" });
    });

    it("rounds fractional policy bounds inward for integer settings and rejects empty integer ranges", async () => {
        const meta = makeMeta();
        const chain = resolveScopeChain(appScope);
        const fractionalCap: SettingPolicyProvider = {
            id: "fractional",
            evaluate: ({ scope }) => (scope.level === "organization" ? { maxBound: 3.5 } : {}),
        };
        const result = await evaluateSettingForScope(meta, chain, new Map(), appScope, {
            env: { LAUNCHPAD_MAX_DEPLOYMENTS_PER_APP: "20" },
            policyProviders: [fractionalCap],
        });
        expect(result.inspected.effectiveValue).toBe(3);
        expect(result.inspected.bounds).toEqual({ min: 1, max: 3 });

        const emptyIntegerRange: SettingPolicyProvider = {
            id: "empty-int",
            evaluate: ({ scope }) =>
                scope.level === "organization" ? { minBound: 3.2, maxBound: 3.8 } : {},
        };
        await expect(
            evaluateSettingForScope(meta, chain, new Map(), appScope, {
                policyProviders: [emptyIntegerRange],
            }),
        ).rejects.toMatchObject({ code: "conflict" });
    });
});
