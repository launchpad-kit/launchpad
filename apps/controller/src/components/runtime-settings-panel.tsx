import {
    SETTING_CHILD_POLICIES,
    type InspectedSetting,
    type SettingChildPolicyName,
    type UpdateSettingInput,
} from "@launchpad-kit/contracts";
import { Button } from "@pureform/solid-web/button";
import { Card } from "@pureform/solid-web/card";
import { Checkbox } from "@pureform/solid-web/checkbox";
import { Select } from "@pureform/solid-web/select";
import { Table } from "@pureform/solid-web/table";
import { Text } from "@pureform/solid-web/text";
import { TextField } from "@pureform/solid-web/text-field";
import { useQuery } from "@tanstack/solid-query";
import { createEffect, createSignal, For, Show } from "solid-js";
import { css } from "../../styled-system/css";
import { hstack, vstack } from "../../styled-system/patterns";
import { apiCall } from "../lib/api";
import {
    runtimeSettingsPath,
    runtimeSettingsQueryOptions,
    type RuntimeSettingsScope,
} from "../lib/queries";
import { toaster } from "../lib/toaster";
import {
    AlertBanner,
    cardBodyClass,
    mutedTextClass,
    StatusChip,
    tableCellClass,
    tableRootClass,
    tableWrapClass,
} from "./ui";

function formatValueInput(value: unknown): string {
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    return JSON.stringify(value);
}

function parseValueForSchema(raw: string, valueSchema: Record<string, unknown>): unknown {
    const type = valueSchema.type;
    if (type === "boolean") {
        return raw === "true";
    }
    if (type === "integer" || type === "number") {
        const trimmed = raw.trim();
        const num = Number(trimmed);
        return trimmed.length > 0 && Number.isFinite(num) ? num : raw;
    }
    if (type === "object" || type === "array") {
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            throw new Error(`Value must be valid JSON (${type}).`);
        }
        if (type === "array" && !Array.isArray(parsed)) {
            throw new Error("Value must be a JSON array.");
        }
        if (
            type === "object" &&
            (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
        ) {
            throw new Error("Value must be a JSON object.");
        }
        return parsed;
    }
    return raw;
}

function boundsSummary(setting: InspectedSetting): string | null {
    const parts: string[] = [];
    if (setting.bounds.min !== undefined) parts.push(`min ${setting.bounds.min}`);
    if (setting.bounds.max !== undefined) parts.push(`max ${setting.bounds.max}`);
    return parts.length > 0 ? parts.join(" · ") : null;
}

export function RuntimeSettingsPanel(props: {
    scope: RuntimeSettingsScope;
    title?: string;
    description?: string;
}) {
    const query = useQuery(() => runtimeSettingsQueryOptions(props.scope));
    const [draftValues, setDraftValues] = createSignal<Record<string, string>>({});
    const [draftPolicies, setDraftPolicies] = createSignal<Record<string, SettingChildPolicyName>>(
        {},
    );
    const [savingKey, setSavingKey] = createSignal<string | null>(null);
    const [error, setError] = createSignal<string | null>(null);

    const basePath = () => runtimeSettingsPath(props.scope);
    const showChildPolicy = () => props.scope.level !== "app";

    createEffect(
        () => basePath(),
        () => {
            setDraftValues({});
            setDraftPolicies({});
            setError(null);
        },
    );

    const currentValueString = (setting: InspectedSetting) =>
        draftValues()[setting.meta.key] ?? formatValueInput(setting.effectiveValue);

    const currentPolicy = (setting: InspectedSetting): SettingChildPolicyName =>
        draftPolicies()[setting.meta.key] ?? setting.effectiveChildPolicy;

    async function saveSetting(setting: InspectedSetting) {
        const key = setting.meta.key;
        const targetPath = basePath();
        setSavingKey(key);
        setError(null);
        try {
            const payload: UpdateSettingInput = {};
            const hasValueDraft = Object.hasOwn(draftValues(), key);
            const hasPolicyDraft = Object.hasOwn(draftPolicies(), key);
            const submittedValueDraft = hasValueDraft ? draftValues()[key] : undefined;
            const submittedPolicyDraft = hasPolicyDraft ? draftPolicies()[key] : undefined;
            if (setting.editable && (hasValueDraft || !hasPolicyDraft)) {
                const raw = currentValueString(setting);
                try {
                    payload.value = parseValueForSchema(raw, setting.meta.valueSchema);
                } catch (err) {
                    const message = err instanceof Error ? err.message : "Invalid value.";
                    setError(message);
                    toaster.error({ title: `Invalid value for ${key}`, description: message });
                    return;
                }
            }
            if (showChildPolicy() && setting.editable && hasPolicyDraft) {
                payload.childPolicy = currentPolicy(setting);
            }
            const result = await apiCall<InspectedSetting>(
                "PATCH",
                `${targetPath}/${encodeURIComponent(key)}`,
                { json: payload },
            );
            if (!result.ok) {
                if (basePath() === targetPath) {
                    setError(result.message);
                }
                toaster.error({ title: `Could not update ${key}`, description: result.message });
                return;
            }
            if (basePath() === targetPath) {
                setDraftValues((prev) => {
                    if (prev[key] !== submittedValueDraft) return prev;
                    const next = { ...prev };
                    delete next[key];
                    return next;
                });
                setDraftPolicies((prev) => {
                    if (prev[key] !== submittedPolicyDraft) return prev;
                    const next = { ...prev };
                    delete next[key];
                    return next;
                });
            }
            await query.refetch();
            toaster.success({
                title: `Updated ${setting.meta.label}`,
                description: `Effective value: ${JSON.stringify(result.data.effectiveValue)}`,
            });
        } finally {
            setSavingKey(null);
        }
    }

    async function resetSetting(setting: InspectedSetting) {
        const key = setting.meta.key;
        const targetPath = basePath();
        const beforeResetValueDraft = draftValues()[key];
        const beforeResetPolicyDraft = draftPolicies()[key];
        setSavingKey(key);
        setError(null);
        try {
            const result = await apiCall<InspectedSetting>(
                "DELETE",
                `${targetPath}/${encodeURIComponent(key)}`,
            );
            if (!result.ok) {
                if (basePath() === targetPath) {
                    setError(result.message);
                }
                toaster.error({ title: `Could not reset ${key}`, description: result.message });
                return;
            }
            if (basePath() === targetPath) {
                setDraftValues((prev) => {
                    if (prev[key] !== beforeResetValueDraft) return prev;
                    const next = { ...prev };
                    delete next[key];
                    return next;
                });
                setDraftPolicies((prev) => {
                    if (prev[key] !== beforeResetPolicyDraft) return prev;
                    const next = { ...prev };
                    delete next[key];
                    return next;
                });
            }
            await query.refetch();
            toaster.info({
                title: `Reset ${setting.meta.label}`,
                description: `Inherited value: ${JSON.stringify(result.data.effectiveValue)} (${result.data.source})`,
            });
        } finally {
            setSavingKey(null);
        }
    }

    return (
        <Card variant="outlined">
            <div class={cardBodyClass}>
                <div class={vstack({ gap: "1", alignItems: "stretch" })}>
                    <Text as="h2" textStyle="titleLarge">
                        {props.title ?? "Runtime Settings"}
                    </Text>
                    <Show when={props.description}>
                        {(desc) => (
                            <Text as="p" textStyle="bodySmall" class={mutedTextClass}>
                                {desc()}
                            </Text>
                        )}
                    </Show>
                </div>

                <Show when={error()}>
                    {(msg) => (
                        <AlertBanner tone="error">
                            <Text as="span" textStyle="bodySmall">
                                {msg()}
                            </Text>
                        </AlertBanner>
                    )}
                </Show>

                <Show
                    when={!query.isLoading}
                    fallback={
                        <Text as="p" textStyle="bodyMedium" class={mutedTextClass}>
                            Loading runtime settings…
                        </Text>
                    }
                >
                    <Show
                        when={!query.isError}
                        fallback={
                            <AlertBanner tone="error">
                                <Text as="span" textStyle="bodySmall">
                                    {query.error instanceof Error
                                        ? query.error.message
                                        : "Could not load runtime settings."}
                                </Text>
                            </AlertBanner>
                        }
                    >
                        <Show
                            when={(query.data?.items.length ?? 0) > 0}
                            fallback={
                                <Text as="p" textStyle="bodyMedium" class={mutedTextClass}>
                                    No visible settings at this scope.
                                </Text>
                            }
                        >
                            <div class={tableWrapClass}>
                                <Table.Root density="-1" class={tableRootClass}>
                                    <Table.Header>
                                        <Table.HeaderRow>
                                            <Table.HeaderCell>Setting</Table.HeaderCell>
                                            <Table.HeaderCell>Effective Value</Table.HeaderCell>
                                            <Table.HeaderCell>Source</Table.HeaderCell>
                                            <Show when={showChildPolicy()}>
                                                <Table.HeaderCell>Child Policy</Table.HeaderCell>
                                            </Show>
                                            <Table.HeaderCell>Actions</Table.HeaderCell>
                                        </Table.HeaderRow>
                                    </Table.Header>
                                    <Table.Body>
                                        <For each={query.data?.items ?? []}>
                                            {(setting, idx) => {
                                                const isBoolean = () =>
                                                    setting.meta.valueSchema.type === "boolean";
                                                const isSaving = () =>
                                                    savingKey() === setting.meta.key;
                                                const hasOwnOverride = () =>
                                                    setting.source === props.scope.level ||
                                                    setting.childPolicy !== null;
                                                const bounds = () => boundsSummary(setting);

                                                return (
                                                    <Table.Row
                                                        value={setting.meta.key}
                                                        index={idx()}
                                                    >
                                                        <Table.Cell class={tableCellClass}>
                                                            <div
                                                                class={vstack({
                                                                    gap: "0.5",
                                                                    alignItems: "start",
                                                                })}
                                                            >
                                                                <Text
                                                                    as="span"
                                                                    textStyle="labelLarge"
                                                                >
                                                                    {setting.meta.label}
                                                                </Text>
                                                                <code>{setting.meta.key}</code>
                                                                <Text
                                                                    as="span"
                                                                    textStyle="bodySmall"
                                                                    class={mutedTextClass}
                                                                >
                                                                    {setting.meta.description}
                                                                </Text>
                                                                <Show when={bounds()}>
                                                                    {(b) => (
                                                                        <Text
                                                                            as="span"
                                                                            textStyle="labelSmall"
                                                                            class={mutedTextClass}
                                                                        >
                                                                            Bounds: {b()}
                                                                        </Text>
                                                                    )}
                                                                </Show>
                                                                <Show when={setting.lockMessage}>
                                                                    {(msg) => (
                                                                        <Text
                                                                            as="span"
                                                                            textStyle="labelSmall"
                                                                            class={mutedTextClass}
                                                                        >
                                                                            {msg()}
                                                                        </Text>
                                                                    )}
                                                                </Show>
                                                            </div>
                                                        </Table.Cell>

                                                        <Table.Cell class={tableCellClass}>
                                                            <div
                                                                class={vstack({
                                                                    gap: "1",
                                                                    alignItems: "start",
                                                                })}
                                                            >
                                                                <Show
                                                                    when={setting.editable}
                                                                    fallback={
                                                                        <code>
                                                                            {JSON.stringify(
                                                                                setting.effectiveValue,
                                                                            )}
                                                                        </code>
                                                                    }
                                                                >
                                                                    <Show
                                                                        when={isBoolean()}
                                                                        fallback={
                                                                            <div
                                                                                class={css({
                                                                                    minW: "10rem",
                                                                                })}
                                                                            >
                                                                                <TextField
                                                                                    variant="outlined"
                                                                                    disabled={isSaving()}
                                                                                    aria-label={`Value for ${setting.meta.key}`}
                                                                                    value={currentValueString(
                                                                                        setting,
                                                                                    )}
                                                                                    onValueChange={(
                                                                                        details,
                                                                                    ) =>
                                                                                        setDraftValues(
                                                                                            (
                                                                                                prev,
                                                                                            ) => ({
                                                                                                ...prev,
                                                                                                [setting
                                                                                                    .meta
                                                                                                    .key]:
                                                                                                    details.value,
                                                                                            }),
                                                                                        )
                                                                                    }
                                                                                />
                                                                            </div>
                                                                        }
                                                                    >
                                                                        <Checkbox
                                                                            disabled={isSaving()}
                                                                            checked={
                                                                                currentValueString(
                                                                                    setting,
                                                                                ) === "true"
                                                                            }
                                                                            aria-label={`Toggle ${setting.meta.key}`}
                                                                            onCheckedChange={(
                                                                                details,
                                                                            ) =>
                                                                                setDraftValues(
                                                                                    (prev) => ({
                                                                                        ...prev,
                                                                                        [setting
                                                                                            .meta
                                                                                            .key]:
                                                                                            details.checked ===
                                                                                            true
                                                                                                ? "true"
                                                                                                : "false",
                                                                                    }),
                                                                                )
                                                                            }
                                                                        />
                                                                    </Show>
                                                                </Show>
                                                                <Show when={setting.clamped}>
                                                                    <div
                                                                        class={hstack({
                                                                            gap: "1.5",
                                                                            alignItems: "center",
                                                                        })}
                                                                    >
                                                                        <StatusChip
                                                                            label="clamped"
                                                                            color="warning"
                                                                        />
                                                                        <Show
                                                                            when={
                                                                                setting.configuredValue !==
                                                                                null
                                                                            }
                                                                        >
                                                                            <Text
                                                                                as="span"
                                                                                textStyle="labelSmall"
                                                                                class={
                                                                                    mutedTextClass
                                                                                }
                                                                            >
                                                                                Stored:{" "}
                                                                                {JSON.stringify(
                                                                                    setting.configuredValue,
                                                                                )}
                                                                            </Text>
                                                                        </Show>
                                                                    </div>
                                                                </Show>
                                                            </div>
                                                        </Table.Cell>

                                                        <Table.Cell class={tableCellClass}>
                                                            <StatusChip
                                                                label={setting.source}
                                                                color={
                                                                    setting.source ===
                                                                    props.scope.level
                                                                        ? "primary"
                                                                        : "secondary"
                                                                }
                                                            />
                                                        </Table.Cell>

                                                        <Show when={showChildPolicy()}>
                                                            <Table.Cell class={tableCellClass}>
                                                                <Show
                                                                    when={setting.editable}
                                                                    fallback={
                                                                        <StatusChip
                                                                            label={
                                                                                setting.effectiveChildPolicy
                                                                            }
                                                                            color="secondary"
                                                                        />
                                                                    }
                                                                >
                                                                    <div
                                                                        class={css({
                                                                            minW: "8.5rem",
                                                                        })}
                                                                    >
                                                                        <Select
                                                                            variant="outlined"
                                                                            disabled={isSaving()}
                                                                            aria-label={`Child policy for ${setting.meta.key}`}
                                                                            value={currentPolicy(
                                                                                setting,
                                                                            )}
                                                                            onValueChange={(
                                                                                details,
                                                                            ) => {
                                                                                if (details.value) {
                                                                                    setDraftPolicies(
                                                                                        (prev) => ({
                                                                                            ...prev,
                                                                                            [setting
                                                                                                .meta
                                                                                                .key]:
                                                                                                details.value as SettingChildPolicyName,
                                                                                        }),
                                                                                    );
                                                                                }
                                                                            }}
                                                                            items={SETTING_CHILD_POLICIES.map(
                                                                                (policy) => ({
                                                                                    value: policy,
                                                                                    label: policy,
                                                                                }),
                                                                            )}
                                                                        />
                                                                    </div>
                                                                </Show>
                                                            </Table.Cell>
                                                        </Show>

                                                        <Table.Cell class={tableCellClass}>
                                                            <div
                                                                class={hstack({
                                                                    gap: "2",
                                                                    alignItems: "center",
                                                                })}
                                                            >
                                                                <Show when={setting.editable}>
                                                                    <Button
                                                                        variant="filled"
                                                                        label={
                                                                            isSaving()
                                                                                ? "Saving…"
                                                                                : "Save"
                                                                        }
                                                                        disabled={isSaving()}
                                                                        onClick={() =>
                                                                            void saveSetting(
                                                                                setting,
                                                                            )
                                                                        }
                                                                    />
                                                                </Show>
                                                                <Show
                                                                    when={
                                                                        hasOwnOverride() &&
                                                                        setting.editable
                                                                    }
                                                                >
                                                                    <Button
                                                                        variant="outlined"
                                                                        label="Reset"
                                                                        disabled={isSaving()}
                                                                        onClick={() =>
                                                                            void resetSetting(
                                                                                setting,
                                                                            )
                                                                        }
                                                                    />
                                                                </Show>
                                                            </div>
                                                        </Table.Cell>
                                                    </Table.Row>
                                                );
                                            }}
                                        </For>
                                    </Table.Body>
                                </Table.Root>
                            </div>
                        </Show>
                    </Show>
                </Show>
            </div>
        </Card>
    );
}
