import { createApiKeySchema } from "@launchpad-kit/contracts";
import { MaterialSymbol } from "@pureform/icons-material-symbols/solid";
import { Button } from "@pureform/solid-web/button";
import { Card } from "@pureform/solid-web/card";
import { Checkbox } from "@pureform/solid-web/checkbox";
import { CopyButton } from "@pureform/solid-web/copy-button";
import { IconButton } from "@pureform/solid-web/icon-button";
import { Select } from "@pureform/solid-web/select";
import { Text } from "@pureform/solid-web/text";
import { TextField } from "@pureform/solid-web/text-field";
import { useQuery, useQueryClient } from "@tanstack/solid-query";
import { createFileRoute, useNavigate } from "@tanstack/solid-router";
import { createEffect, createSignal, For, onSettled, Show, untrack } from "solid-js";
import { css } from "../../styled-system/css";
import { flex, hstack, vstack } from "../../styled-system/patterns";
import {
    ActionMenu,
    AlertBanner,
    cardBodyClass,
    checkboxRowClass,
    ConfirmDialog,
    fieldsetResetClass,
    mutedTextClass,
    PageHeader,
    StatusChip,
} from "../components/ui";
import { apiRequest } from "../lib/api";
import {
    attemptCandidate,
    issueKey,
    requestSignal,
    revealNotice,
    snapshotAttempt,
    type KeyAttempt,
    type KeySummary,
    type RevealedKey,
} from "../lib/api-keys";
import { authClient } from "../lib/auth-client";
import { apiKeysQueryOptions } from "../lib/queries";
import { toaster } from "../lib/toaster";
import { getOrganizationViewFn } from "../server/data";

const SCOPES = [
    ["organization:read", "Read this organization (needed for CLI org commands)"],
    ["project:read", "List projects"],
    ["project:create", "Create projects (unrestricted keys only)"],
    ["member:read", "Read all organization members, including their email addresses"],
    ["app:read", "Read apps, deployments, aliases and operation history"],
    ["app:deploy", "Create apps, upload archives and deploy without promoting"],
    ["app:promote", "Point aliases at deployments, including rollbacks"],
    ["app:alias:manage", "Create and permanently withdraw alias hostnames"],
    ["app:delete", "Delete unpinned deployments"],
] as const;
const DEFAULT_SCOPES = ["organization:read", "project:read"];

// Non-secret attempt metadata preserved per organization across client-side section navigation
// when a user leaves during issuance or before dismissing a one-time reveal. Never holds a secret.
const interruptedAttempts = new Map<string, KeyAttempt>();

export const Route = createFileRoute("/orgs/$orgId/api-keys")({
    remountDeps: ({ params }) => params.orgId,
    loader: ({ params }) => getOrganizationViewFn(params.orgId),
    component: OrganizationApiKeys,
});

function OrganizationApiKeys() {
    const view = Route.useLoaderData();

    return (
        <Show
            when={view().can.manageApiKeys && view().apiKeys !== null}
            fallback={
                <Card variant="outlined">
                    <div class={cardBodyClass}>
                        <Text as="h1" textStyle="headlineSmall">
                            Access restricted
                        </Text>
                        <Text as="p" textStyle="bodyMedium" class={mutedTextClass}>
                            Only organization admins and owners can view or manage API keys.
                        </Text>
                    </div>
                </Card>
            }
        >
            <ApiKeysPanel
                organizationId={view().organization.id}
                initialKeys={view().apiKeys!}
                projects={view().projects}
                initialFresh={view().keySessionFresh}
                freshForMs={view().keySessionFreshForMs}
            />
        </Show>
    );
}

function ApiKeysPanel(props: {
    organizationId: string;
    initialKeys: KeySummary[];
    projects: { id: string; name: string }[];
    initialFresh: boolean;
    freshForMs: number;
}) {
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const initialInterrupted = interruptedAttempts.get(untrack(() => props.organizationId)) ?? null;
    const keysQuery = useQuery(() => ({
        ...apiKeysQueryOptions(props.organizationId),
        initialData: props.initialKeys,
    }));
    const keys = () => keysQuery.data;
    const [fresh, setFresh] = createSignal(untrack(() => props.initialFresh));
    const [revealed, setRevealed] = createSignal<RevealedKey | null>(null);
    const [uncertain, setUncertain] = createSignal<KeyAttempt | null>(initialInterrupted);
    const [restoreRefresh, setRestoreRefresh] = createSignal(initialInterrupted !== null);
    const [reviewReady, setReviewReady] = createSignal(initialInterrupted === null);
    const [error, setError] = createSignal<string | null>(null);
    const [busy, setBusy] = createSignal(false);

    const [name, setName] = createSignal("");
    const [expiresInDays, setExpiresInDays] = createSignal("30");
    const [limited, setLimited] = createSignal(false);
    const [scopes, setScopes] = createSignal<string[]>(DEFAULT_SCOPES);
    const [selectedProjects, setSelectedProjects] = createSignal<string[]>([]);
    const [confirm, setConfirm] = createSignal<KeySummary | null>(null);

    let working = false;
    let epoch = 0;
    let activeRequest: AbortController | null = null;
    let activeAttempt: KeyAttempt | null = null;
    let shownAttempt: KeyAttempt | null = null;
    let secretInput: HTMLInputElement | undefined;

    createEffect(
        () => ({ organizationId: props.organizationId, nextKeys: props.initialKeys }),
        ({ organizationId, nextKeys }) => {
            queryClient.setQueryData(apiKeysQueryOptions(organizationId).queryKey, nextKeys);
        },
    );

    createEffect(
        () => ({ initialFresh: props.initialFresh, ms: props.freshForMs }),
        ({ initialFresh, ms }) => {
            setFresh(initialFresh);
            if (ms > 0) {
                const timer = setTimeout(() => setFresh(false), ms);
                return () => clearTimeout(timer);
            }
        },
    );

    onSettled(() => {
        if (typeof window === "undefined") return;
        function clear() {
            epoch++;
            activeRequest?.abort();
            const abandoned = shownAttempt ?? activeAttempt;
            shownAttempt = null;
            if (secretInput) secretInput.value = "";
            setRevealed(null);
            if (abandoned) {
                interruptedAttempts.set(
                    untrack(() => props.organizationId),
                    abandoned,
                );
                setUncertain(abandoned);
                setReviewReady(false);
            }
        }
        const show = (event: PageTransitionEvent) => {
            if (event.persisted) {
                clear();
                setRestoreRefresh(true);
            }
        };
        window.addEventListener("pagehide", clear);
        window.addEventListener("pageshow", show);
        return () => {
            const abandoned = shownAttempt ?? activeAttempt;
            if (abandoned) {
                interruptedAttempts.set(
                    untrack(() => props.organizationId),
                    abandoned,
                );
            }
            epoch++;
            activeRequest?.abort();
            if (secretInput) secretInput.value = "";
            window.removeEventListener("pagehide", clear);
            window.removeEventListener("pageshow", show);
        };
    });

    createEffect(
        () => ({ shouldRefresh: restoreRefresh(), isBusy: busy() }),
        ({ shouldRefresh, isBusy }) => {
            if (!shouldRefresh || isBusy) return;
            setRestoreRefresh(false);
            void act(refresh);
        },
    );

    async function refresh() {
        const current = epoch;
        setReviewReady(false);
        const result = await keysQuery.refetch();
        if (current !== epoch) return;
        if (result.error) {
            setError("Could not refresh the key list. Use Refresh keys to try again.");
            return;
        }
        setReviewReady(true);
    }

    async function act(call: () => Promise<void>) {
        if (working) return;
        working = true;
        setBusy(true);
        setError(null);
        try {
            await call();
        } catch {
            setError("The action failed. Refresh to check the current state.");
        } finally {
            working = false;
            setBusy(false);
        }
    }

    const active = () => keys().filter((key) => key.status === "active");
    const other = () => keys().filter((key) => key.status !== "active");
    const locked = () => busy() || revealed() !== null || restoreRefresh();

    function KeyCard(key: KeySummary) {
        return (
            <li>
                <Card variant="outlined">
                    <div class={cardBodyClass}>
                        <div
                            class={flex({
                                justify: "space-between",
                                align: "center",
                                gap: "3",
                                flexWrap: "wrap",
                            })}
                        >
                            <div class={hstack({ gap: "2", flexWrap: "wrap" })}>
                                <strong>{key.name}</strong>
                                <code>{key.prefix}…</code>
                                <StatusChip
                                    label={key.status}
                                    color={key.status === "active" ? "success" : "secondary"}
                                />
                            </div>
                            <ActionMenu
                                ariaLabel={`Actions for API key ${key.name}`}
                                disabled={locked() || key.status === "revoked"}
                                items={[
                                    {
                                        value: "revoke",
                                        label: "Revoke key",
                                        icon: "block",
                                        tone: "error",
                                        disabled: locked() || key.status === "revoked",
                                        onSelect: () => setConfirm(key),
                                    },
                                ]}
                            />
                        </div>
                        <Text as="p" textStyle="bodySmall" class={mutedTextClass}>
                            Scopes: {key.scopes.join(", ")}. Projects:{" "}
                            {key.projectIds?.join(", ") ?? "all"}.
                        </Text>
                        <Text as="p" textStyle="bodySmall" class={mutedTextClass}>
                            Creator: {key.createdBy} · Created: {key.createdAt} · Expires:{" "}
                            {key.expiresAt}
                            {key.lastUsedAt ? ` · Last used: ${key.lastUsedAt}` : ""}
                        </Text>
                        <Show when={uncertain() && attemptCandidate(key, uncertain()!)}>
                            <AlertBanner tone="warning">
                                <Text as="span" textStyle="bodySmall">
                                    Candidate for the interrupted reveal. Check the prefix, creator
                                    and creation time before revoking; a matching name alone is not
                                    proof.
                                </Text>
                            </AlertBanner>
                        </Show>
                    </div>
                </Card>
            </li>
        );
    }

    return (
        <section
            class={vstack({ gap: "4", alignItems: "stretch" })}
            aria-labelledby="api-keys-heading"
        >
            <PageHeader
                title="API keys"
                titleId="api-keys-heading"
                description="Keys never exceed their creator's current role. Removing the creator or resetting their password disables their keys."
                actions={
                    <IconButton
                        type="button"
                        variant="tonal"
                        aria-label="Refresh keys"
                        title="Refresh keys"
                        icon={<MaterialSymbol name="refresh" />}
                        disabled={locked() || keysQuery.isFetching}
                        onClick={() => void act(refresh)}
                    />
                }
            />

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
                when={revealed()}
                fallback={
                    <>
                        <Show when={!fresh()}>
                            <AlertBanner tone="warning">
                                <Text as="p" textStyle="bodySmall">
                                    Issuing a key needs a sign-in from the last 15 minutes. Sign out
                                    and sign in again before filling in the form.
                                </Text>
                                <div>
                                    <Button
                                        type="button"
                                        size="small"
                                        variant="tonal"
                                        label="Sign out and sign in again"
                                        disabled={busy()}
                                        onClick={() =>
                                            void act(async () => {
                                                const lifetime = requestSignal();
                                                let result: Awaited<
                                                    ReturnType<typeof authClient.signOut>
                                                >;
                                                try {
                                                    result = await authClient.signOut({
                                                        fetchOptions: { signal: lifetime.signal },
                                                    });
                                                } finally {
                                                    lifetime.dispose();
                                                }
                                                if (result.error) {
                                                    setError("Could not sign out. Try again.");
                                                    return;
                                                }
                                                await navigate({
                                                    to: "/login",
                                                    search: {
                                                        next: `/orgs/${encodeURIComponent(props.organizationId)}/api-keys`,
                                                    },
                                                });
                                            })
                                        }
                                    />
                                </div>
                            </AlertBanner>
                        </Show>

                        <Show when={uncertain()}>
                            {(u) => (
                                <AlertBanner tone="warning" role="alert">
                                    <Text as="p" textStyle="bodySmall">
                                        {u().keyId
                                            ? `The reveal for “${u().name}” (${u().prefix}…) was cleared when you left.`
                                            : `Issuance of “${u().name}” could not be confirmed. It may have succeeded.`}{" "}
                                        Inspect the candidate keys below and revoke your unsaved key
                                        before trying again. No automatic retry was made.
                                    </Text>
                                    <Show when={!reviewReady()}>
                                        <Text as="p" textStyle="bodySmall">
                                            Refresh the key list successfully before allowing
                                            another attempt.
                                        </Text>
                                    </Show>
                                    <div>
                                        <Button
                                            type="button"
                                            size="small"
                                            variant="tonal"
                                            label="I checked the list — allow another attempt"
                                            disabled={busy() || restoreRefresh() || !reviewReady()}
                                            onClick={() => {
                                                interruptedAttempts.delete(props.organizationId);
                                                setUncertain(null);
                                            }}
                                        />
                                    </div>
                                </AlertBanner>
                            )}
                        </Show>

                        <Card variant="outlined">
                            <div class={cardBodyClass}>
                                <div class={vstack({ gap: "1", alignItems: "flex-start" })}>
                                    <Text as="h2" textStyle="titleLarge">
                                        Issue an API key
                                    </Text>
                                    <Text as="p" textStyle="bodySmall" class={mutedTextClass}>
                                        If you leave while issuing, check the list and revoke any
                                        key whose value you did not save.
                                    </Text>
                                </div>
                                <form
                                    class={vstack({ gap: "3", alignItems: "stretch" })}
                                    onSubmit={async (event) => {
                                        event.preventDefault();
                                        if (
                                            working ||
                                            restoreRefresh() ||
                                            uncertain() ||
                                            !fresh()
                                        ) {
                                            return;
                                        }
                                        const parsed = createApiKeySchema.safeParse({
                                            name: name(),
                                            scopes: scopes(),
                                            expiresInDays: Number(expiresInDays()),
                                            ...(limited()
                                                ? { projectIds: selectedProjects() }
                                                : {}),
                                        });
                                        if (!parsed.success) {
                                            setError(
                                                "Choose a name, at least one scope, an expiry and (if restricted) 1–50 projects.",
                                            );
                                            return;
                                        }
                                        const input = parsed.data;
                                        const current = epoch;
                                        const pendingAttempt = snapshotAttempt(input.name, keys());
                                        activeAttempt = pendingAttempt;
                                        activeRequest = new AbortController();
                                        await act(async () => {
                                            const result = await issueKey(
                                                props.organizationId,
                                                input,
                                                fetch,
                                                activeRequest!.signal,
                                            );
                                            if (current !== epoch) return;
                                            if (result.kind === "issued") {
                                                shownAttempt = revealNotice(
                                                    pendingAttempt,
                                                    result.key,
                                                );
                                                setRevealed(result.key);
                                                setConfirm(null);
                                                toaster.success({
                                                    title: "API key issued",
                                                    description:
                                                        "Save the key now before dismissing.",
                                                });
                                            } else if (result.kind === "rejected") {
                                                setError(result.message);
                                                if (result.status === 401 || result.status === 403)
                                                    setFresh(false);
                                            } else {
                                                interruptedAttempts.set(
                                                    props.organizationId,
                                                    pendingAttempt,
                                                );
                                                setUncertain(pendingAttempt);
                                                setReviewReady(false);
                                                await refresh();
                                            }
                                        });
                                        activeAttempt = null;
                                        activeRequest = null;
                                    }}
                                >
                                    <fieldset
                                        class={css({
                                            border: "none",
                                            padding: 0,
                                            margin: 0,
                                            minWidth: 0,
                                            display: "flex",
                                            flexDirection: "column",
                                            gap: "3",
                                        })}
                                        disabled={
                                            busy() ||
                                            restoreRefresh() ||
                                            !fresh() ||
                                            uncertain() !== null
                                        }
                                    >
                                        <TextField
                                            variant="outlined"
                                            label="Key name"
                                            name="name"
                                            value={name()}
                                            onValueChange={(details) => setName(details.value)}
                                            required
                                        />
                                        <Select
                                            variant="outlined"
                                            label="Expires in"
                                            value={expiresInDays()}
                                            onValueChange={(details) => {
                                                if (details.value) setExpiresInDays(details.value);
                                            }}
                                            items={[1, 7, 30, 90, 365].map((days) => ({
                                                value: String(days),
                                                label: `Expires in ${days} days`,
                                            }))}
                                        />
                                        <div class={vstack({ gap: "2", alignItems: "flex-start" })}>
                                            <Text as="span" textStyle="labelLarge">
                                                Permissions
                                            </Text>
                                            <For each={SCOPES}>
                                                {([scope, label]) => (
                                                    <label class={checkboxRowClass}>
                                                        <Checkbox
                                                            checked={scopes().includes(scope)}
                                                            disabled={
                                                                limited() &&
                                                                scope === "project:create"
                                                            }
                                                            aria-label={label}
                                                            onCheckedChange={(details) => {
                                                                const checked =
                                                                    details.checked === true;
                                                                setScopes((old) =>
                                                                    checked
                                                                        ? [...old, scope]
                                                                        : old.filter(
                                                                              (v) => v !== scope,
                                                                          ),
                                                                );
                                                            }}
                                                        />
                                                        <span>
                                                            <code>{scope}</code> — {label}
                                                        </span>
                                                    </label>
                                                )}
                                            </For>
                                        </div>
                                        <label class={checkboxRowClass}>
                                            <Checkbox
                                                checked={limited()}
                                                aria-label="Restrict to selected projects"
                                                onCheckedChange={(details) => {
                                                    const checked = details.checked === true;
                                                    setLimited(checked);
                                                    if (checked) {
                                                        setScopes((old) =>
                                                            old.filter(
                                                                (s) => s !== "project:create",
                                                            ),
                                                        );
                                                    }
                                                }}
                                            />
                                            <span>Restrict to selected projects (up to 50)</span>
                                        </label>
                                        <Show when={limited()}>
                                            <div
                                                class={vstack({
                                                    gap: "2",
                                                    alignItems: "flex-start",
                                                })}
                                            >
                                                <Text as="span" textStyle="labelLarge">
                                                    Allowed projects
                                                </Text>
                                                <Show
                                                    when={props.projects.length > 0}
                                                    fallback={
                                                        <Text
                                                            as="p"
                                                            textStyle="bodySmall"
                                                            class={mutedTextClass}
                                                        >
                                                            No projects available. Create a project
                                                            first or use an unrestricted key.
                                                        </Text>
                                                    }
                                                >
                                                    <For each={props.projects}>
                                                        {(project) => (
                                                            <label class={checkboxRowClass}>
                                                                <Checkbox
                                                                    checked={selectedProjects().includes(
                                                                        project.id,
                                                                    )}
                                                                    disabled={
                                                                        selectedProjects().length >=
                                                                            50 &&
                                                                        !selectedProjects().includes(
                                                                            project.id,
                                                                        )
                                                                    }
                                                                    aria-label={project.name}
                                                                    onCheckedChange={(details) => {
                                                                        const checked =
                                                                            details.checked ===
                                                                            true;
                                                                        setSelectedProjects((old) =>
                                                                            checked
                                                                                ? [
                                                                                      ...old,
                                                                                      project.id,
                                                                                  ]
                                                                                : old.filter(
                                                                                      (id) =>
                                                                                          id !==
                                                                                          project.id,
                                                                                  ),
                                                                        );
                                                                    }}
                                                                />
                                                                <span>{project.name}</span>
                                                            </label>
                                                        )}
                                                    </For>
                                                </Show>
                                            </div>
                                        </Show>
                                        <div>
                                            <Button
                                                type="submit"
                                                variant="filled"
                                                label={busy() ? "Issuing…" : "Issue key"}
                                            />
                                        </div>
                                    </fieldset>
                                </form>
                            </div>
                        </Card>
                    </>
                }
            >
                {(rev) => (
                    <Card variant="outlined">
                        <div class={cardBodyClass} role="region" aria-label="New API key">
                            <Text as="p" role="status" textStyle="titleMedium">
                                Save this key now. It cannot be retrieved again. Do not leave until
                                you have saved it.
                            </Text>
                            <div
                                class={hstack({ gap: "2", flexWrap: "wrap", alignItems: "center" })}
                            >
                                <div class={css({ flex: "1 1 20rem" })}>
                                    <TextField
                                        variant="outlined"
                                        label="API key"
                                        value={rev().secret}
                                        readOnly
                                        autocomplete="off"
                                        spellcheck={false}
                                        slotProps={{
                                            input: {
                                                ref: (el: HTMLElement) => {
                                                    if (el instanceof HTMLInputElement) {
                                                        secretInput = el;
                                                    }
                                                },
                                            },
                                        }}
                                    />
                                </div>
                                <CopyButton
                                    value={rev().secret}
                                    onCopy={() =>
                                        toaster.success({ title: "API key copied to clipboard" })
                                    }
                                />
                            </div>
                            <div>
                                <Button
                                    type="button"
                                    variant="filled"
                                    label="I saved it — dismiss"
                                    onClick={() => {
                                        if (secretInput) secretInput.value = "";
                                        shownAttempt = null;
                                        setRevealed(null);
                                        setName("");
                                        setLimited(false);
                                        setScopes(DEFAULT_SCOPES);
                                        setSelectedProjects([]);
                                        void act(refresh);
                                    }}
                                />
                            </div>
                        </div>
                    </Card>
                )}
            </Show>

            <ConfirmDialog
                open={confirm() !== null}
                onOpenChange={(open) => {
                    if (!open) setConfirm(null);
                }}
                icon="warning"
                headline="Revoke API key?"
                body={
                    <Text as="p" textStyle="bodyMedium">
                        Revoke “{confirm()?.name}” ({confirm()?.prefix}…)? This cannot be undone.
                    </Text>
                }
                confirmLabel="Confirm revoke"
                confirmColor="error"
                pending={locked()}
                onConfirm={() => {
                    const target = confirm();
                    if (!target) return;
                    void act(async () => {
                        const lifetime = requestSignal();
                        let result: Awaited<ReturnType<typeof apiRequest>>;
                        try {
                            result = await apiRequest(
                                "DELETE",
                                `/organizations/${encodeURIComponent(props.organizationId)}/api-keys/${encodeURIComponent(target.id)}`,
                                undefined,
                                lifetime.signal,
                            );
                        } finally {
                            lifetime.dispose();
                        }
                        if (!result.ok) {
                            setError(result.message);
                            toaster.error({
                                title: "Could not revoke API key",
                                description: result.message,
                            });
                            return;
                        }
                        queryClient.setQueryData<KeySummary[]>(
                            apiKeysQueryOptions(props.organizationId).queryKey,
                            (old) =>
                                (old ?? []).map((key) =>
                                    key.id === target.id ? { ...key, status: "revoked" } : key,
                                ),
                        );
                        setConfirm(null);
                        toaster.success({
                            title: "API key revoked",
                            description: target.name,
                        });
                        await refresh();
                    });
                }}
            />

            <Show when={keys().length === 0}>
                <Text as="p" textStyle="bodyMedium" class={mutedTextClass}>
                    No API keys yet.
                </Text>
            </Show>

            <ul
                class={css({
                    listStyle: "none",
                    margin: 0,
                    padding: 0,
                    display: "flex",
                    flexDirection: "column",
                    gap: "3",
                })}
            >
                <For each={active()}>{(key) => KeyCard(key)}</For>
            </ul>

            <Show when={other().length > 0}>
                <details class={fieldsetResetClass}>
                    <summary class={css({ cursor: "pointer", fontWeight: "500" })}>
                        Other keys ({other().length})
                    </summary>
                    <ul
                        class={css({
                            listStyle: "none",
                            margin: 0,
                            marginTop: "3",
                            padding: 0,
                            display: "flex",
                            flexDirection: "column",
                            gap: "3",
                        })}
                    >
                        <For each={other()}>{(key) => KeyCard(key)}</For>
                    </ul>
                </details>
            </Show>
        </section>
    );
}
