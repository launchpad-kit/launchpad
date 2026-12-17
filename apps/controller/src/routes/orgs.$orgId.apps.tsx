import {
    createAliasSchema,
    createAppSchema,
    createDeploymentSchema,
    type appSchema,
    type appShutdownSchema,
    type artifactSchema,
    type deploymentEventSchema,
    type promotionOperationSchema,
} from "@launchpad-kit/contracts";
import { Button } from "@pureform/solid/button";
import { Card } from "@pureform/solid/card";
import { Checkbox } from "@pureform/solid/checkbox";
import { NativeSelect } from "@pureform/solid/native-select";
import { Tabs } from "@pureform/solid/tabs";
import { Text } from "@pureform/solid/text";
import { TextField } from "@pureform/solid/text-field";
import { createFileRoute, useNavigate } from "@tanstack/solid-router";
import { createEffect, createSignal, For, Show } from "solid-js";
import type { z } from "zod";
import { apiCall, type ApiResult } from "../lib/api";
import { authClient } from "../lib/auth-client";
import { eligibleTargets, routeIntent, type Alias, type Deployment } from "../lib/deployment-apps";
import { canPerform } from "../lib/permissions";
import { getOrganizationViewFn } from "../server/data";

type App = z.infer<typeof appSchema>;
type Operation = z.infer<typeof promotionOperationSchema>;
type DeploymentEvent = z.infer<typeof deploymentEventSchema>;

export const Route = createFileRoute("/orgs/$orgId/apps")({
    remountDeps: ({ params }) => params.orgId,
    loader: ({ params }) => getOrganizationViewFn(params.orgId),
    component: OrganizationApps,
});

function statusPillClass(status: string): string {
    if (status === "succeeded" || status === "active" || status === "bound") {
        return "lp-pill lp-pill-success";
    }
    if (
        status === "failed" ||
        status === "reconciliation-needed" ||
        status === "binding-uncertain" ||
        status === "withdrawal-uncertain" ||
        status === "error"
    ) {
        return "lp-pill lp-pill-error";
    }
    if (status === "shutting-down" || status === "deleting" || status === "warn") {
        return "lp-pill lp-pill-warn";
    }
    return "lp-pill lp-pill-tonal";
}

function OrganizationApps() {
    const view = Route.useLoaderData();
    const navigate = useNavigate();

    const base = () => `/organizations/${encodeURIComponent(view().organization.id)}`;
    const role = () => view().organization.role;
    const canDeploy = () => canPerform(role(), "app:deploy");
    const canDeleteDeployment = () => canPerform(role(), "app:delete");
    const canPromote = () => canPerform(role(), "app:promote");
    const canManageAliases = () => canPerform(role(), "app:alias:manage");
    const canShutdown = () => canPerform(role(), "app:shutdown");
    const canReconcile = () => canPerform(role(), "app:request-reconciliation");

    const [fresh, setFresh] = createSignal(view().keySessionFresh);
    createEffect(
        () => ({ isFresh: view().keySessionFresh, ms: view().keySessionFreshForMs }),
        ({ isFresh, ms }) => {
            setFresh(isFresh);
            if (ms > 0) {
                const timer = setTimeout(() => setFresh(false), ms);
                return () => clearTimeout(timer);
            }
        },
    );

    const [apps, setApps] = createSignal<App[]>(view().apps);
    const [selectedAppId, setSelectedAppId] = createSignal(view().apps[0]?.id ?? "");
    const [projectFilter, setProjectFilter] = createSignal("");
    const [activeTab, setActiveTab] = createSignal("deployments");

    const [appData, setAppData] = createSignal<{
        appId: string;
        deployments: Deployment[];
        aliases: Alias[];
    } | null>(null);
    const [selectedDeploymentId, setSelectedDeploymentId] = createSignal("");
    const [eventsData, setEventsData] = createSignal<{
        deploymentId: string;
        events: DeploymentEvent[];
    } | null>(null);
    const [eventsLoading, setEventsLoading] = createSignal(false);

    const [selectedAliasId, setSelectedAliasId] = createSignal("");
    const [aliasOpsData, setAliasOpsData] = createSignal<{
        aliasId: string;
        operations: Operation[];
    } | null>(null);
    const [promoteTargetId, setPromoteTargetId] = createSignal("");

    const [newAppProjectId, setNewAppProjectId] = createSignal(view().projects[0]?.id ?? "");
    const [newAppSlug, setNewAppSlug] = createSignal("");
    const [archiveFile, setArchiveFile] = createSignal<File | null>(null);
    const [uploadedArtifact, setUploadedArtifact] = createSignal<{
        projectId: string;
        id: string;
    } | null>(null);
    const [artifactInput, setArtifactInput] = createSignal<string | null>(null);
    const [deploySpa, setDeploySpa] = createSignal(false);
    const [deployTtl, setDeployTtl] = createSignal("");
    const [deployUnitsJson, setDeployUnitsJson] = createSignal("");
    const [newAliasSlug, setNewAliasSlug] = createSignal("");

    const [refreshTick, setRefreshTick] = createSignal(0);
    const [pending, setPending] = createSignal(false);
    const [readError, setReadError] = createSignal<string | null>(null);
    const [message, setMessage] = createSignal<{ error?: boolean; text: string } | null>(null);

    let busyLock = false;
    let eventsRequestId = 0;
    const routeKeys = new Map<string, string>();

    const filteredApps = () => {
        const filter = projectFilter();
        return filter ? apps().filter((a) => a.projectId === filter) : apps();
    };
    const selectedApp = () => apps().find((a) => a.id === selectedAppId());
    const deployments = () => {
        const data = appData();
        return data && data.appId === selectedAppId() ? data.deployments : [];
    };
    const aliases = () => {
        const data = appData();
        return data && data.appId === selectedAppId() ? data.aliases : [];
    };
    const selectedDeployment = () => deployments().find((d) => d.id === selectedDeploymentId());
    const deploymentEvents = () => {
        const data = eventsData();
        return data && data.deploymentId === selectedDeploymentId() ? data.events : [];
    };
    const selectedAlias = () => aliases().find((a) => a.id === selectedAliasId());
    const aliasOperations = () => {
        const data = aliasOpsData();
        return data && data.aliasId === selectedAliasId() ? data.operations : [];
    };
    const artifactId = () => {
        const explicit = artifactInput();
        if (explicit !== null) return explicit;
        const app = selectedApp();
        const uploaded = uploadedArtifact();
        return app && uploaded && uploaded.projectId === app.projectId ? uploaded.id : "";
    };
    const appUrl = () => `${base()}/apps/${selectedAppId()}`;

    // Refresh apps list
    createEffect(
        () => ({ tick: refreshTick(), currentBase: base() }),
        ({ tick, currentBase }) => {
            if (tick === 0) return;
            const controller = new AbortController();
            void apiCall<App[]>("GET", `${currentBase}/apps`, { signal: controller.signal }).then(
                (res) => {
                    if (controller.signal.aborted) return;
                    if (res.ok) {
                        setApps(res.data);
                        setReadError(null);
                    } else {
                        setReadError(res.message);
                    }
                },
            );
            return () => controller.abort();
        },
    );

    // Load selected app's deployments & aliases
    createEffect(
        () => ({ id: selectedAppId(), tick: refreshTick(), currentBase: base() }),
        ({ id, currentBase }) => {
            if (!id) {
                setAppData(null);
                return;
            }
            const controller = new AbortController();
            void Promise.all([
                apiCall<Deployment[]>("GET", `${currentBase}/apps/${id}/deployments`, {
                    signal: controller.signal,
                }),
                apiCall<Alias[]>("GET", `${currentBase}/apps/${id}/aliases`, {
                    signal: controller.signal,
                }),
            ]).then(([depRes, aliasRes]) => {
                if (controller.signal.aborted) return;
                if (depRes.ok && aliasRes.ok) {
                    setAppData({ appId: id, deployments: depRes.data, aliases: aliasRes.data });
                    setReadError(null);
                } else {
                    setAppData(null);
                    setReadError(
                        !depRes.ok
                            ? depRes.message
                            : !aliasRes.ok
                              ? aliasRes.message
                              : "Could not load app details.",
                    );
                }
            });
            return () => controller.abort();
        },
    );

    // Load selected deployment's events
    async function loadEvents(deploymentId: string, afterSeq?: string) {
        if (!deploymentId) return;
        const reqId = ++eventsRequestId;
        setEventsLoading(true);
        const query = afterSeq ? `?after=${encodeURIComponent(afterSeq)}&limit=100` : "?limit=100";
        const res = await apiCall<DeploymentEvent[]>(
            "GET",
            `${base()}/deployments/${encodeURIComponent(deploymentId)}/events${query}`,
        );
        if (reqId !== eventsRequestId || selectedDeploymentId() !== deploymentId) return;
        setEventsLoading(false);
        if (!res.ok) {
            setMessage({ error: true, text: res.message });
            return;
        }
        setEventsData((prev) => ({
            deploymentId,
            events:
                afterSeq && prev && prev.deploymentId === deploymentId
                    ? [...prev.events, ...res.data]
                    : res.data,
        }));
    }

    createEffect(
        () => selectedDeploymentId(),
        (depId) => {
            eventsRequestId++;
            setEventsData(null);
            setEventsLoading(false);
            if (!depId) return;
            void loadEvents(depId);
            return () => {
                eventsRequestId++;
            };
        },
    );

    // Load selected alias's operations
    createEffect(
        () => ({ aliasId: selectedAliasId(), tick: refreshTick(), currentBase: base() }),
        ({ aliasId, currentBase }) => {
            if (!aliasId) {
                setAliasOpsData(null);
                return;
            }
            const controller = new AbortController();
            void apiCall<Operation[]>(
                "GET",
                `${currentBase}/aliases/${encodeURIComponent(aliasId)}/operations`,
                { signal: controller.signal },
            ).then((res) => {
                if (controller.signal.aborted) return;
                if (res.ok) setAliasOpsData({ aliasId, operations: res.data });
                else {
                    setAliasOpsData(null);
                    setMessage({ error: true, text: res.message });
                }
            });
            return () => controller.abort();
        },
    );

    async function run<T>(
        work: () => Promise<ApiResult<T>>,
        success: (data: T) => string,
        update = true,
    ) {
        if (busyLock) return false;
        busyLock = true;
        setPending(true);
        setMessage(null);
        try {
            const result = await work();
            if (!result.ok) {
                setMessage({ error: true, text: result.message });
                return false;
            }
            setMessage({ text: success(result.data) });
            if (update) {
                setRefreshTick((n) => n + 1);
            }
            return true;
        } finally {
            busyLock = false;
            setPending(false);
        }
    }

    function routeChange(action: "promote" | "withdraw", target?: string) {
        const alias = selectedAlias();
        if (!alias || (action === "promote" && !target)) return Promise.resolve(false);
        const { method, path, json, fingerprint } = routeIntent(base(), alias, target);
        const idempotencyKey = routeKeys.get(fingerprint) ?? crypto.randomUUID();
        routeKeys.set(fingerprint, idempotencyKey);
        return run(
            () =>
                apiCall<Operation>(method, path, {
                    json,
                    headers: { "idempotency-key": idempotencyKey },
                }),
            (operation) => {
                routeKeys.delete(fingerprint);
                return `Routing operation ${operation.id}: ${operation.status}.`;
            },
        );
    }

    async function requestReconciliation(path: string) {
        await run(
            () => apiCall("POST", path),
            () =>
                "Request recorded for the instance operator. No routing or deployment state changed.",
            false,
        );
    }

    async function reauthenticateForFreshSession() {
        await authClient.signOut();
        await navigate({
            to: "/login",
            search: { next: `/orgs/${encodeURIComponent(view().organization.id)}/apps` },
        });
    }

    const projectName = (projectId: string) =>
        view().projects.find((p) => p.id === projectId)?.name ?? projectId;

    return (
        <div class="lp-stack">
            <div class="lp-row-between">
                <div>
                    <Text as="h1" textStyle="headlineMedium">
                        Apps, Deployments & Aliases
                    </Text>
                    <Text as="p" textStyle="bodySmall" class="lp-muted">
                        Inspect apps, upload archives, queue deployments, stream deployment events,
                        and manage stable alias routing.
                    </Text>
                </div>
                <Button
                    type="button"
                    variant="tonal"
                    label="Refresh"
                    disabled={pending()}
                    onClick={() => setRefreshTick((n) => n + 1)}
                />
            </div>

            <Show when={readError()}>
                {(err) => (
                    <div role="alert" class="lp-banner lp-banner-error">
                        <Text as="span" textStyle="bodySmall">
                            {err()}
                        </Text>
                    </div>
                )}
            </Show>

            <Show when={message()}>
                {(msg) => (
                    <div
                        role={msg().error ? "alert" : "status"}
                        class={msg().error ? "lp-banner lp-banner-error" : "lp-banner"}
                    >
                        <Text as="span" textStyle="bodySmall">
                            {msg().text}
                        </Text>
                    </div>
                )}
            </Show>

            <fieldset class="lp-fieldset" disabled={pending()}>
                <div class="lp-master-detail">
                    {/* Left master pane: App list + Create app */}
                    <div class="lp-stack">
                        <Card variant="outlined">
                            <div class="lp-card-body">
                                <Text as="h2" textStyle="titleMedium">
                                    Apps ({filteredApps().length})
                                </Text>
                                <Show when={view().projects.length > 0}>
                                    <NativeSelect
                                        aria-label="Filter by project"
                                        value={projectFilter()}
                                        onValueChange={(details) => setProjectFilter(details.value)}
                                        items={[
                                            { value: "", label: "All projects" },
                                            ...view().projects.map((p) => ({
                                                value: p.id,
                                                label: p.name,
                                            })),
                                        ]}
                                    />
                                </Show>
                                <Show
                                    when={filteredApps().length > 0}
                                    fallback={
                                        <Text as="p" textStyle="bodySmall" class="lp-muted">
                                            No apps yet.
                                        </Text>
                                    }
                                >
                                    <ul class="lp-list-reset">
                                        <For each={filteredApps()}>
                                            {(item) => (
                                                <li>
                                                    <button
                                                        type="button"
                                                        class="lp-select-item"
                                                        data-selected={
                                                            selectedAppId() === item.id
                                                                ? "true"
                                                                : "false"
                                                        }
                                                        onClick={() => {
                                                            setSelectedAppId(item.id);
                                                            setSelectedDeploymentId("");
                                                            setSelectedAliasId("");
                                                            setArtifactInput(null);
                                                            setMessage(null);
                                                        }}
                                                    >
                                                        <div class="lp-row-between">
                                                            <strong>{item.slug}</strong>
                                                            <span
                                                                class={statusPillClass(item.state)}
                                                            >
                                                                {item.state}
                                                            </span>
                                                        </div>
                                                        <span class="lp-muted">
                                                            {projectName(item.projectId)}
                                                        </span>
                                                    </button>
                                                </li>
                                            )}
                                        </For>
                                    </ul>
                                </Show>
                            </div>
                        </Card>

                        <Show when={canDeploy() && view().projects.length > 0}>
                            <Card variant="outlined">
                                <div class="lp-card-body">
                                    <Text as="h2" textStyle="titleMedium">
                                        Create app
                                    </Text>
                                    <form
                                        class="lp-stack-sm"
                                        onSubmit={async (event) => {
                                            event.preventDefault();
                                            const parsed = createAppSchema.safeParse({
                                                slug: newAppSlug(),
                                            });
                                            if (!parsed.success) {
                                                setMessage({
                                                    error: true,
                                                    text:
                                                        parsed.error.issues[0]?.message ??
                                                        "Invalid app slug.",
                                                });
                                                return;
                                            }
                                            const ok = await run(
                                                () =>
                                                    apiCall<App>(
                                                        "POST",
                                                        `${base()}/projects/${newAppProjectId()}/apps`,
                                                        { json: parsed.data },
                                                    ),
                                                (created) => {
                                                    setSelectedAppId(created.id);
                                                    setSelectedDeploymentId("");
                                                    setSelectedAliasId("");
                                                    return `App ${created.slug} created.`;
                                                },
                                            );
                                            if (ok) setNewAppSlug("");
                                        }}
                                    >
                                        <NativeSelect
                                            aria-label="Project for new app"
                                            value={newAppProjectId()}
                                            onValueChange={(details) =>
                                                setNewAppProjectId(details.value)
                                            }
                                            items={view().projects.map((p) => ({
                                                value: p.id,
                                                label: p.name,
                                            }))}
                                        />
                                        <TextField
                                            variant="outlined"
                                            label="New app slug"
                                            name="slug"
                                            value={newAppSlug()}
                                            onValueChange={(details) =>
                                                setNewAppSlug(details.value)
                                            }
                                            required
                                        />
                                        <div>
                                            <Button
                                                type="submit"
                                                variant="filled"
                                                label="Create app"
                                            />
                                        </div>
                                    </form>
                                </div>
                            </Card>
                        </Show>
                    </div>

                    {/* Right detail pane: Selected App */}
                    <div class="lp-stack">
                        <Show
                            when={selectedApp()}
                            fallback={
                                <Card variant="outlined">
                                    <div class="lp-card-body">
                                        <Text as="p" textStyle="bodyMedium" class="lp-muted">
                                            Select an app to inspect deployments, events, and
                                            aliases.
                                        </Text>
                                    </div>
                                </Card>
                            }
                        >
                            {(app) => (
                                <>
                                    <Card variant="outlined">
                                        <div class="lp-card-body">
                                            <div class="lp-row-between">
                                                <div>
                                                    <div class="lp-row">
                                                        <Text as="h2" textStyle="headlineSmall">
                                                            {app().slug}
                                                        </Text>
                                                        <span class={statusPillClass(app().state)}>
                                                            {app().state}
                                                        </span>
                                                    </div>
                                                    <Text
                                                        as="p"
                                                        textStyle="bodySmall"
                                                        class="lp-muted"
                                                    >
                                                        App ID: <code>{app().id}</code> · Project:{" "}
                                                        {projectName(app().projectId)}
                                                    </Text>
                                                </div>
                                                <Show
                                                    when={
                                                        canShutdown() && app().state !== "deleted"
                                                    }
                                                >
                                                    <Button
                                                        type="button"
                                                        variant="outlined"
                                                        label={
                                                            app().state === "shutting-down"
                                                                ? "Continue shutdown"
                                                                : "Shut down app"
                                                        }
                                                        onClick={() => {
                                                            if (
                                                                window.confirm(
                                                                    `Shut down ${app().slug}? All live aliases must be withdrawn before deployments are deleted.`,
                                                                )
                                                            ) {
                                                                void run(
                                                                    () =>
                                                                        apiCall<
                                                                            z.infer<
                                                                                typeof appShutdownSchema
                                                                            >
                                                                        >("DELETE", appUrl()),
                                                                    (result) =>
                                                                        `App ${result.state}. ${result.withdrawalsQueued} withdrawals and ${result.deletionsQueued} deletions queued.${result.blockedBy.length ? ` Blocked by: ${result.blockedBy.join(", ")}.` : ""}`,
                                                                );
                                                            }
                                                        }}
                                                    />
                                                </Show>
                                            </div>

                                            <Show when={canReconcile() && !fresh()}>
                                                <div class="lp-banner lp-banner-warn">
                                                    <Text as="span" textStyle="bodySmall">
                                                        Requesting operator reconciliation requires
                                                        a sign-in from the last 15 minutes.
                                                    </Text>
                                                    <div>
                                                        <Button
                                                            type="button"
                                                            size="small"
                                                            variant="tonal"
                                                            label="Sign out and sign in again"
                                                            onClick={() =>
                                                                void reauthenticateForFreshSession()
                                                            }
                                                        />
                                                    </div>
                                                </div>
                                            </Show>
                                        </div>
                                    </Card>

                                    <Tabs.Root
                                        value={activeTab()}
                                        onValueChange={(details) => {
                                            if (details.value) setActiveTab(details.value);
                                        }}
                                    >
                                        <Tabs.List aria-label="App sections">
                                            <Tabs.Tab value="deployments">
                                                <Tabs.Label>
                                                    Deployments ({deployments().length})
                                                </Tabs.Label>
                                                <Tabs.Indicator />
                                            </Tabs.Tab>
                                            <Tabs.Tab value="aliases">
                                                <Tabs.Label>
                                                    Aliases ({aliases().length})
                                                </Tabs.Label>
                                                <Tabs.Indicator />
                                            </Tabs.Tab>
                                            <Show when={canDeploy() && app().state === "active"}>
                                                <Tabs.Tab value="deploy">
                                                    <Tabs.Label>Upload & Deploy</Tabs.Label>
                                                    <Tabs.Indicator />
                                                </Tabs.Tab>
                                            </Show>
                                        </Tabs.List>

                                        {/* Deployments + Events Tab */}
                                        <Tabs.Content value="deployments">
                                            <div class="lp-stack" style={{ "margin-top": "1rem" }}>
                                                <Card variant="outlined">
                                                    <div class="lp-card-body">
                                                        <Text as="h3" textStyle="titleMedium">
                                                            Deployment history
                                                        </Text>
                                                        <Show
                                                            when={deployments().length > 0}
                                                            fallback={
                                                                <Text
                                                                    as="p"
                                                                    textStyle="bodySmall"
                                                                    class="lp-muted"
                                                                >
                                                                    No deployments yet.
                                                                </Text>
                                                            }
                                                        >
                                                            <div class="lp-table-wrap">
                                                                <table class="lp-table">
                                                                    <thead>
                                                                        <tr>
                                                                            <th>Deployment</th>
                                                                            <th>Status</th>
                                                                            <th>Expires</th>
                                                                            <th>Actions</th>
                                                                        </tr>
                                                                    </thead>
                                                                    <tbody>
                                                                        <For each={deployments()}>
                                                                            {(dep) => (
                                                                                <tr>
                                                                                    <td>
                                                                                        <div>
                                                                                            <code>
                                                                                                {dep.id.slice(
                                                                                                    0,
                                                                                                    8,
                                                                                                )}
                                                                                            </code>
                                                                                            {dep.spa
                                                                                                ? " · SPA"
                                                                                                : ""}
                                                                                        </div>
                                                                                        <div class="lp-muted">
                                                                                            {
                                                                                                dep.hostname
                                                                                            }
                                                                                        </div>
                                                                                        <Show
                                                                                            when={
                                                                                                dep.failureCode
                                                                                            }
                                                                                        >
                                                                                            <div class="lp-muted">
                                                                                                {
                                                                                                    dep.failureCode
                                                                                                }
                                                                                                {dep.failureMessage
                                                                                                    ? `: ${dep.failureMessage}`
                                                                                                    : ""}
                                                                                            </div>
                                                                                        </Show>
                                                                                    </td>
                                                                                    <td>
                                                                                        <div class="lp-row">
                                                                                            <span
                                                                                                class={statusPillClass(
                                                                                                    dep.status,
                                                                                                )}
                                                                                            >
                                                                                                {
                                                                                                    dep.status
                                                                                                }
                                                                                            </span>
                                                                                            <span class="lp-pill lp-pill-tonal">
                                                                                                {
                                                                                                    dep.desiredState
                                                                                                }
                                                                                            </span>
                                                                                        </div>
                                                                                    </td>
                                                                                    <td>
                                                                                        {
                                                                                            dep.expiresAt
                                                                                        }
                                                                                    </td>
                                                                                    <td>
                                                                                        <div class="lp-row">
                                                                                            <Button
                                                                                                type="button"
                                                                                                size="small"
                                                                                                variant={
                                                                                                    selectedDeploymentId() ===
                                                                                                    dep.id
                                                                                                        ? "filled"
                                                                                                        : "tonal"
                                                                                                }
                                                                                                label="Events"
                                                                                                onClick={() =>
                                                                                                    setSelectedDeploymentId(
                                                                                                        dep.id,
                                                                                                    )
                                                                                                }
                                                                                            />
                                                                                            <Show
                                                                                                when={
                                                                                                    dep.status ===
                                                                                                        "succeeded" &&
                                                                                                    dep.desiredState ===
                                                                                                        "active"
                                                                                                }
                                                                                            >
                                                                                                <a
                                                                                                    href={`https://${dep.hostname}`}
                                                                                                    target="_blank"
                                                                                                    rel="noopener noreferrer"
                                                                                                >
                                                                                                    Preview
                                                                                                </a>
                                                                                            </Show>
                                                                                            <Show
                                                                                                when={
                                                                                                    canDeleteDeployment() &&
                                                                                                    dep.desiredState ===
                                                                                                        "active" &&
                                                                                                    [
                                                                                                        "succeeded",
                                                                                                        "failed",
                                                                                                        "cancelled",
                                                                                                    ].includes(
                                                                                                        dep.status,
                                                                                                    )
                                                                                                }
                                                                                            >
                                                                                                <Button
                                                                                                    type="button"
                                                                                                    size="small"
                                                                                                    variant="outlined"
                                                                                                    label="Delete"
                                                                                                    onClick={() => {
                                                                                                        if (
                                                                                                            window.confirm(
                                                                                                                `Delete deployment ${dep.id}? Pinned deployments cannot be deleted.`,
                                                                                                            )
                                                                                                        ) {
                                                                                                            void run(
                                                                                                                () =>
                                                                                                                    apiCall(
                                                                                                                        "DELETE",
                                                                                                                        `${base()}/deployments/${dep.id}`,
                                                                                                                    ),
                                                                                                                () =>
                                                                                                                    "Deletion queued.",
                                                                                                            );
                                                                                                        }
                                                                                                    }}
                                                                                                />
                                                                                            </Show>
                                                                                            <Show
                                                                                                when={
                                                                                                    canReconcile() &&
                                                                                                    (dep.status ===
                                                                                                        "reconciliation-needed" ||
                                                                                                        dep.desiredState ===
                                                                                                            "deleting")
                                                                                                }
                                                                                            >
                                                                                                <Button
                                                                                                    type="button"
                                                                                                    size="small"
                                                                                                    variant="tonal"
                                                                                                    label="Request review"
                                                                                                    disabled={
                                                                                                        !fresh()
                                                                                                    }
                                                                                                    onClick={() =>
                                                                                                        void requestReconciliation(
                                                                                                            `${base()}/deployments/${dep.id}/reconciliation-requests`,
                                                                                                        )
                                                                                                    }
                                                                                                />
                                                                                            </Show>
                                                                                        </div>
                                                                                    </td>
                                                                                </tr>
                                                                            )}
                                                                        </For>
                                                                    </tbody>
                                                                </table>
                                                            </div>
                                                        </Show>
                                                    </div>
                                                </Card>

                                                <Show when={selectedDeployment()}>
                                                    {(dep) => (
                                                        <Card variant="outlined">
                                                            <div class="lp-card-body">
                                                                <div class="lp-row-between">
                                                                    <div>
                                                                        <Text
                                                                            as="h3"
                                                                            textStyle="titleMedium"
                                                                        >
                                                                            Deployment events ·{" "}
                                                                            <code>
                                                                                {dep().id.slice(
                                                                                    0,
                                                                                    8,
                                                                                )}
                                                                            </code>
                                                                        </Text>
                                                                        <Text
                                                                            as="p"
                                                                            textStyle="bodySmall"
                                                                            class="lp-muted"
                                                                        >
                                                                            Created:{" "}
                                                                            {dep().createdAt}
                                                                            {dep().finishedAt
                                                                                ? ` · Finished: ${dep().finishedAt}`
                                                                                : ""}
                                                                        </Text>
                                                                    </div>
                                                                    <Button
                                                                        type="button"
                                                                        size="small"
                                                                        variant="tonal"
                                                                        label={
                                                                            eventsLoading()
                                                                                ? "Loading…"
                                                                                : "Load newer events"
                                                                        }
                                                                        disabled={eventsLoading()}
                                                                        onClick={() =>
                                                                            void loadEvents(
                                                                                dep().id,
                                                                                deploymentEvents().at(
                                                                                    -1,
                                                                                )?.seq,
                                                                            )
                                                                        }
                                                                    />
                                                                </div>
                                                                <div class="lp-events-log">
                                                                    <Show
                                                                        when={
                                                                            deploymentEvents()
                                                                                .length > 0
                                                                        }
                                                                        fallback={
                                                                            <Text
                                                                                as="p"
                                                                                textStyle="bodySmall"
                                                                                class="lp-muted"
                                                                            >
                                                                                No events recorded
                                                                                yet.
                                                                            </Text>
                                                                        }
                                                                    >
                                                                        <For
                                                                            each={deploymentEvents()}
                                                                        >
                                                                            {(ev) => (
                                                                                <div class="lp-row">
                                                                                    <code>
                                                                                        #{ev.seq}
                                                                                    </code>
                                                                                    <span
                                                                                        class={statusPillClass(
                                                                                            ev.level,
                                                                                        )}
                                                                                    >
                                                                                        {ev.level}
                                                                                    </span>
                                                                                    <code>
                                                                                        {ev.phase}
                                                                                    </code>
                                                                                    <span>
                                                                                        {ev.message}
                                                                                    </span>
                                                                                    <span class="lp-muted">
                                                                                        {
                                                                                            ev.createdAt
                                                                                        }
                                                                                    </span>
                                                                                </div>
                                                                            )}
                                                                        </For>
                                                                    </Show>
                                                                </div>
                                                            </div>
                                                        </Card>
                                                    )}
                                                </Show>
                                            </div>
                                        </Tabs.Content>

                                        {/* Aliases + Operations Tab */}
                                        <Tabs.Content value="aliases">
                                            <div class="lp-stack" style={{ "margin-top": "1rem" }}>
                                                <Card variant="outlined">
                                                    <div class="lp-card-body">
                                                        <Text as="h3" textStyle="titleMedium">
                                                            Stable aliases
                                                        </Text>
                                                        <Show
                                                            when={aliases().length > 0}
                                                            fallback={
                                                                <Text
                                                                    as="p"
                                                                    textStyle="bodySmall"
                                                                    class="lp-muted"
                                                                >
                                                                    No aliases reserved yet.
                                                                </Text>
                                                            }
                                                        >
                                                            <ul class="lp-list-reset">
                                                                <For each={aliases()}>
                                                                    {(item) => (
                                                                        <li>
                                                                            <button
                                                                                type="button"
                                                                                class="lp-select-item"
                                                                                data-selected={
                                                                                    selectedAliasId() ===
                                                                                    item.id
                                                                                        ? "true"
                                                                                        : "false"
                                                                                }
                                                                                onClick={() => {
                                                                                    setSelectedAliasId(
                                                                                        item.id,
                                                                                    );
                                                                                    setPromoteTargetId(
                                                                                        "",
                                                                                    );
                                                                                }}
                                                                            >
                                                                                <div class="lp-row-between">
                                                                                    <strong>
                                                                                        {item.slug}
                                                                                    </strong>
                                                                                    <span
                                                                                        class={statusPillClass(
                                                                                            item.state,
                                                                                        )}
                                                                                    >
                                                                                        {item.state}
                                                                                    </span>
                                                                                </div>
                                                                                <span class="lp-muted">
                                                                                    {item.hostname}{" "}
                                                                                    · gen{" "}
                                                                                    {
                                                                                        item.committedGeneration
                                                                                    }
                                                                                    /
                                                                                    {
                                                                                        item.reservedGeneration
                                                                                    }{" "}
                                                                                    · target{" "}
                                                                                    {item.targetDeploymentId?.slice(
                                                                                        0,
                                                                                        8,
                                                                                    ) ?? "none"}
                                                                                </span>
                                                                            </button>
                                                                        </li>
                                                                    )}
                                                                </For>
                                                            </ul>
                                                        </Show>

                                                        <Show
                                                            when={
                                                                canManageAliases() &&
                                                                app().state === "active"
                                                            }
                                                        >
                                                            <form
                                                                class="lp-row"
                                                                onSubmit={async (event) => {
                                                                    event.preventDefault();
                                                                    const parsed =
                                                                        createAliasSchema.safeParse(
                                                                            {
                                                                                slug: newAliasSlug(),
                                                                            },
                                                                        );
                                                                    if (!parsed.success) {
                                                                        setMessage({
                                                                            error: true,
                                                                            text:
                                                                                parsed.error
                                                                                    .issues[0]
                                                                                    ?.message ??
                                                                                "Invalid alias slug.",
                                                                        });
                                                                        return;
                                                                    }
                                                                    const ok = await run(
                                                                        () =>
                                                                            apiCall<Alias>(
                                                                                "POST",
                                                                                `${appUrl()}/aliases`,
                                                                                {
                                                                                    json: parsed.data,
                                                                                },
                                                                            ),
                                                                        (created) =>
                                                                            `Reserved ${created.hostname}. It has no target.`,
                                                                    );
                                                                    if (ok) setNewAliasSlug("");
                                                                }}
                                                            >
                                                                <TextField
                                                                    variant="outlined"
                                                                    label="New alias slug"
                                                                    name="aliasSlug"
                                                                    value={newAliasSlug()}
                                                                    onValueChange={(details) =>
                                                                        setNewAliasSlug(
                                                                            details.value,
                                                                        )
                                                                    }
                                                                    required
                                                                />
                                                                <Button
                                                                    type="submit"
                                                                    variant="tonal"
                                                                    label="Create unbound alias"
                                                                />
                                                            </form>
                                                        </Show>
                                                    </div>
                                                </Card>

                                                <Show when={selectedAlias()}>
                                                    {(alias) => (
                                                        <Card variant="outlined">
                                                            <div class="lp-card-body">
                                                                <Text
                                                                    as="h3"
                                                                    textStyle="titleMedium"
                                                                >
                                                                    {alias().slug} routing controls
                                                                    & history
                                                                </Text>
                                                                <Show
                                                                    when={
                                                                        app().state === "active" &&
                                                                        (alias().state ===
                                                                            "bound" ||
                                                                            alias().state ===
                                                                                "unbound")
                                                                    }
                                                                >
                                                                    <Show when={canPromote()}>
                                                                        <form
                                                                            class="lp-row"
                                                                            onSubmit={(event) => {
                                                                                event.preventDefault();
                                                                                const id =
                                                                                    promoteTargetId();
                                                                                if (!id) return;
                                                                                if (
                                                                                    window.confirm(
                                                                                        `Point ${alias().hostname} at deployment ${id}?`,
                                                                                    )
                                                                                ) {
                                                                                    void routeChange(
                                                                                        "promote",
                                                                                        id,
                                                                                    );
                                                                                }
                                                                            }}
                                                                        >
                                                                            <NativeSelect
                                                                                aria-label="Target deployment"
                                                                                value={promoteTargetId()}
                                                                                onValueChange={(
                                                                                    details,
                                                                                ) =>
                                                                                    setPromoteTargetId(
                                                                                        details.value,
                                                                                    )
                                                                                }
                                                                                items={[
                                                                                    {
                                                                                        value: "",
                                                                                        label: "Choose deployment (or retained release to roll back)",
                                                                                    },
                                                                                    ...eligibleTargets(
                                                                                        alias(),
                                                                                        deployments(),
                                                                                    ).map((d) => ({
                                                                                        value: d.id,
                                                                                        label: `${d.hostname} — ${d.createdAt}`,
                                                                                    })),
                                                                                ]}
                                                                            />
                                                                            <Button
                                                                                type="submit"
                                                                                variant="filled"
                                                                                label={`Promote to ${alias().slug}`}
                                                                                disabled={
                                                                                    !promoteTargetId()
                                                                                }
                                                                            />
                                                                        </form>
                                                                    </Show>
                                                                    <Show when={canManageAliases()}>
                                                                        <div>
                                                                            <Button
                                                                                type="button"
                                                                                variant="outlined"
                                                                                label="Withdraw alias permanently"
                                                                                onClick={() => {
                                                                                    if (
                                                                                        window.confirm(
                                                                                            `Permanently withdraw ${alias().hostname}? Its hostname cannot be reused.`,
                                                                                        )
                                                                                    ) {
                                                                                        void routeChange(
                                                                                            "withdraw",
                                                                                        );
                                                                                    }
                                                                                }}
                                                                            />
                                                                        </div>
                                                                    </Show>
                                                                </Show>

                                                                <Show
                                                                    when={
                                                                        aliasOperations().length > 0
                                                                    }
                                                                    fallback={
                                                                        <Text
                                                                            as="p"
                                                                            textStyle="bodySmall"
                                                                            class="lp-muted"
                                                                        >
                                                                            No routing operations
                                                                            yet.
                                                                        </Text>
                                                                    }
                                                                >
                                                                    <div class="lp-table-wrap">
                                                                        <table class="lp-table">
                                                                            <thead>
                                                                                <tr>
                                                                                    <th>Gen</th>
                                                                                    <th>Action</th>
                                                                                    <th>Status</th>
                                                                                    <th>Target</th>
                                                                                    <th>Action</th>
                                                                                </tr>
                                                                            </thead>
                                                                            <tbody>
                                                                                <For
                                                                                    each={aliasOperations()}
                                                                                >
                                                                                    {(op) => (
                                                                                        <tr>
                                                                                            <td>
                                                                                                <code>
                                                                                                    {
                                                                                                        op.generation
                                                                                                    }
                                                                                                </code>
                                                                                            </td>
                                                                                            <td>
                                                                                                {
                                                                                                    op.action
                                                                                                }
                                                                                            </td>
                                                                                            <td>
                                                                                                <span
                                                                                                    class={statusPillClass(
                                                                                                        op.status,
                                                                                                    )}
                                                                                                >
                                                                                                    {
                                                                                                        op.status
                                                                                                    }
                                                                                                </span>
                                                                                            </td>
                                                                                            <td>
                                                                                                <code>
                                                                                                    {op.desiredTargetDeploymentId?.slice(
                                                                                                        0,
                                                                                                        8,
                                                                                                    ) ??
                                                                                                        "none"}
                                                                                                </code>
                                                                                            </td>
                                                                                            <td>
                                                                                                <Show
                                                                                                    when={
                                                                                                        canReconcile() &&
                                                                                                        op.status ===
                                                                                                            "reconciliation-needed"
                                                                                                    }
                                                                                                >
                                                                                                    <Button
                                                                                                        type="button"
                                                                                                        size="small"
                                                                                                        variant="tonal"
                                                                                                        label="Request review"
                                                                                                        disabled={
                                                                                                            !fresh()
                                                                                                        }
                                                                                                        onClick={() =>
                                                                                                            void requestReconciliation(
                                                                                                                `${base()}/promotion-operations/${op.id}/reconciliation-requests`,
                                                                                                            )
                                                                                                        }
                                                                                                    />
                                                                                                </Show>
                                                                                            </td>
                                                                                        </tr>
                                                                                    )}
                                                                                </For>
                                                                            </tbody>
                                                                        </table>
                                                                    </div>
                                                                </Show>
                                                            </div>
                                                        </Card>
                                                    )}
                                                </Show>
                                            </div>
                                        </Tabs.Content>

                                        {/* Upload & Deploy Tab (deployer+) */}
                                        <Show when={canDeploy() && app().state === "active"}>
                                            <Tabs.Content value="deploy">
                                                <div
                                                    class="lp-two-col"
                                                    style={{ "margin-top": "1rem" }}
                                                >
                                                    <Card variant="outlined">
                                                        <div class="lp-card-body">
                                                            <Text as="h3" textStyle="titleMedium">
                                                                1. Upload archive (.tar.gz)
                                                            </Text>
                                                            <form
                                                                class="lp-stack-sm"
                                                                onSubmit={(event) => {
                                                                    event.preventDefault();
                                                                    const file = archiveFile();
                                                                    if (!file || file.size === 0)
                                                                        return;
                                                                    void run(
                                                                        () =>
                                                                            apiCall<
                                                                                z.infer<
                                                                                    typeof artifactSchema
                                                                                >
                                                                            >(
                                                                                "POST",
                                                                                `${base()}/projects/${app().projectId}/artifacts`,
                                                                                {
                                                                                    raw: {
                                                                                        body: file,
                                                                                        contentType:
                                                                                            "application/gzip",
                                                                                    },
                                                                                },
                                                                            ),
                                                                        (uploaded) => {
                                                                            setUploadedArtifact({
                                                                                projectId:
                                                                                    app().projectId,
                                                                                id: uploaded.id,
                                                                            });
                                                                            setArtifactInput(null);
                                                                            return `Archive ${uploaded.id} ready to deploy${uploaded.reused ? " (reused)" : ""}.`;
                                                                        },
                                                                        false,
                                                                    );
                                                                }}
                                                            >
                                                                <input
                                                                    class="lp-input-file"
                                                                    type="file"
                                                                    accept=".tar.gz,.tgz,application/gzip"
                                                                    onChange={(event) =>
                                                                        setArchiveFile(
                                                                            event.currentTarget
                                                                                .files?.[0] ?? null,
                                                                        )
                                                                    }
                                                                    required
                                                                />
                                                                <div>
                                                                    <Button
                                                                        type="submit"
                                                                        variant="tonal"
                                                                        label="Upload archive"
                                                                        disabled={!archiveFile()}
                                                                    />
                                                                </div>
                                                            </form>
                                                        </div>
                                                    </Card>

                                                    <Card variant="outlined">
                                                        <div class="lp-card-body">
                                                            <Text as="h3" textStyle="titleMedium">
                                                                2. Queue deployment
                                                            </Text>
                                                            <form
                                                                class="lp-stack-sm"
                                                                onSubmit={(event) => {
                                                                    event.preventDefault();
                                                                    const unitsText =
                                                                        deployUnitsJson().trim();
                                                                    let parsedUnits: unknown;
                                                                    if (unitsText.length > 0) {
                                                                        try {
                                                                            parsedUnits =
                                                                                JSON.parse(
                                                                                    unitsText,
                                                                                );
                                                                        } catch {
                                                                            setMessage({
                                                                                error: true,
                                                                                text: "Units must be valid JSON.",
                                                                            });
                                                                            return;
                                                                        }
                                                                    }
                                                                    const parsed =
                                                                        createDeploymentSchema.safeParse(
                                                                            {
                                                                                artifactId:
                                                                                    artifactId(),
                                                                                spa: deploySpa(),
                                                                                ...(deployTtl().trim()
                                                                                    ? {
                                                                                          ttl: deployTtl().trim(),
                                                                                      }
                                                                                    : {}),
                                                                                ...(unitsText.length >
                                                                                0
                                                                                    ? {
                                                                                          units: parsedUnits,
                                                                                      }
                                                                                    : {}),
                                                                            },
                                                                        );
                                                                    if (!parsed.success) {
                                                                        setMessage({
                                                                            error: true,
                                                                            text: parsed.error.issues
                                                                                .map(
                                                                                    (i) =>
                                                                                        `${i.path.join(".") || "input"}: ${i.message}`,
                                                                                )
                                                                                .join("; "),
                                                                        });
                                                                        return;
                                                                    }
                                                                    void run(
                                                                        () =>
                                                                            apiCall<Deployment>(
                                                                                "POST",
                                                                                `${appUrl()}/deployments`,
                                                                                {
                                                                                    json: parsed.data,
                                                                                },
                                                                            ),
                                                                        (created) => {
                                                                            setActiveTab(
                                                                                "deployments",
                                                                            );
                                                                            setSelectedDeploymentId(
                                                                                created.id,
                                                                            );
                                                                            return `Deployment ${created.id}: ${created.status}. No alias was moved.`;
                                                                        },
                                                                    );
                                                                }}
                                                            >
                                                                <TextField
                                                                    variant="outlined"
                                                                    label="Artifact ID"
                                                                    name="artifactId"
                                                                    value={artifactId()}
                                                                    onValueChange={(details) =>
                                                                        setArtifactInput(
                                                                            details.value,
                                                                        )
                                                                    }
                                                                    required
                                                                />
                                                                <TextField
                                                                    variant="outlined"
                                                                    label="Retention TTL (optional, e.g. 7d, 24h)"
                                                                    name="ttl"
                                                                    value={deployTtl()}
                                                                    onValueChange={(details) =>
                                                                        setDeployTtl(details.value)
                                                                    }
                                                                />
                                                                <label class="lp-checkbox-row">
                                                                    <Checkbox
                                                                        checked={deploySpa()}
                                                                        onCheckedChange={(
                                                                            details,
                                                                        ) =>
                                                                            setDeploySpa(
                                                                                details.checked ===
                                                                                    true,
                                                                            )
                                                                        }
                                                                        aria-label="Single-page application fallback"
                                                                    />
                                                                    <span>
                                                                        Single-page application
                                                                        fallback
                                                                    </span>
                                                                </label>
                                                                <TextField
                                                                    variant="outlined"
                                                                    label="Multi-unit config JSON (optional)"
                                                                    name="units"
                                                                    value={deployUnitsJson()}
                                                                    onValueChange={(details) =>
                                                                        setDeployUnitsJson(
                                                                            details.value,
                                                                        )
                                                                    }
                                                                />
                                                                <div>
                                                                    <Button
                                                                        type="submit"
                                                                        variant="filled"
                                                                        label="Deploy to a new preview URL"
                                                                    />
                                                                </div>
                                                            </form>
                                                        </div>
                                                    </Card>
                                                </div>
                                            </Tabs.Content>
                                        </Show>
                                    </Tabs.Root>
                                </>
                            )}
                        </Show>
                    </div>
                </div>
            </fieldset>
        </div>
    );
}
