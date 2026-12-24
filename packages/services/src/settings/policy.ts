import type {
    SettingChildPolicy,
    SettingPolicyContext,
    SettingPolicyDecision,
    SettingPolicyProvider,
} from "./types";

const POLICY_RANK: Record<SettingChildPolicy, number> = {
    hidden: 0,
    locked: 1,
    editable: 2,
};

// Monotonic narrowing: a child can only tighten policy (editable -> locked -> hidden).
export function narrowChildPolicy(
    parent: SettingChildPolicy,
    child: SettingChildPolicy | null | undefined,
): SettingChildPolicy {
    if (!child) return parent;
    return POLICY_RANK[child] < POLICY_RANK[parent] ? child : parent;
}

export function canSetChildPolicy(
    parentEffective: SettingChildPolicy,
    requested: SettingChildPolicy,
): boolean {
    return POLICY_RANK[requested] <= POLICY_RANK[parentEffective];
}

// Fail-closed intersection across all registered policy providers.
// Provider errors propagate rather than defaulting to allow.
export async function evaluatePolicyProviders(
    providers: readonly SettingPolicyProvider[] | undefined,
    ctx: SettingPolicyContext,
): Promise<SettingPolicyDecision> {
    if (!providers || providers.length === 0) {
        return { visible: true, editable: true, enabled: true };
    }

    let visible = true;
    let editable = true;
    let enabled = true;
    let maxBound: number | undefined;
    let minBound: number | undefined;
    let reason: string | undefined;
    let reasonMessage: string | undefined;

    for (const provider of providers) {
        const decision = await provider.evaluate(ctx);
        const dVisible = decision.visible ?? true;
        const dEditable = decision.editable ?? true;
        const dEnabled = decision.enabled ?? true;

        if ((!dVisible || !dEditable || !dEnabled) && reason === undefined) {
            reason = decision.reason ?? `blocked_by_${provider.id}`;
            reasonMessage = decision.reasonMessage;
        }

        visible = visible && dVisible;
        editable = visible && editable && dEditable;
        enabled = enabled && dEnabled;

        if (typeof decision.maxBound === "number" && Number.isFinite(decision.maxBound)) {
            maxBound =
                maxBound === undefined ? decision.maxBound : Math.min(maxBound, decision.maxBound);
        }
        if (typeof decision.minBound === "number" && Number.isFinite(decision.minBound)) {
            minBound =
                minBound === undefined ? decision.minBound : Math.max(minBound, decision.minBound);
        }
    }

    return {
        visible,
        editable,
        enabled,
        ...(maxBound !== undefined ? { maxBound } : {}),
        ...(minBound !== undefined ? { minBound } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(reasonMessage !== undefined ? { reasonMessage } : {}),
    };
}
