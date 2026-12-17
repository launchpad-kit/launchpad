import type { statusSchema } from "@launchpad-kit/contracts";
import { Button } from "@pureform/solid/button";
import { Card } from "@pureform/solid/card";
import { Text } from "@pureform/solid/text";
import { createFileRoute, redirect } from "@tanstack/solid-router";
import { createSignal, For, Show } from "solid-js";
import type { z } from "zod";
import { AppShell, type NavItem } from "../components/app-shell";
import { apiCall } from "../lib/api";
import { formatBytes } from "../lib/pagination";
import { getFeaturesFn, getOperatorStatusFn } from "../server/data";
import { getCurrentUser } from "../server/session";

type OperatorStatus = z.infer<typeof statusSchema>;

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
    loader: async () => {
        const [status, features] = await Promise.all([getOperatorStatusFn(), getFeaturesFn()]);
        return { status, features };
    },
    component: OperatorStatusPage,
});

function pillClassForWorkerState(state: string): string {
    if (state === "ok") return "lp-pill lp-pill-success";
    if (state === "off" || state === "stopped") return "lp-pill lp-pill-tonal";
    return "lp-pill lp-pill-error";
}

function OperatorStatusPage() {
    const context = Route.useRouteContext();
    const initial = Route.useLoaderData();
    const [status, setStatus] = createSignal<OperatorStatus>(initial().status);
    const [refreshing, setRefreshing] = createSignal(false);
    const [error, setError] = createSignal<string | null>(null);

    const navItems: NavItem[] = [
        { value: "orgs", label: "Organizations", icon: "domain", to: "/" },
        { value: "operator", label: "Instance Status", icon: "monitoring", to: "/operator" },
    ];

    async function refresh() {
        setRefreshing(true);
        setError(null);
        const result = await apiCall<OperatorStatus>("GET", "/status");
        setRefreshing(false);
        if (!result.ok) {
            setError(result.message);
            return;
        }
        setStatus(result.data);
    }

    return (
        <AppShell
            user={context().user}
            navItems={navItems}
            activeNav="operator"
            showDocsLink={initial().features.docs}
        >
            <div class="lp-stack">
                <div class="lp-row-between">
                    <div>
                        <Text as="h1" textStyle="headlineMedium">
                            Instance Status
                        </Text>
                        <Text as="p" textStyle="bodySmall" class="lp-muted">
                            Operator-only telemetry (<code>GET /api/v1/status</code>) · Snapshot:{" "}
                            {status().generatedAt}
                        </Text>
                    </div>
                    <Button
                        type="button"
                        variant="tonal"
                        label={refreshing() ? "Refreshing…" : "Refresh status"}
                        disabled={refreshing()}
                        onClick={() => void refresh()}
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

                <Show when={status().warnings.length > 0}>
                    <div role="alert" class="lp-banner lp-banner-warn">
                        <Text as="strong" textStyle="titleSmall">
                            Active warnings
                        </Text>
                        <ul class="lp-list-reset">
                            <For each={status().warnings}>{(warning) => <li>{warning}</li>}</For>
                        </ul>
                    </div>
                </Show>

                <div class="lp-grid-cards">
                    <Card variant="outlined">
                        <div class="lp-card-body">
                            <Text as="span" textStyle="labelMedium" class="lp-muted">
                                Database
                            </Text>
                            <div>
                                <span class="lp-pill lp-pill-success">
                                    {status().dependencies.database}
                                </span>
                            </div>
                        </div>
                    </Card>

                    <Card variant="outlined">
                        <div class="lp-card-body">
                            <Text as="span" textStyle="labelMedium" class="lp-muted">
                                Stored Artifacts
                            </Text>
                            <Text as="span" textStyle="headlineSmall">
                                {status().artifacts.stored}
                            </Text>
                            <Text as="span" textStyle="bodySmall" class="lp-muted">
                                {formatBytes(status().artifacts.bytes)} total
                            </Text>
                        </div>
                    </Card>

                    <Card variant="outlined">
                        <div class="lp-card-body">
                            <Text as="span" textStyle="labelMedium" class="lp-muted">
                                Deployment Workers
                            </Text>
                            <div>
                                <span class={pillClassForWorkerState(status().workers.state)}>
                                    {status().workers.state}
                                </span>
                            </div>
                            <Text as="span" textStyle="bodySmall" class="lp-muted">
                                {status().workers.items.length} heartbeat record(s)
                            </Text>
                        </div>
                    </Card>

                    <Card variant="outlined">
                        <div class="lp-card-body">
                            <Text as="span" textStyle="labelMedium" class="lp-muted">
                                Active Leases
                            </Text>
                            <Text as="span" textStyle="headlineSmall">
                                {status().leases.inFlight}
                            </Text>
                            <Text as="span" textStyle="bodySmall" class="lp-muted">
                                {status().leases.expiring} expiring · {status().leases.expired}{" "}
                                expired
                            </Text>
                        </div>
                    </Card>
                </div>

                <Card variant="outlined">
                    <div class="lp-card-body">
                        <Text as="h2" textStyle="titleLarge">
                            Worker Heartbeats
                        </Text>
                        <Show
                            when={status().workers.items.length > 0}
                            fallback={
                                <Text as="p" textStyle="bodyMedium" class="lp-muted">
                                    No deployment workers have reported yet.
                                </Text>
                            }
                        >
                            <div class="lp-table-wrap">
                                <table class="lp-table">
                                    <thead>
                                        <tr>
                                            <th>Worker</th>
                                            <th>State</th>
                                            <th>Last seen</th>
                                            <th>Run started</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        <For each={status().workers.items}>
                                            {(worker) => (
                                                <tr>
                                                    <td>
                                                        <code>{worker.name}</code>
                                                    </td>
                                                    <td>
                                                        <span
                                                            class={pillClassForWorkerState(
                                                                worker.state,
                                                            )}
                                                        >
                                                            {worker.state}
                                                        </span>
                                                    </td>
                                                    <td>{worker.lastSeenSecondsAgo}s ago</td>
                                                    <td>{worker.runStartedAt}</td>
                                                </tr>
                                            )}
                                        </For>
                                    </tbody>
                                </table>
                            </div>
                        </Show>
                    </div>
                </Card>
            </div>
        </AppShell>
    );
}
