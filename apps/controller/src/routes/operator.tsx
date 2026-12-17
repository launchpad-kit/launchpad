import { MaterialSymbol } from "@pureform/icons-material-symbols/solid";
import { Card } from "@pureform/solid/card";
import { IconButton } from "@pureform/solid/icon-button";
import { Table } from "@pureform/solid/table";
import { Text } from "@pureform/solid/text";
import { useQuery } from "@tanstack/solid-query";
import { createFileRoute, redirect } from "@tanstack/solid-router";
import { createSignal, For, Show } from "solid-js";
import { css } from "../../styled-system/css";
import { grid, vstack } from "../../styled-system/patterns";
import { AppShell, type NavItem } from "../components/app-shell";
import {
    AlertBanner,
    cardBodyClass,
    mutedTextClass,
    PageHeader,
    StatusChip,
    tableCellClass,
    tableRootClass,
    tableWrapClass,
    type SemanticTone,
} from "../components/ui";
import { formatBytes } from "../lib/pagination";
import { operatorStatusQueryOptions, operatorStatusServerQueryOptions } from "../lib/queries";
import { toaster } from "../lib/toaster";
import { getFeaturesFn } from "../server/data";
import { getCurrentUser } from "../server/session";

export const Route = createFileRoute("/operator")({
    beforeLoad: async () => {
        const user = await getCurrentUser();
        if (!user) {
            throw redirect({ to: "/login" });
        }
        if (user.role !== "operator") {
            throw redirect({ to: "/" });
        }
        return { user };
    },
    loader: async ({ context }) => {
        const [status, features] = await Promise.all([
            context.queryClient.ensureQueryData(operatorStatusServerQueryOptions()),
            getFeaturesFn(),
        ]);
        return { status, features };
    },
    component: OperatorStatusPage,
});

function toneForWorkerState(state: string): SemanticTone {
    if (state === "ok") return "success";
    if (state === "off" || state === "stopped") return "secondary";
    return "error";
}

function OperatorStatusPage() {
    const context = Route.useRouteContext();
    const initial = Route.useLoaderData();
    const statusQuery = useQuery(() => operatorStatusQueryOptions(initial().status));
    const [error, setError] = createSignal<string | null>(null);

    const status = () => statusQuery.data;

    const navItems: NavItem[] = [
        { value: "orgs", label: "Organizations", icon: "domain", to: "/" },
        { value: "operator", label: "Instance Status", icon: "monitoring", to: "/operator" },
    ];

    async function refresh() {
        setError(null);
        const result = await statusQuery.refetch();
        if (result.error) {
            const msg = result.error.message || "Could not refresh instance status.";
            setError(msg);
            toaster.error({ title: "Status refresh failed", description: msg });
            return;
        }
        toaster.info({ title: "Instance status refreshed" });
    }

    return (
        <AppShell
            user={context().user}
            navItems={navItems}
            activeNav="operator"
            showDocsLink={initial().features.docs}
        >
            <div class={vstack({ gap: "4", alignItems: "stretch" })}>
                <PageHeader
                    title="Instance Status"
                    description={
                        <>
                            Operator-only telemetry (<code>GET /api/v1/status</code>) · Snapshot:{" "}
                            {status().generatedAt}
                        </>
                    }
                    actions={
                        <IconButton
                            type="button"
                            variant="tonal"
                            aria-label="Refresh status"
                            title="Refresh status"
                            icon={<MaterialSymbol name="refresh" />}
                            disabled={statusQuery.isFetching}
                            onClick={() => void refresh()}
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

                <Show when={status().warnings.length > 0}>
                    <AlertBanner tone="warning" title="Active warnings">
                        <ul class={css({ listStyle: "none", margin: 0, padding: 0 })}>
                            <For each={status().warnings}>{(warning) => <li>{warning}</li>}</For>
                        </ul>
                    </AlertBanner>
                </Show>

                <div class={grid({ columns: { base: 1, sm: 2, lg: 4 }, gap: "3" })}>
                    <Card variant="outlined">
                        <div class={cardBodyClass}>
                            <Text as="span" textStyle="labelMedium" class={mutedTextClass}>
                                Database
                            </Text>
                            <div>
                                <StatusChip
                                    label={status().dependencies.database}
                                    color="success"
                                />
                            </div>
                        </div>
                    </Card>

                    <Card variant="outlined">
                        <div class={cardBodyClass}>
                            <Text as="span" textStyle="labelMedium" class={mutedTextClass}>
                                Stored Artifacts
                            </Text>
                            <Text as="span" textStyle="headlineSmall">
                                {status().artifacts.stored}
                            </Text>
                            <Text as="span" textStyle="bodySmall" class={mutedTextClass}>
                                {formatBytes(status().artifacts.bytes)} total
                            </Text>
                        </div>
                    </Card>

                    <Card variant="outlined">
                        <div class={cardBodyClass}>
                            <Text as="span" textStyle="labelMedium" class={mutedTextClass}>
                                Deployment Workers
                            </Text>
                            <div>
                                <StatusChip
                                    label={status().workers.state}
                                    color={toneForWorkerState(status().workers.state)}
                                />
                            </div>
                            <Text as="span" textStyle="bodySmall" class={mutedTextClass}>
                                {status().workers.items.length} heartbeat record(s)
                            </Text>
                        </div>
                    </Card>

                    <Card variant="outlined">
                        <div class={cardBodyClass}>
                            <Text as="span" textStyle="labelMedium" class={mutedTextClass}>
                                Active Leases
                            </Text>
                            <Text as="span" textStyle="headlineSmall">
                                {status().leases.inFlight}
                            </Text>
                            <Text as="span" textStyle="bodySmall" class={mutedTextClass}>
                                {status().leases.expiring} expiring · {status().leases.expired}{" "}
                                expired
                            </Text>
                        </div>
                    </Card>
                </div>

                <Card variant="outlined">
                    <div class={cardBodyClass}>
                        <Text as="h2" textStyle="titleLarge">
                            Worker Heartbeats
                        </Text>
                        <Show
                            when={status().workers.items.length > 0}
                            fallback={
                                <Text as="p" textStyle="bodyMedium" class={mutedTextClass}>
                                    No deployment workers have reported yet.
                                </Text>
                            }
                        >
                            <div class={tableWrapClass}>
                                <Table.Root density="-1" class={tableRootClass}>
                                    <Table.Header>
                                        <Table.HeaderRow>
                                            <Table.HeaderCell>Worker</Table.HeaderCell>
                                            <Table.HeaderCell>State</Table.HeaderCell>
                                            <Table.HeaderCell>Last seen</Table.HeaderCell>
                                            <Table.HeaderCell>Run started</Table.HeaderCell>
                                        </Table.HeaderRow>
                                    </Table.Header>
                                    <Table.Body>
                                        <For each={status().workers.items}>
                                            {(worker, idx) => (
                                                <Table.Row value={worker.name} index={idx()}>
                                                    <Table.Cell class={tableCellClass}>
                                                        <code>{worker.name}</code>
                                                    </Table.Cell>
                                                    <Table.Cell class={tableCellClass}>
                                                        <StatusChip
                                                            label={worker.state}
                                                            color={toneForWorkerState(worker.state)}
                                                        />
                                                    </Table.Cell>
                                                    <Table.Cell class={tableCellClass}>
                                                        {worker.lastSeenSecondsAgo}s ago
                                                    </Table.Cell>
                                                    <Table.Cell class={tableCellClass}>
                                                        {worker.runStartedAt}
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
            </div>
        </AppShell>
    );
}
