import { Button } from "@pureform/solid/button";
import { Card } from "@pureform/solid/card";
import { Checkbox } from "@pureform/solid/checkbox";
import { CopyButton } from "@pureform/solid/copy-button";
import { NativeSelect } from "@pureform/solid/native-select";
import { Text } from "@pureform/solid/text";
import { TextField } from "@pureform/solid/text-field";
import { createFileRoute, useNavigate } from "@tanstack/solid-router";
import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import { apiRequest } from "../lib/api";
import {
    attemptCandidate,
    issueKey,
    readKeys,
    requestSignal,
    revealNotice,
    snapshotAttempt,
    type KeyAttempt,
    type KeySummary,
    type RevealedKey,
} from "../lib/api-keys";
import { authClient } from "../lib/auth-client";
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
                    <div class="lp-card-body">
                        <Text as="h1" textStyle="headlineSmall">
                            Access restricted
                        </Text>
                        <Text as="p" textStyle="bodyMedium" class="lp-muted">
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
    const initialInterrupted = interruptedAttempts.get(props.organizationId) ?? null;
    const [keys, setKeys] = createSignal<KeySummary[]>(props.initialKeys);
    const [fresh, setFresh] = createSignal(props.initialFresh);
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
        () => props.initialKeys,
        (nextKeys) => {
            setKeys(nextKeys);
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
                interruptedAttempts.set(props.organizationId, abandoned);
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
                interruptedAttempts.set(props.organizationId, abandoned);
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
        try {
            const nextKeys = await readKeys(props.organizationId);
            if (current !== epoch) return;
            setKeys(nextKeys);
            setReviewReady(true);
        } catch {
            if (current !== epoch) return;
            setError("Could not refresh the key list. Use Refresh keys to try again.");
        }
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
                    <div class="lp-card-body">
                        <div class="lp-row-between">
                            <div class="lp-row">
                                <strong>{key.name}</strong>
                                <code>{key.prefix}…</code>
                                <span
                                    class={
                                        key.status === "active"
                                            ? "lp-pill lp-pill-success"
                                            : "lp-pill lp-pill-tonal"
                                    }
                                >
                                    {key.status}
                                </span>
                            </div>
                            <Button
                                type="button"
                                size="small"
                                variant="tonal"
                                label="Revoke"
                                disabled={locked() || key.status === "revoked"}
                                onClick={() => setConfirm(key)}
                            />
                        </div>
                        <Text as="p" textStyle="bodySmall" class="lp-muted">
                            Scopes: {key.scopes.join(", ")}. Projects:{" "}
                            {key.projectIds?.join(", ") ?? "all"}.
                        </Text>
                        <Text as="p" textStyle="bodySmall" class="lp-muted">
                            Creator: {key.createdBy} · Created: {key.createdAt} · Expires:{" "}
                            {key.expiresAt}
                            {key.lastUsedAt ? ` · Last used: ${key.lastUsedAt}` : ""}
                        </Text>
                        <Show when={uncertain() && attemptCandidate(key, uncertain()!)}>
                            <div class="lp-banner lp-banner-warn">
                                <Text as="span" textStyle="bodySmall">
                                    Candidate for the interrupted reveal. Check the prefix, creator
                                    and creation time before revoking; a matching name alone is not
                                    proof.
                                </Text>
                            </div>
                        </Show>
                    </div>
                </Card>
            </li>
        );
    }

    return (
        <section class="lp-stack" aria-labelledby="api-keys-heading">
            <div class="lp-row-between">
                <div>
                    <Text as="h1" id="api-keys-heading" textStyle="headlineMedium">
                        API keys
                    </Text>
                    <Text as="p" textStyle="bodySmall" class="lp-muted">
                        Keys never exceed their creator's current role. Removing the creator or
                        resetting their password disables their keys.
                    </Text>
                </div>
                <Button
                    type="button"
                    variant="tonal"
                    label="Refresh keys"
                    disabled={locked()}
                    onClick={() => void act(refresh)}
                />
            </div>

            <Show when={error()}>
                {(msg) => (
                    <div role="alert" class="lp-banner lp-banner-error">
                        <Text as="span" textStyle="bodySmall">
                            {msg()}
                        </Text>
                    </div>
                )}
            </Show>

            <Show
                when={revealed()}
                fallback={
                    <>
                        <Show when={!fresh()}>
                            <div class="lp-banner lp-banner-warn">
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
                            </div>
                        </Show>

                        <Show when={uncertain()}>
                            {(u) => (
                                <div role="alert" class="lp-banner lp-banner-warn">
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
                                </div>
                            )}
                        </Show>

                        <Card variant="outlined">
                            <div class="lp-card-body">
                                <Text as="h2" textStyle="titleLarge">
                                    Issue an API key
                                </Text>
                                <Text as="p" textStyle="bodySmall" class="lp-muted">
                                    If you leave while issuing, check the list and revoke any key
                                    whose value you did not save.
                                </Text>
                                <form
                                    class="lp-stack-sm"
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
                                        const trimmedName = name().trim();
                                        const days = Number(expiresInDays());
                                        const chosenScopes = scopes();
                                        const projectIds = limited()
                                            ? selectedProjects()
                                            : undefined;
                                        if (
                                            !trimmedName ||
                                            chosenScopes.length === 0 ||
                                            !Number.isInteger(days) ||
                                            (limited() &&
                                                (!projectIds ||
                                                    projectIds.length === 0 ||
                                                    projectIds.length > 50))
                                        ) {
                                            setError(
                                                "Choose a name, at least one scope, an expiry and (if restricted) 1–50 projects.",
                                            );
                                            return;
                                        }
                                        const input = {
                                            name: trimmedName,
                                            scopes: chosenScopes as (typeof SCOPES)[number][0][],
                                            expiresInDays: days,
                                            ...(projectIds ? { projectIds } : {}),
                                        };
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
                                        class="lp-fieldset lp-stack-sm"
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
                                        <NativeSelect
                                            aria-label="Expires in"
                                            value={expiresInDays()}
                                            onValueChange={(details) =>
                                                setExpiresInDays(details.value)
                                            }
                                            items={[1, 7, 30, 90, 365].map((days) => ({
                                                value: String(days),
                                                label: `Expires in ${days} days`,
                                            }))}
                                        />
                                        <div class="lp-stack-sm">
                                            <Text as="span" textStyle="labelLarge">
                                                Permissions
                                            </Text>
                                            <For each={SCOPES}>
                                                {([scope, label]) => (
                                                    <label class="lp-checkbox-row">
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
                                        <label class="lp-checkbox-row">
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
                                            <div class="lp-stack-sm">
                                                <Text as="span" textStyle="labelLarge">
                                                    Allowed projects
                                                </Text>
                                                <Show
                                                    when={props.projects.length > 0}
                                                    fallback={
                                                        <Text
                                                            as="p"
                                                            textStyle="bodySmall"
                                                            class="lp-muted"
                                                        >
                                                            No projects available. Create a project
                                                            first or use an unrestricted key.
                                                        </Text>
                                                    }
                                                >
                                                    <For each={props.projects}>
                                                        {(project) => (
                                                            <label class="lp-checkbox-row">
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
                        <div class="lp-card-body" role="region" aria-label="New API key">
                            <Text as="p" role="status" textStyle="titleMedium">
                                Save this key now. It cannot be retrieved again. Do not leave until
                                you have saved it.
                            </Text>
                            <div class="lp-row">
                                <input
                                    ref={secretInput}
                                    value={rev().secret}
                                    readonly
                                    autocomplete="off"
                                    spellcheck={false}
                                    style={{
                                        flex: "1 1 20rem",
                                        padding: "0.65rem 0.75rem",
                                        "font-family": "var(--pf-fonts-mono, monospace)",
                                        "border-radius": "0.5rem",
                                        border: "1px solid var(--pf-colors-outline, #74777f)",
                                    }}
                                />
                                <CopyButton value={rev().secret} />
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

            <Show when={confirm()}>
                {(target) => (
                    <div role="group" aria-label="Confirm key revocation" class="lp-banner">
                        <Text as="p" textStyle="bodyMedium">
                            Revoke “{target().name}” ({target().prefix}…)? This cannot be undone.
                        </Text>
                        <div class="lp-row">
                            <Button
                                type="button"
                                variant="filled"
                                label="Confirm revoke"
                                disabled={locked()}
                                onClick={() =>
                                    void act(async () => {
                                        const lifetime = requestSignal();
                                        let result: Awaited<ReturnType<typeof apiRequest>>;
                                        try {
                                            result = await apiRequest(
                                                "DELETE",
                                                `/organizations/${encodeURIComponent(props.organizationId)}/api-keys/${encodeURIComponent(target().id)}`,
                                                undefined,
                                                lifetime.signal,
                                            );
                                        } finally {
                                            lifetime.dispose();
                                        }
                                        if (!result.ok) {
                                            setError(result.message);
                                            return;
                                        }
                                        setKeys((old) =>
                                            old.map((key) =>
                                                key.id === target().id
                                                    ? { ...key, status: "revoked" }
                                                    : key,
                                            ),
                                        );
                                        setConfirm(null);
                                        await refresh();
                                    })
                                }
                            />
                            <Button
                                type="button"
                                variant="tonal"
                                label="Cancel"
                                disabled={locked()}
                                onClick={() => setConfirm(null)}
                            />
                        </div>
                    </div>
                )}
            </Show>

            <Show when={keys().length === 0}>
                <Text as="p" textStyle="bodyMedium" class="lp-muted">
                    No API keys yet.
                </Text>
            </Show>

            <ul class="lp-list-reset">
                <For each={active()}>{(key) => KeyCard(key)}</For>
            </ul>

            <Show when={other().length > 0}>
                <details>
                    <summary>Other keys ({other().length})</summary>
                    <ul class="lp-list-reset" style={{ "margin-top": "0.75rem" }}>
                        <For each={other()}>{(key) => KeyCard(key)}</For>
                    </ul>
                </details>
            </Show>
        </section>
    );
}
