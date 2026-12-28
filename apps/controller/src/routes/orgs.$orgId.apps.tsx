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
import { MaterialSymbol } from "@pureform/icons-material-symbols/solid";
import { Button } from "@pureform/solid-web/button";
import { Card } from "@pureform/solid-web/card";
import { Checkbox } from "@pureform/solid-web/checkbox";
import { FileUpload } from "@pureform/solid-web/file-upload";
import { IconButton } from "@pureform/solid-web/icon-button";
import { List } from "@pureform/solid-web/list";
import { ListItem } from "@pureform/solid-web/list-item";
import { Select } from "@pureform/solid-web/select";
import { Table } from "@pureform/solid-web/table";
import { Tabs } from "@pureform/solid-web/tabs";
import { Text } from "@pureform/solid-web/text";
import { TextArea } from "@pureform/solid-web/text-area";
import { TextField } from "@pureform/solid-web/text-field";
import { useQuery, useQueryClient } from "@tanstack/solid-query";
import { createFileRoute, useNavigate } from "@tanstack/solid-router";
import { createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js";
import type { z } from "zod";
import { css } from "../../styled-system/css";
import { flex, grid, hstack, vstack } from "../../styled-system/patterns";
import { RuntimeSettingsPanel } from "../components/runtime-settings-panel";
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
    tableActionCellClass,
    tableCellClass,
    tableCellStackClass,
    tableRootClass,
    tableWrapClass,
    toneForStatus,
    type ActionMenuItem,
    type SemanticTone,
} from "../components/ui";
import { apiCall, type ApiResult } from "../lib/api";
import { authClient } from "../lib/auth-client";
import { eligibleTargets, routeIntent, type Alias, type Deployment } from "../lib/deployment-apps";
import { canPerform } from "../lib/permissions";
import {
    aliasOperationsQueryOptions,
    appDetailsQueryOptions,
    organizationAppsQueryOptions,
} from "../lib/queries";
import { toaster } from "../lib/toaster";
import { getOrganizationViewFn } from "../server/data";

type App = z.infer<typeof appSchema>;
type Operation = z.infer<typeof promotionOperationSchema>;
type DeploymentEvent = z.infer<typeof deploymentEventSchema>;

type PendingConfirm = {
    headline: string;
    body: string;
    confirmLabel: string;
    confirmColor?: SemanticTone;
    onConfirm: () => void | Promise<void>;
};

export const Route = createFileRoute("/orgs/$orgId/apps")({
    remountDeps: ({ params }) => params.orgId,
    loader: async ({ params, context }) => {
        const data = await getOrganizationViewFn(params.orgId);
        context.queryClient.setQueryData(
            organizationAppsQueryOptions(data.organization.id).queryKey,
            data.apps,
        );
        return data;
    },
    component: OrganizationApps,
});

function OrganizationApps() {
    const view = Route.useLoaderData();
    const navigate = useNavigate();
    const queryClient = useQueryClient();

    const orgId = () => view().organization.id;
    const base = () => `/organizations/${encodeURIComponent(orgId())}`;
    const role = () => view().organization.role;
    const canDeploy = () => canPerform(role(), "app:deploy");
    const canDeleteDeployment = () => canPerform(role(), "app:delete");
    const canPromote = () => canPerform(role(), "app:promote");
    const canManageAliases = () => canPerform(role(), "app:alias:manage");
    const canShutdown = () => canPerform(role(), "app:shutdown");
    const canReconcile = () => canPerform(role(), "app:request-reconciliation");

    const [fresh, setFresh] = createSignal(untrack(() => view().keySessionFresh));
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

    const [selectedAppId, setSelectedAppId] = createSignal(untrack(() => view().apps[0]?.id ?? ""));
    const [projectFilter, setProjectFilter] = createSignal("__all__");
    const [activeTab, setActiveTab] = createSignal("deployments");

    const [selectedDeploymentId, setSelectedDeploymentId] = createSignal("");
    const [eventsData, setEventsData] = createSignal<{
        deploymentId: string;
        events: DeploymentEvent[];
    } | null>(null);
    const [eventsLoading, setEventsLoading] = createSignal(false);

    const [selectedAliasId, setSelectedAliasId] = createSignal("");
    const [promoteTargetId, setPromoteTargetId] = createSignal("");

    const [newAppProjectId, setNewAppProjectId] = createSignal(
        untrack(() => view().projects[0]?.id ?? ""),
    );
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
    const [newCustomDomain, setNewCustomDomain] = createSignal("");
    const [domainPromoteTargets, setDomainPromoteTargets] = createSignal<Record<string, string>>(
        {},
    );

    const [pending, setPending] = createSignal(false);
    const [message, setMessage] = createSignal<{ error?: boolean; text: string } | null>(null);
    const [confirmAction, setConfirmAction] = createSignal<PendingConfirm | null>(null);

    let busyLock = false;
    let eventsRequestId = 0;
    const routeKeys = new Map<string, string>();

    const appsQuery = useQuery(() => organizationAppsQueryOptions(orgId(), view().apps));
    const appDetailsQuery = useQuery(() => appDetailsQueryOptions(orgId(), selectedAppId()));
    const aliasOpsQuery = useQuery(() => aliasOperationsQueryOptions(orgId(), selectedAliasId()));

    const apps = () => (appsQuery.isSuccess ? appsQuery.data : view().apps);
    const readError = () =>
        appsQuery.error?.message ??
        appDetailsQuery.error?.message ??
        aliasOpsQuery.error?.message ??
        null;
    const isRefreshing = () =>
        appsQuery.fetchStatus === "fetching" ||
        appDetailsQuery.fetchStatus === "fetching" ||
        aliasOpsQuery.fetchStatus === "fetching";

    const archiveFiles = createMemo(() => {
        const file = archiveFile();
        return file ? [file] : [];
    });

    const filteredApps = () => {
        const filter = projectFilter();
        return filter && filter !== "__all__"
            ? apps().filter((a) => a.projectId === filter)
            : apps();
    };
    const selectedApp = () => apps().find((a) => a.id === selectedAppId());
    const deployments = () => {
        if (!appDetailsQuery.isSuccess) return [];
        const data = appDetailsQuery.data;
        return data && data.appId === selectedAppId() ? data.deployments : [];
    };
    const aliases = () => {
        if (!appDetailsQuery.isSuccess) return [];
        const data = appDetailsQuery.data;
        return data && data.appId === selectedAppId() ? data.aliases : [];
    };
    const customDomains = () => {
        if (!appDetailsQuery.isSuccess) return [];
        const data = appDetailsQuery.data;
        return data && data.appId === selectedAppId() ? data.customDomains : [];
    };
    const customDomainsError = () => {
        if (!appDetailsQuery.isSuccess) return null;
        const data = appDetailsQuery.data;
        return data && data.appId === selectedAppId() ? data.customDomainsError : null;
    };
    const selectedDeployment = () => deployments().find((d) => d.id === selectedDeploymentId());
    const deploymentEvents = () => {
        const data = eventsData();
        return data && data.deploymentId === selectedDeploymentId() ? data.events : [];
    };
    const selectedAlias = () => aliases().find((a) => a.id === selectedAliasId());
    const aliasOperations = () => {
        if (!aliasOpsQuery.isSuccess) return [];
        const data = aliasOpsQuery.data;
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

    async function refreshAll() {
        await queryClient.invalidateQueries({ queryKey: ["orgs", orgId()] });
    }

    // Load selected deployment's events
    async function loadEvents(deploymentId: string, afterSeq?: string, orgBase = base()) {
        if (!deploymentId) return;
        const reqId = ++eventsRequestId;
        setEventsLoading(true);
        const query = afterSeq ? `?after=${encodeURIComponent(afterSeq)}&limit=100` : "?limit=100";
        const res = await apiCall<DeploymentEvent[]>(
            "GET",
            `${orgBase}/deployments/${encodeURIComponent(deploymentId)}/events${query}`,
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
        () => ({ depId: selectedDeploymentId(), orgBase: base() }),
        ({ depId, orgBase }) => {
            eventsRequestId++;
            setEventsData(null);
            setEventsLoading(false);
            if (!depId) return;
            void loadEvents(depId, undefined, orgBase);
            return () => {
                eventsRequestId++;
            };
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
                toaster.error({ title: "Action failed", description: result.message });
                return false;
            }
            const text = success(result.data);
            setMessage({ text });
            toaster.success({ title: text });
            if (update) {
                await refreshAll();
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

    function deploymentActionItems(dep: Deployment): ActionMenuItem[] {
        const items: ActionMenuItem[] = [
            {
                value: "events",
                label: selectedDeploymentId() === dep.id ? "Events (selected)" : "View events",
                icon: "receipt_long",
                tone: "info",
                onSelect: () => setSelectedDeploymentId(dep.id),
            },
        ];
        if (dep.status === "succeeded" && dep.desiredState === "active") {
            items.push({
                value: "preview",
                label: "Open preview",
                icon: "open_in_new",
                tone: "primary",
                onSelect: () =>
                    window.open(`https://${dep.hostname}`, "_blank", "noopener,noreferrer"),
            });
        }
        if (
            canDeleteDeployment() &&
            dep.desiredState === "active" &&
            ["succeeded", "failed", "cancelled"].includes(dep.status)
        ) {
            items.push({
                value: "delete",
                label: "Delete deployment",
                icon: "delete",
                tone: "error",
                onSelect: () =>
                    setConfirmAction({
                        headline: "Delete deployment?",
                        body: `Delete deployment ${dep.id}? Pinned deployments cannot be deleted.`,
                        confirmLabel: "Delete",
                        confirmColor: "error",
                        onConfirm: async () => {
                            setConfirmAction(null);
                            await run(
                                () => apiCall("DELETE", `${base()}/deployments/${dep.id}`),
                                () => "Deletion queued.",
                            );
                        },
                    }),
            });
        }
        if (canDeleteDeployment() && dep.desiredState === "deleted") {
            items.push({
                value: "delete-artifacts",
                label: "Delete artifacts",
                icon: "delete_sweep",
                tone: "error",
                onSelect: () =>
                    setConfirmAction({
                        headline: "Delete deployment artifacts?",
                        body: `Permanently delete unreferenced archive(s) for deleted deployment ${dep.id}? Shared archives still used by active deployments are kept.`,
                        confirmLabel: "Delete artifacts",
                        confirmColor: "error",
                        onConfirm: async () => {
                            setConfirmAction(null);
                            await run(
                                () =>
                                    apiCall<{
                                        deploymentId: string;
                                        collected: string[];
                                        skipped: string[];
                                    }>("DELETE", `${base()}/deployments/${dep.id}/artifacts`),
                                (result) => {
                                    const deleted = result.collected.length;
                                    const kept = result.skipped.length;
                                    if (deleted === 0 && kept === 0) {
                                        return "No stored artifacts left to delete.";
                                    }
                                    if (deleted === 0) {
                                        return `${kept} artifact(s) still referenced by active deployments.`;
                                    }
                                    return kept > 0
                                        ? `Deleted ${deleted} artifact(s); ${kept} still in use.`
                                        : `Deleted ${deleted} artifact(s).`;
                                },
                            );
                        },
                    }),
            });
        }
        if (
            canReconcile() &&
            (dep.status === "reconciliation-needed" || dep.desiredState === "deleting")
        ) {
            items.push({
                value: "review",
                label: "Request review",
                icon: "support_agent",
                tone: "warning",
                disabled: !fresh(),
                onSelect: () =>
                    void requestReconciliation(
                        `${base()}/deployments/${dep.id}/reconciliation-requests`,
                    ),
            });
        }
        return items;
    }

    return (
        <div class={vstack({ gap: "4", alignItems: "stretch" })}>
            <PageHeader
                title="Apps, Deployments & Aliases"
                description="Inspect apps, upload archives, queue deployments, stream deployment events, and manage stable alias routing."
                actions={
                    <IconButton
                        type="button"
                        variant="tonal"
                        aria-label="Refresh"
                        title="Refresh"
                        icon={<MaterialSymbol name="refresh" />}
                        disabled={pending() || isRefreshing()}
                        onClick={() => void refreshAll()}
                    />
                }
            />

            <Show when={readError()}>
                {(err) => (
                    <AlertBanner tone="error">
                        <Text as="span" textStyle="bodySmall">
                            {err()}
                        </Text>
                    </AlertBanner>
                )}
            </Show>

            <Show when={message()}>
                {(msg) => (
                    <AlertBanner
                        tone={msg().error ? "error" : "info"}
                        role={msg().error ? "alert" : "status"}
                    >
                        <Text as="span" textStyle="bodySmall">
                            {msg().text}
                        </Text>
                    </AlertBanner>
                )}
            </Show>

            <fieldset class={fieldsetResetClass} disabled={pending()}>
                <div
                    class={css({
                        display: "grid",
                        gap: "4",
                        alignItems: "start",
                        gridTemplateColumns: {
                            base: "1fr",
                            lg: "minmax(18rem, 22rem) minmax(0, 1fr)",
                        },
                    })}
                >
                    {/* Left master pane: App list + Create app */}
                    <div class={vstack({ gap: "4", alignItems: "stretch" })}>
                        <Card variant="outlined">
                            <div class={cardBodyClass}>
                                <Text as="h2" textStyle="titleMedium">
                                    Apps ({filteredApps().length})
                                </Text>
                                <Show when={view().projects.length > 0}>
                                    <Select
                                        variant="outlined"
                                        label="Filter by project"
                                        value={projectFilter()}
                                        onValueChange={(details) =>
                                            setProjectFilter(details.value ?? "__all__")
                                        }
                                        items={[
                                            { value: "__all__", label: "All projects" },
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
                                        <Text as="p" textStyle="bodySmall" class={mutedTextClass}>
                                            No apps yet.
                                        </Text>
                                    }
                                >
                                    <List.Root>
                                        <For each={filteredApps()}>
                                            {(item) => (
                                                <List.Item>
                                                    <ListItem
                                                        as="button"
                                                        selected={selectedAppId() === item.id}
                                                        headline={item.slug}
                                                        supportingText={projectName(item.projectId)}
                                                        trailing={
                                                            <StatusChip
                                                                label={item.state}
                                                                color={toneForStatus(item.state)}
                                                            />
                                                        }
                                                        onClick={() => {
                                                            setSelectedAppId(item.id);
                                                            setSelectedDeploymentId("");
                                                            setSelectedAliasId("");
                                                            setArtifactInput(null);
                                                            setMessage(null);
                                                        }}
                                                    />
                                                </List.Item>
                                            )}
                                        </For>
                                    </List.Root>
                                </Show>
                            </div>
                        </Card>

                        <Show when={canDeploy() && view().projects.length > 0}>
                            <Card variant="outlined">
                                <div class={cardBodyClass}>
                                    <Text as="h2" textStyle="titleMedium">
                                        Create app
                                    </Text>
                                    <form
                                        class={vstack({ gap: "3", alignItems: "stretch" })}
                                        onSubmit={async (event) => {
                                            event.preventDefault();
                                            const parsed = createAppSchema.safeParse({
                                                slug: newAppSlug(),
                                            });
                                            if (!parsed.success) {
                                                const msg =
                                                    parsed.error.issues[0]?.message ??
                                                    "Invalid app slug.";
                                                setMessage({ error: true, text: msg });
                                                toaster.error({ title: msg });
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
                                        <Select
                                            variant="outlined"
                                            label="Project"
                                            value={newAppProjectId()}
                                            onValueChange={(details) => {
                                                if (details.value) {
                                                    setNewAppProjectId(details.value);
                                                }
                                            }}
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
                    <div class={vstack({ gap: "4", alignItems: "stretch", minWidth: 0 })}>
                        <Show
                            when={selectedApp()}
                            fallback={
                                <Card variant="outlined">
                                    <div class={cardBodyClass}>
                                        <Text as="p" textStyle="bodyMedium" class={mutedTextClass}>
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
                                        <div class={cardBodyClass}>
                                            <div
                                                class={flex({
                                                    justify: "space-between",
                                                    align: "flex-start",
                                                    gap: "4",
                                                    flexWrap: "wrap",
                                                })}
                                            >
                                                <div
                                                    class={vstack({
                                                        gap: "1",
                                                        alignItems: "flex-start",
                                                    })}
                                                >
                                                    <div
                                                        class={hstack({
                                                            gap: "2",
                                                            flexWrap: "wrap",
                                                        })}
                                                    >
                                                        <Text as="h2" textStyle="headlineSmall">
                                                            {app().slug}
                                                        </Text>
                                                        <StatusChip
                                                            label={app().state}
                                                            color={toneForStatus(app().state)}
                                                        />
                                                    </div>
                                                    <Text
                                                        as="p"
                                                        textStyle="bodySmall"
                                                        class={mutedTextClass}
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
                                                        color="error"
                                                        label={
                                                            app().state === "shutting-down"
                                                                ? "Continue shutdown"
                                                                : "Shut down app"
                                                        }
                                                        onClick={() =>
                                                            setConfirmAction({
                                                                headline: `Shut down ${app().slug}?`,
                                                                body: "All live aliases must be withdrawn before deployments are deleted.",
                                                                confirmLabel:
                                                                    app().state === "shutting-down"
                                                                        ? "Continue shutdown"
                                                                        : "Shut down app",
                                                                confirmColor: "error",
                                                                onConfirm: async () => {
                                                                    setConfirmAction(null);
                                                                    await run(
                                                                        () =>
                                                                            apiCall<
                                                                                z.infer<
                                                                                    typeof appShutdownSchema
                                                                                >
                                                                            >("DELETE", appUrl()),
                                                                        (result) =>
                                                                            `App ${result.state}. ${result.withdrawalsQueued} withdrawals and ${result.deletionsQueued} deletions queued.${result.blockedBy.length ? ` Blocked by: ${result.blockedBy.join(", ")}.` : ""}`,
                                                                    );
                                                                },
                                                            })
                                                        }
                                                    />
                                                </Show>
                                            </div>

                                            <Show when={canReconcile() && !fresh()}>
                                                <AlertBanner tone="warning">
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
                                                </AlertBanner>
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
                                            <Tabs.Tab value="custom-domains">
                                                <Tabs.Label>
                                                    Custom Domains ({customDomains().length})
                                                </Tabs.Label>
                                                <Tabs.Indicator />
                                            </Tabs.Tab>
                                            <Tabs.Tab value="settings">
                                                <Tabs.Label>Settings</Tabs.Label>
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
                                            <div
                                                class={vstack({
                                                    gap: "4",
                                                    alignItems: "stretch",
                                                    marginTop: "3",
                                                })}
                                            >
                                                <Card variant="outlined">
                                                    <div class={cardBodyClass}>
                                                        <Text as="h3" textStyle="titleMedium">
                                                            Deployment history
                                                        </Text>
                                                        <Show
                                                            when={deployments().length > 0}
                                                            fallback={
                                                                <Text
                                                                    as="p"
                                                                    textStyle="bodySmall"
                                                                    class={mutedTextClass}
                                                                >
                                                                    No deployments yet.
                                                                </Text>
                                                            }
                                                        >
                                                            <div class={tableWrapClass}>
                                                                <Table.Root
                                                                    density="-1"
                                                                    class={tableRootClass}
                                                                >
                                                                    <Table.Header>
                                                                        <Table.HeaderRow>
                                                                            <Table.HeaderCell>
                                                                                Deployment
                                                                            </Table.HeaderCell>
                                                                            <Table.HeaderCell>
                                                                                Status
                                                                            </Table.HeaderCell>
                                                                            <Table.HeaderCell>
                                                                                Expires
                                                                            </Table.HeaderCell>
                                                                            <Table.HeaderCell
                                                                                class={
                                                                                    tableActionCellClass
                                                                                }
                                                                            >
                                                                                <span aria-label="Actions" />
                                                                            </Table.HeaderCell>
                                                                        </Table.HeaderRow>
                                                                    </Table.Header>
                                                                    <Table.Body>
                                                                        <For each={deployments()}>
                                                                            {(dep, idx) => (
                                                                                <Table.Row
                                                                                    value={dep.id}
                                                                                    index={idx()}
                                                                                >
                                                                                    <Table.Cell
                                                                                        class={
                                                                                            tableCellClass
                                                                                        }
                                                                                    >
                                                                                        <div
                                                                                            class={
                                                                                                tableCellStackClass
                                                                                            }
                                                                                        >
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
                                                                                            <div
                                                                                                class={
                                                                                                    mutedTextClass
                                                                                                }
                                                                                            >
                                                                                                {
                                                                                                    dep.hostname
                                                                                                }
                                                                                            </div>
                                                                                            <Show
                                                                                                when={
                                                                                                    dep.failureCode
                                                                                                }
                                                                                            >
                                                                                                <div
                                                                                                    class={
                                                                                                        mutedTextClass
                                                                                                    }
                                                                                                >
                                                                                                    {
                                                                                                        dep.failureCode
                                                                                                    }
                                                                                                    {dep.failureMessage
                                                                                                        ? `: ${dep.failureMessage}`
                                                                                                        : ""}
                                                                                                </div>
                                                                                            </Show>
                                                                                        </div>
                                                                                    </Table.Cell>
                                                                                    <Table.Cell
                                                                                        class={
                                                                                            tableCellClass
                                                                                        }
                                                                                    >
                                                                                        <div
                                                                                            class={hstack(
                                                                                                {
                                                                                                    gap: "2",
                                                                                                    flexWrap:
                                                                                                        "wrap",
                                                                                                },
                                                                                            )}
                                                                                        >
                                                                                            <StatusChip
                                                                                                label={
                                                                                                    dep.status
                                                                                                }
                                                                                                color={toneForStatus(
                                                                                                    dep.status,
                                                                                                )}
                                                                                            />
                                                                                            <StatusChip
                                                                                                label={
                                                                                                    dep.desiredState
                                                                                                }
                                                                                                color="secondary"
                                                                                            />
                                                                                        </div>
                                                                                    </Table.Cell>
                                                                                    <Table.Cell
                                                                                        class={
                                                                                            tableCellClass
                                                                                        }
                                                                                    >
                                                                                        {
                                                                                            dep.expiresAt
                                                                                        }
                                                                                    </Table.Cell>
                                                                                    <Table.Cell
                                                                                        class={
                                                                                            tableActionCellClass
                                                                                        }
                                                                                    >
                                                                                        <ActionMenu
                                                                                            ariaLabel={`Actions for deployment ${dep.id.slice(0, 8)}`}
                                                                                            items={deploymentActionItems(
                                                                                                dep,
                                                                                            )}
                                                                                        />
                                                                                    </Table.Cell>
                                                                                </Table.Row>
                                                                            )}
                                                                        </For>
                                                                    </Table.Body>
                                                                </Table.Root>
                                                            </div>
                                                        </Show>
                                                    </div>
                                                </Card>

                                                <Show when={selectedDeployment()}>
                                                    {(dep) => (
                                                        <Card variant="outlined">
                                                            <div class={cardBodyClass}>
                                                                <div
                                                                    class={flex({
                                                                        justify: "space-between",
                                                                        align: "flex-start",
                                                                        gap: "3",
                                                                        flexWrap: "wrap",
                                                                    })}
                                                                >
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
                                                                            class={mutedTextClass}
                                                                        >
                                                                            Created:{" "}
                                                                            {dep().createdAt}
                                                                            {dep().finishedAt
                                                                                ? ` · Finished: ${dep().finishedAt}`
                                                                                : ""}
                                                                        </Text>
                                                                    </div>
                                                                    <IconButton
                                                                        type="button"
                                                                        size="small"
                                                                        variant="tonal"
                                                                        aria-label="Load newer events"
                                                                        title="Load newer events"
                                                                        icon={
                                                                            <MaterialSymbol name="refresh" />
                                                                        }
                                                                        disabled={
                                                                            pending() ||
                                                                            eventsLoading()
                                                                        }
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
                                                                <div
                                                                    class={css({
                                                                        display: "flex",
                                                                        flexDirection: "column",
                                                                        gap: "2",
                                                                        padding: "3",
                                                                        borderRadius: "medium",
                                                                        backgroundColor:
                                                                            "surfaceContainerLow",
                                                                        maxHeight: "20rem",
                                                                        overflowY: "auto",
                                                                    })}
                                                                >
                                                                    <Show
                                                                        when={
                                                                            deploymentEvents()
                                                                                .length > 0
                                                                        }
                                                                        fallback={
                                                                            <Text
                                                                                as="p"
                                                                                textStyle="bodySmall"
                                                                                class={
                                                                                    mutedTextClass
                                                                                }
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
                                                                                <div
                                                                                    class={hstack({
                                                                                        gap: "2",
                                                                                        flexWrap:
                                                                                            "wrap",
                                                                                        alignItems:
                                                                                            "center",
                                                                                    })}
                                                                                >
                                                                                    <code>
                                                                                        #{ev.seq}
                                                                                    </code>
                                                                                    <StatusChip
                                                                                        label={
                                                                                            ev.level
                                                                                        }
                                                                                        color={toneForStatus(
                                                                                            ev.level,
                                                                                        )}
                                                                                    />
                                                                                    <code>
                                                                                        {ev.phase}
                                                                                    </code>
                                                                                    <span>
                                                                                        {ev.message}
                                                                                    </span>
                                                                                    <span
                                                                                        class={
                                                                                            mutedTextClass
                                                                                        }
                                                                                    >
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
                                            <div
                                                class={vstack({
                                                    gap: "4",
                                                    alignItems: "stretch",
                                                    marginTop: "3",
                                                })}
                                            >
                                                <Card variant="outlined">
                                                    <div class={cardBodyClass}>
                                                        <Text as="h3" textStyle="titleMedium">
                                                            Stable aliases
                                                        </Text>
                                                        <Show
                                                            when={aliases().length > 0}
                                                            fallback={
                                                                <Text
                                                                    as="p"
                                                                    textStyle="bodySmall"
                                                                    class={mutedTextClass}
                                                                >
                                                                    No aliases reserved yet.
                                                                </Text>
                                                            }
                                                        >
                                                            <List.Root>
                                                                <For each={aliases()}>
                                                                    {(item) => (
                                                                        <List.Item>
                                                                            <ListItem
                                                                                as="button"
                                                                                selected={
                                                                                    selectedAliasId() ===
                                                                                    item.id
                                                                                }
                                                                                headline={item.slug}
                                                                                supportingText={`${item.hostname} · gen ${item.committedGeneration}/${item.reservedGeneration} · target ${item.targetDeploymentId?.slice(0, 8) ?? "none"}`}
                                                                                trailing={
                                                                                    <StatusChip
                                                                                        label={
                                                                                            item.state
                                                                                        }
                                                                                        color={toneForStatus(
                                                                                            item.state,
                                                                                        )}
                                                                                    />
                                                                                }
                                                                                onClick={() => {
                                                                                    setSelectedAliasId(
                                                                                        item.id,
                                                                                    );
                                                                                    setPromoteTargetId(
                                                                                        "",
                                                                                    );
                                                                                }}
                                                                            />
                                                                        </List.Item>
                                                                    )}
                                                                </For>
                                                            </List.Root>
                                                        </Show>

                                                        <Show
                                                            when={
                                                                canManageAliases() &&
                                                                app().state === "active"
                                                            }
                                                        >
                                                            <form
                                                                class={hstack({
                                                                    gap: "3",
                                                                    flexWrap: "wrap",
                                                                    alignItems: "center",
                                                                })}
                                                                onSubmit={async (event) => {
                                                                    event.preventDefault();
                                                                    const parsed =
                                                                        createAliasSchema.safeParse(
                                                                            {
                                                                                slug: newAliasSlug(),
                                                                            },
                                                                        );
                                                                    if (!parsed.success) {
                                                                        const msg =
                                                                            parsed.error.issues[0]
                                                                                ?.message ??
                                                                            "Invalid alias slug.";
                                                                        setMessage({
                                                                            error: true,
                                                                            text: msg,
                                                                        });
                                                                        toaster.error({
                                                                            title: msg,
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
                                                            <div class={cardBodyClass}>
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
                                                                            class={hstack({
                                                                                gap: "3",
                                                                                flexWrap: "wrap",
                                                                                alignItems:
                                                                                    "center",
                                                                            })}
                                                                            onSubmit={(event) => {
                                                                                event.preventDefault();
                                                                                const id =
                                                                                    promoteTargetId();
                                                                                if (!id) return;
                                                                                setConfirmAction({
                                                                                    headline: `Promote to ${alias().slug}?`,
                                                                                    body: `Point ${alias().hostname} at deployment ${id}?`,
                                                                                    confirmLabel:
                                                                                        "Promote",
                                                                                    confirmColor:
                                                                                        "primary",
                                                                                    onConfirm:
                                                                                        async () => {
                                                                                            setConfirmAction(
                                                                                                null,
                                                                                            );
                                                                                            await routeChange(
                                                                                                "promote",
                                                                                                id,
                                                                                            );
                                                                                        },
                                                                                });
                                                                            }}
                                                                        >
                                                                            <div
                                                                                class={css({
                                                                                    flex: "1 1 18rem",
                                                                                })}
                                                                            >
                                                                                <Select
                                                                                    variant="outlined"
                                                                                    label="Target deployment"
                                                                                    value={
                                                                                        promoteTargetId() ||
                                                                                        null
                                                                                    }
                                                                                    onValueChange={(
                                                                                        details,
                                                                                    ) =>
                                                                                        setPromoteTargetId(
                                                                                            details.value ??
                                                                                                "",
                                                                                        )
                                                                                    }
                                                                                    items={eligibleTargets(
                                                                                        alias(),
                                                                                        deployments(),
                                                                                    ).map((d) => ({
                                                                                        value: d.id,
                                                                                        label: `${d.hostname} — ${d.createdAt}`,
                                                                                    }))}
                                                                                />
                                                                            </div>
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
                                                                                color="error"
                                                                                label="Withdraw alias permanently"
                                                                                onClick={() =>
                                                                                    setConfirmAction(
                                                                                        {
                                                                                            headline:
                                                                                                "Withdraw alias permanently?",
                                                                                            body: `Permanently withdraw ${alias().hostname}? Its hostname cannot be reused.`,
                                                                                            confirmLabel:
                                                                                                "Withdraw alias",
                                                                                            confirmColor:
                                                                                                "error",
                                                                                            onConfirm:
                                                                                                async () => {
                                                                                                    setConfirmAction(
                                                                                                        null,
                                                                                                    );
                                                                                                    await routeChange(
                                                                                                        "withdraw",
                                                                                                    );
                                                                                                },
                                                                                        },
                                                                                    )
                                                                                }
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
                                                                            class={mutedTextClass}
                                                                        >
                                                                            No routing operations
                                                                            yet.
                                                                        </Text>
                                                                    }
                                                                >
                                                                    <div class={tableWrapClass}>
                                                                        <Table.Root
                                                                            density="-1"
                                                                            class={tableRootClass}
                                                                        >
                                                                            <Table.Header>
                                                                                <Table.HeaderRow>
                                                                                    <Table.HeaderCell>
                                                                                        Gen
                                                                                    </Table.HeaderCell>
                                                                                    <Table.HeaderCell>
                                                                                        Action
                                                                                    </Table.HeaderCell>
                                                                                    <Table.HeaderCell>
                                                                                        Status
                                                                                    </Table.HeaderCell>
                                                                                    <Table.HeaderCell>
                                                                                        Target
                                                                                    </Table.HeaderCell>
                                                                                    <Table.HeaderCell
                                                                                        class={
                                                                                            tableActionCellClass
                                                                                        }
                                                                                    >
                                                                                        <span aria-label="Actions" />
                                                                                    </Table.HeaderCell>
                                                                                </Table.HeaderRow>
                                                                            </Table.Header>
                                                                            <Table.Body>
                                                                                <For
                                                                                    each={aliasOperations()}
                                                                                >
                                                                                    {(op, idx) => (
                                                                                        <Table.Row
                                                                                            value={
                                                                                                op.id
                                                                                            }
                                                                                            index={idx()}
                                                                                        >
                                                                                            <Table.Cell
                                                                                                class={
                                                                                                    tableCellClass
                                                                                                }
                                                                                            >
                                                                                                <code>
                                                                                                    {
                                                                                                        op.generation
                                                                                                    }
                                                                                                </code>
                                                                                            </Table.Cell>
                                                                                            <Table.Cell
                                                                                                class={
                                                                                                    tableCellClass
                                                                                                }
                                                                                            >
                                                                                                {
                                                                                                    op.action
                                                                                                }
                                                                                            </Table.Cell>
                                                                                            <Table.Cell
                                                                                                class={
                                                                                                    tableCellClass
                                                                                                }
                                                                                            >
                                                                                                <StatusChip
                                                                                                    label={
                                                                                                        op.status
                                                                                                    }
                                                                                                    color={toneForStatus(
                                                                                                        op.status,
                                                                                                    )}
                                                                                                />
                                                                                            </Table.Cell>
                                                                                            <Table.Cell
                                                                                                class={
                                                                                                    tableCellClass
                                                                                                }
                                                                                            >
                                                                                                <code>
                                                                                                    {op.desiredTargetDeploymentId?.slice(
                                                                                                        0,
                                                                                                        8,
                                                                                                    ) ??
                                                                                                        "none"}
                                                                                                </code>
                                                                                            </Table.Cell>
                                                                                            <Table.Cell
                                                                                                class={
                                                                                                    tableActionCellClass
                                                                                                }
                                                                                            >
                                                                                                <Show
                                                                                                    when={
                                                                                                        canReconcile() &&
                                                                                                        op.status ===
                                                                                                            "reconciliation-needed"
                                                                                                    }
                                                                                                >
                                                                                                    <ActionMenu
                                                                                                        ariaLabel={`Actions for operation ${op.generation}`}
                                                                                                        items={[
                                                                                                            {
                                                                                                                value: "review",
                                                                                                                label: "Request review",
                                                                                                                icon: "support_agent",
                                                                                                                tone: "warning",
                                                                                                                disabled:
                                                                                                                    !fresh(),
                                                                                                                onSelect:
                                                                                                                    () =>
                                                                                                                        void requestReconciliation(
                                                                                                                            `${base()}/promotion-operations/${op.id}/reconciliation-requests`,
                                                                                                                        ),
                                                                                                            },
                                                                                                        ]}
                                                                                                    />
                                                                                                </Show>
                                                                                            </Table.Cell>
                                                                                        </Table.Row>
                                                                                    )}
                                                                                </For>
                                                                            </Table.Body>
                                                                        </Table.Root>
                                                                    </div>
                                                                </Show>
                                                            </div>
                                                        </Card>
                                                    )}
                                                </Show>
                                            </div>
                                        </Tabs.Content>

                                        {/* Custom Domains Tab */}
                                        <Tabs.Content value="custom-domains">
                                            <div
                                                class={vstack({
                                                    gap: "4",
                                                    alignItems: "stretch",
                                                    paddingTop: "4",
                                                })}
                                            >
                                                <Show
                                                    when={
                                                        canManageAliases() &&
                                                        app().state === "active"
                                                    }
                                                >
                                                    <form
                                                        class={hstack({
                                                            gap: "2",
                                                            alignItems: "flex-end",
                                                            flexWrap: "wrap",
                                                        })}
                                                        onSubmit={async (e) => {
                                                            e.preventDefault();
                                                            const hostname =
                                                                newCustomDomain().trim();
                                                            if (!hostname) return;
                                                            await run(
                                                                () =>
                                                                    apiCall(
                                                                        "POST",
                                                                        `${appUrl()}/custom-domains`,
                                                                        { json: { hostname } },
                                                                    ),
                                                                () => {
                                                                    setNewCustomDomain("");
                                                                    return `Attached ${hostname} (pending DNS verification).`;
                                                                },
                                                            );
                                                        }}
                                                    >
                                                        <TextField
                                                            variant="outlined"
                                                            label="Custom hostname"
                                                            placeholder="app.example.com or example.com"
                                                            value={newCustomDomain()}
                                                            onValueChange={(details) =>
                                                                setNewCustomDomain(details.value)
                                                            }
                                                        />
                                                        <Button
                                                            type="submit"
                                                            variant="filled"
                                                            label="Attach domain"
                                                            disabled={pending()}
                                                        />
                                                    </form>
                                                </Show>

                                                <Show when={customDomainsError()}>
                                                    {(err) => (
                                                        <AlertBanner tone="error">
                                                            <Text as="span" textStyle="bodySmall">
                                                                Could not load custom domains:{" "}
                                                                {err()}
                                                            </Text>
                                                        </AlertBanner>
                                                    )}
                                                </Show>

                                                <Show
                                                    when={customDomains().length > 0}
                                                    fallback={
                                                        <Show when={!customDomainsError()}>
                                                            <Text
                                                                as="p"
                                                                textStyle="bodySmall"
                                                                class={mutedTextClass}
                                                            >
                                                                No custom domains attached yet.
                                                            </Text>
                                                        </Show>
                                                    }
                                                >
                                                    <For each={customDomains()}>
                                                        {(domain) => (
                                                            <Card variant="outlined">
                                                                <div
                                                                    class={vstack({
                                                                        gap: "2",
                                                                        alignItems: "stretch",
                                                                        padding: "3",
                                                                    })}
                                                                >
                                                                    <div
                                                                        class={hstack({
                                                                            justifyContent:
                                                                                "space-between",
                                                                            flexWrap: "wrap",
                                                                            gap: "2",
                                                                        })}
                                                                    >
                                                                        <Text
                                                                            as="span"
                                                                            textStyle="titleSmall"
                                                                        >
                                                                            {domain.hostname}
                                                                        </Text>
                                                                        <div
                                                                            class={hstack({
                                                                                gap: "2",
                                                                            })}
                                                                        >
                                                                            <StatusChip
                                                                                label={`DNS: ${domain.verificationState}`}
                                                                                color={toneForStatus(
                                                                                    domain.verificationState,
                                                                                )}
                                                                            />
                                                                            <StatusChip
                                                                                label={`Route: ${domain.state}`}
                                                                                color={toneForStatus(
                                                                                    domain.state,
                                                                                )}
                                                                            />
                                                                            <StatusChip
                                                                                label={`TLS: ${domain.tlsStatus}`}
                                                                                color={toneForStatus(
                                                                                    domain.tlsStatus,
                                                                                )}
                                                                            />
                                                                        </div>
                                                                    </div>
                                                                    <Show
                                                                        when={
                                                                            domain.verificationState ===
                                                                            "pending"
                                                                        }
                                                                    >
                                                                        <Text
                                                                            as="p"
                                                                            textStyle="bodySmall"
                                                                            class={mutedTextClass}
                                                                        >
                                                                            TXT{" "}
                                                                            {
                                                                                domain.dns
                                                                                    .txtRecordName
                                                                            }{" "}
                                                                            ={" "}
                                                                            {
                                                                                domain.dns
                                                                                    .txtRecordValue
                                                                            }
                                                                        </Text>
                                                                    </Show>
                                                                    <Text
                                                                        as="p"
                                                                        textStyle="bodySmall"
                                                                        class={mutedTextClass}
                                                                    >
                                                                        {
                                                                            domain.dns
                                                                                .routingTargetType
                                                                        }{" "}
                                                                        {
                                                                            domain.dns
                                                                                .routingTargetHint
                                                                        }
                                                                    </Text>
                                                                    <Show
                                                                        when={
                                                                            canPromote() &&
                                                                            app().state ===
                                                                                "active" &&
                                                                            domain.verificationState ===
                                                                                "verified" &&
                                                                            (domain.state ===
                                                                                "unbound" ||
                                                                                domain.state ===
                                                                                    "bound")
                                                                        }
                                                                    >
                                                                        <form
                                                                            class={hstack({
                                                                                gap: "3",
                                                                                flexWrap: "wrap",
                                                                                alignItems:
                                                                                    "center",
                                                                            })}
                                                                            onSubmit={(event) => {
                                                                                event.preventDefault();
                                                                                const id =
                                                                                    domainPromoteTargets()[
                                                                                        domain.id
                                                                                    ];
                                                                                if (!id) return;
                                                                                setConfirmAction({
                                                                                    headline: `Promote to ${domain.hostname}?`,
                                                                                    body: `Point ${domain.hostname} at deployment ${id}?`,
                                                                                    confirmLabel:
                                                                                        "Promote",
                                                                                    confirmColor:
                                                                                        "primary",
                                                                                    onConfirm:
                                                                                        async () => {
                                                                                            setConfirmAction(
                                                                                                null,
                                                                                            );
                                                                                            const {
                                                                                                method,
                                                                                                path,
                                                                                                json,
                                                                                                fingerprint,
                                                                                            } =
                                                                                                routeIntent(
                                                                                                    base(),
                                                                                                    domain,
                                                                                                    id,
                                                                                                );
                                                                                            const idempotencyKey =
                                                                                                routeKeys.get(
                                                                                                    fingerprint,
                                                                                                ) ??
                                                                                                crypto.randomUUID();
                                                                                            routeKeys.set(
                                                                                                fingerprint,
                                                                                                idempotencyKey,
                                                                                            );
                                                                                            await run(
                                                                                                () =>
                                                                                                    apiCall<Operation>(
                                                                                                        method,
                                                                                                        path,
                                                                                                        {
                                                                                                            json,
                                                                                                            headers:
                                                                                                                {
                                                                                                                    "idempotency-key":
                                                                                                                        idempotencyKey,
                                                                                                                },
                                                                                                        },
                                                                                                    ),
                                                                                                (
                                                                                                    operation,
                                                                                                ) => {
                                                                                                    routeKeys.delete(
                                                                                                        fingerprint,
                                                                                                    );
                                                                                                    setDomainPromoteTargets(
                                                                                                        (
                                                                                                            prev,
                                                                                                        ) => ({
                                                                                                            ...prev,
                                                                                                            [domain.id]:
                                                                                                                "",
                                                                                                        }),
                                                                                                    );
                                                                                                    return `Routing operation ${operation.id}: ${operation.status}.`;
                                                                                                },
                                                                                            );
                                                                                        },
                                                                                });
                                                                            }}
                                                                        >
                                                                            <div
                                                                                class={css({
                                                                                    flex: "1 1 18rem",
                                                                                })}
                                                                            >
                                                                                <Select
                                                                                    variant="outlined"
                                                                                    label="Target deployment"
                                                                                    value={
                                                                                        domainPromoteTargets()[
                                                                                            domain
                                                                                                .id
                                                                                        ] || null
                                                                                    }
                                                                                    onValueChange={(
                                                                                        details,
                                                                                    ) =>
                                                                                        setDomainPromoteTargets(
                                                                                            (
                                                                                                prev,
                                                                                            ) => ({
                                                                                                ...prev,
                                                                                                [domain.id]:
                                                                                                    details.value ??
                                                                                                    "",
                                                                                            }),
                                                                                        )
                                                                                    }
                                                                                    items={eligibleTargets(
                                                                                        domain,
                                                                                        deployments(),
                                                                                    ).map((d) => ({
                                                                                        value: d.id,
                                                                                        label: `${d.hostname} — ${d.createdAt}`,
                                                                                    }))}
                                                                                />
                                                                            </div>
                                                                            <Button
                                                                                type="submit"
                                                                                variant="filled"
                                                                                label="Promote"
                                                                                disabled={
                                                                                    pending() ||
                                                                                    !domainPromoteTargets()[
                                                                                        domain.id
                                                                                    ]
                                                                                }
                                                                            />
                                                                        </form>
                                                                    </Show>
                                                                    <Show
                                                                        when={
                                                                            canManageAliases() &&
                                                                            domain.state !==
                                                                                "withdrawn"
                                                                        }
                                                                    >
                                                                        <div
                                                                            class={hstack({
                                                                                gap: "2",
                                                                                flexWrap: "wrap",
                                                                            })}
                                                                        >
                                                                            <Show
                                                                                when={
                                                                                    domain.verificationState ===
                                                                                    "pending"
                                                                                }
                                                                            >
                                                                                <Button
                                                                                    type="button"
                                                                                    variant="filled"
                                                                                    label="Verify DNS"
                                                                                    disabled={pending()}
                                                                                    onClick={() =>
                                                                                        void run(
                                                                                            () =>
                                                                                                apiCall<{
                                                                                                    verified: boolean;
                                                                                                    detail?: string;
                                                                                                }>(
                                                                                                    "POST",
                                                                                                    `${base()}/custom-domains/${domain.id}/verify`,
                                                                                                ),
                                                                                            (res) =>
                                                                                                res.verified
                                                                                                    ? `Verified ${domain.hostname}.`
                                                                                                    : `DNS not verified yet (${res.detail ?? "pending"}).`,
                                                                                        )
                                                                                    }
                                                                                />
                                                                            </Show>
                                                                            <Button
                                                                                type="button"
                                                                                variant="outlined"
                                                                                color="error"
                                                                                label="Withdraw"
                                                                                disabled={pending()}
                                                                                onClick={() =>
                                                                                    void run(
                                                                                        () =>
                                                                                            apiCall(
                                                                                                "DELETE",
                                                                                                `${base()}/custom-domains/${domain.id}`,
                                                                                                domain.state ===
                                                                                                    "bound"
                                                                                                    ? {
                                                                                                          json: {
                                                                                                              expectedGeneration:
                                                                                                                  domain.reservedGeneration,
                                                                                                          },
                                                                                                          headers:
                                                                                                              {
                                                                                                                  "idempotency-key":
                                                                                                                      crypto.randomUUID(),
                                                                                                              },
                                                                                                      }
                                                                                                    : undefined,
                                                                                            ),
                                                                                        () =>
                                                                                            `Withdrawal requested for ${domain.hostname}.`,
                                                                                    )
                                                                                }
                                                                            />
                                                                        </div>
                                                                    </Show>
                                                                </div>
                                                            </Card>
                                                        )}
                                                    </For>
                                                </Show>
                                            </div>
                                        </Tabs.Content>

                                        {/* Upload & Deploy Tab (deployer+) */}
                                        <Show when={canDeploy() && app().state === "active"}>
                                            <Tabs.Content value="deploy">
                                                <div
                                                    class={grid({
                                                        columns: { base: 1, lg: 2 },
                                                        gap: "4",
                                                        alignItems: "start",
                                                        marginTop: "3",
                                                    })}
                                                >
                                                    <Card variant="outlined">
                                                        <div class={cardBodyClass}>
                                                            <Text as="h3" textStyle="titleMedium">
                                                                1. Upload archive (.tar.gz)
                                                            </Text>
                                                            <form
                                                                class={vstack({
                                                                    gap: "3",
                                                                    alignItems: "stretch",
                                                                })}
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
                                                                <FileUpload
                                                                    label="Archive file"
                                                                    accept=".tar.gz,.tgz,application/gzip"
                                                                    maxFiles={1}
                                                                    headline="Drop a .tar.gz archive here"
                                                                    supportingText="Accepts .tar.gz or .tgz archives"
                                                                    trigger="Choose archive"
                                                                    value={archiveFiles()}
                                                                    onValueChange={(details) =>
                                                                        setArchiveFile(
                                                                            details.value[0] ??
                                                                                null,
                                                                        )
                                                                    }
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
                                                        <div class={cardBodyClass}>
                                                            <Text as="h3" textStyle="titleMedium">
                                                                2. Queue deployment
                                                            </Text>
                                                            <form
                                                                class={vstack({
                                                                    gap: "3",
                                                                    alignItems: "stretch",
                                                                })}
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
                                                                            toaster.error({
                                                                                title: "Units must be valid JSON.",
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
                                                                        const msg =
                                                                            parsed.error.issues
                                                                                .map(
                                                                                    (i) =>
                                                                                        `${i.path.join(".") || "input"}: ${i.message}`,
                                                                                )
                                                                                .join("; ");
                                                                        setMessage({
                                                                            error: true,
                                                                            text: msg,
                                                                        });
                                                                        toaster.error({
                                                                            title: "Invalid deployment input",
                                                                            description: msg,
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
                                                                <label class={checkboxRowClass}>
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
                                                                <TextArea
                                                                    variant="outlined"
                                                                    label="Multi-unit config JSON (optional)"
                                                                    name="units"
                                                                    rows={3}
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
                                        <Tabs.Content value="settings">
                                            <div class={css({ pt: "4" })}>
                                                <RuntimeSettingsPanel
                                                    scope={{
                                                        level: "app",
                                                        orgId: orgId(),
                                                        projectId: app().projectId,
                                                        appId: app().id,
                                                    }}
                                                    title={`Settings for ${app().slug}`}
                                                    description="App-level runtime overrides within the bounds allowed by project, organization, and global policies."
                                                />
                                            </div>
                                        </Tabs.Content>
                                    </Tabs.Root>
                                </>
                            )}
                        </Show>
                    </div>
                </div>
            </fieldset>

            <ConfirmDialog
                open={confirmAction() !== null}
                onOpenChange={(open) => {
                    if (!open) setConfirmAction(null);
                }}
                icon="warning"
                headline={confirmAction()?.headline ?? ""}
                body={
                    <Text as="p" textStyle="bodyMedium">
                        {confirmAction()?.body ?? ""}
                    </Text>
                }
                confirmLabel={confirmAction()?.confirmLabel ?? "Confirm"}
                confirmColor={confirmAction()?.confirmColor ?? "error"}
                pending={pending()}
                onConfirm={() => {
                    const action = confirmAction();
                    if (action) void action.onConfirm();
                }}
            />
        </div>
    );
}
