import type { InstanceRoleName, UserStatusFilter, UserSummary } from "@launchpad-kit/contracts";
import { MaterialSymbol } from "@pureform/icons-material-symbols/solid";
import { Button } from "@pureform/solid-web/button";
import { Card } from "@pureform/solid-web/card";
import { Dialog } from "@pureform/solid-web/dialog";
import { IconButton } from "@pureform/solid-web/icon-button";
import { Select } from "@pureform/solid-web/select";
import { Table } from "@pureform/solid-web/table";
import { Text } from "@pureform/solid-web/text";
import { TextField } from "@pureform/solid-web/text-field";
import { createFileRoute, redirect } from "@tanstack/solid-router";
import { createSignal, For, Show } from "solid-js";
import { flex, hstack, vstack } from "../../styled-system/patterns";
import { AppShell, type NavItem } from "../components/app-shell";
import {
    ActionMenu,
    type ActionMenuItem,
    AlertBanner,
    cardBodyClass,
    ConfirmDialog,
    mutedTextClass,
    PageHeader,
    StatusChip,
    tableActionCellClass,
    tableCellClass,
    tableCellStackClass,
    tableRootClass,
    tableWrapClass,
    type SemanticTone,
} from "../components/ui";
import { apiCall } from "../lib/api";
import { toaster } from "../lib/toaster";
import { getFeaturesFn, getOperatorUsersViewFn } from "../server/data";
import { getCurrentUser } from "../server/session";

export const Route = createFileRoute("/operator_/users")({
    beforeLoad: async () => {
        const user = await getCurrentUser();
        if (!user) {
            throw redirect({ to: "/login" });
        }
        if (user.role !== "operator" && user.role !== "support") {
            throw redirect({ to: "/" });
        }
        return { user };
    },
    loader: async () => {
        const [view, features] = await Promise.all([getOperatorUsersViewFn(), getFeaturesFn()]);
        return { view, features };
    },
    component: OperatorUsersPage,
});

function toneForRole(role: InstanceRoleName): SemanticTone {
    if (role === "operator") return "primary";
    if (role === "support") return "info";
    return "secondary";
}

function OperatorUsersPage() {
    const context = Route.useRouteContext();
    const initial = Route.useLoaderData();

    const [users, setUsers] = createSignal<UserSummary[]>(initial().view.users);
    const [nextCursor, setNextCursor] = createSignal<string | null>(initial().view.next);
    const [query, setQuery] = createSignal("");
    const [roleFilter, setRoleFilter] = createSignal<InstanceRoleName | "all">("all");
    const [statusFilter, setStatusFilter] = createSignal<UserStatusFilter>("all");
    const [loading, setLoading] = createSignal(false);
    const [error, setError] = createSignal<string | null>(null);

    const [provisionOpen, setProvisionOpen] = createSignal(false);
    const [provEmail, setProvEmail] = createSignal("");
    const [provName, setProvName] = createSignal("");
    const [provPassword, setProvPassword] = createSignal("");
    const [provError, setProvError] = createSignal<string | null>(null);
    const [provPending, setProvPending] = createSignal(false);

    const [roleTarget, setRoleTarget] = createSignal<UserSummary | null>(null);
    const [selectedRole, setSelectedRole] = createSignal<InstanceRoleName>("user");
    const [roleError, setRoleError] = createSignal<string | null>(null);
    const [rolePending, setRolePending] = createSignal(false);

    const [resetTarget, setResetTarget] = createSignal<UserSummary | null>(null);
    const [newPassword, setNewPassword] = createSignal("");
    const [resetError, setResetError] = createSignal<string | null>(null);
    const [resetPending, setResetPending] = createSignal(false);

    const [confirmAction, setConfirmAction] = createSignal<{
        headline: string;
        body: string;
        confirmLabel: string;
        confirmColor?: SemanticTone;
        onConfirm: () => Promise<void>;
    } | null>(null);
    const [actionPending, setActionPending] = createSignal(false);

    const canManage = () => initial().view.canManage;
    const you = () => initial().view.you;

    const navItems: NavItem[] = [
        { value: "orgs", label: "Organizations", icon: "domain", to: "/" },
        { value: "operator", label: "Instance Status", icon: "monitoring", to: "/operator" },
        { value: "users", label: "Users", icon: "group", to: "/operator/users" },
    ];

    const [appliedFilters, setAppliedFilters] = createSignal<{
        q: string;
        role: InstanceRoleName | "all";
        status: UserStatusFilter;
    }>({ q: "", role: "all", status: "all" });
    let fetchSeq = 0;

    async function fetchUsers(cursor?: string, nextAppliedQuery?: string) {
        const seq = ++fetchSeq;
        setLoading(true);
        setError(null);
        try {
            const filters = cursor
                ? appliedFilters()
                : {
                      q: (nextAppliedQuery ?? appliedFilters().q).trim(),
                      role: roleFilter(),
                      status: statusFilter(),
                  };
            const params = new URLSearchParams();
            params.set("limit", "50");
            if (filters.q) params.set("q", filters.q);
            if (filters.role !== "all") params.set("role", filters.role);
            if (filters.status !== "all") params.set("status", filters.status);
            if (cursor) params.set("cursor", cursor);

            const result = await apiCall<{ items: UserSummary[]; next: string | null }>(
                "GET",
                `/users?${params.toString()}`,
            );
            if (seq !== fetchSeq) return;
            if (!result.ok) {
                setError(result.message);
                return;
            }
            if (cursor) {
                setUsers((prev) => [...prev, ...result.data.items]);
            } else {
                setAppliedFilters(filters);
                setUsers(result.data.items);
            }
            setNextCursor(result.data.next);
        } finally {
            if (seq === fetchSeq) {
                setLoading(false);
            }
        }
    }

    async function submitProvision(event: SubmitEvent) {
        event.preventDefault();
        setProvPending(true);
        setProvError(null);
        try {
            const result = await apiCall("POST", "/users", {
                json: {
                    email: provEmail(),
                    name: provName(),
                    password: provPassword(),
                },
            });
            if (!result.ok) {
                setProvError(result.message);
                return;
            }
            toaster.success({ title: "User provisioned", description: provEmail() });
            setProvEmail("");
            setProvName("");
            setProvPassword("");
            setProvisionOpen(false);
            await fetchUsers();
        } finally {
            setProvPending(false);
        }
    }

    async function submitRoleChange(event: SubmitEvent) {
        event.preventDefault();
        const target = roleTarget();
        if (!target) return;
        setRolePending(true);
        setRoleError(null);
        try {
            const result = await apiCall("PATCH", `/users/${target.id}/role`, {
                json: { role: selectedRole() },
            });
            if (!result.ok) {
                setRoleError(result.message);
                return;
            }
            toaster.success({
                title: "Role updated",
                description: `${target.email} is now ${selectedRole()}.`,
            });
            setRoleTarget(null);
            await fetchUsers();
        } finally {
            setRolePending(false);
        }
    }

    async function submitResetPassword(event: SubmitEvent) {
        event.preventDefault();
        const target = resetTarget();
        if (!target) return;
        setResetPending(true);
        setResetError(null);
        try {
            const result = await apiCall<{ revokedSessions: number; revokedKeys: number }>(
                "POST",
                `/users/${target.id}/reset-password`,
                { json: { password: newPassword() } },
            );
            if (!result.ok) {
                setResetError(result.message);
                return;
            }
            toaster.success({
                title: "Password reset",
                description: `${target.email} · ${result.data.revokedSessions} session(s) and ${result.data.revokedKeys} key(s) revoked.`,
            });
            setNewPassword("");
            setResetTarget(null);
            await fetchUsers();
        } finally {
            setResetPending(false);
        }
    }

    async function runConfirmedMutation(
        method: "POST" | "DELETE",
        path: string,
        successTitle: string,
        successDetail?: (data: Record<string, unknown>) => string,
    ) {
        setActionPending(true);
        setError(null);
        try {
            const result = await apiCall<Record<string, unknown>>(method, path);
            if (!result.ok) {
                setError(result.message);
                toaster.error({ title: "Action failed", description: result.message });
                return;
            }
            toaster.success({
                title: successTitle,
                description: successDetail ? successDetail(result.data) : undefined,
            });
            setConfirmAction(null);
            await fetchUsers();
        } finally {
            setActionPending(false);
        }
    }

    function actionsForUser(u: UserSummary): ActionMenuItem[] {
        if (!canManage()) return [];
        const isSelf = u.id === you();
        const isDisabled = u.disabledAt !== null;
        const items: ActionMenuItem[] = [
            {
                value: "role",
                label: "Change role",
                icon: "admin_panel_settings",
                disabled: isSelf,
                onSelect: () => {
                    setRoleError(null);
                    setSelectedRole(u.role);
                    setRoleTarget(u);
                },
            },
            {
                value: "reset-password",
                label: "Reset password",
                icon: "password",
                onSelect: () => {
                    setResetError(null);
                    setNewPassword("");
                    setResetTarget(u);
                },
            },
            {
                value: "revoke-sessions",
                label: "Revoke sessions & keys",
                icon: "logout",
                disabled: isSelf,
                onSelect: () => {
                    setConfirmAction({
                        headline: "Revoke sessions and API keys?",
                        body: `All active sessions, API keys, and pending password reset tokens for ${u.email} will be revoked immediately.`,
                        confirmLabel: "Revoke all",
                        confirmColor: "warning",
                        onConfirm: () =>
                            runConfirmedMutation(
                                "POST",
                                `/users/${u.id}/revoke-sessions`,
                                "Credentials revoked",
                                (d) =>
                                    `${d.revokedSessions ?? 0} session(s), ${d.revokedKeys ?? 0} key(s), ${d.revokedTokens ?? 0} token(s) revoked.`,
                            ),
                    });
                },
            },
        ];

        if (isDisabled) {
            items.push({
                value: "enable",
                label: "Enable account",
                icon: "check_circle",
                tone: "success",
                onSelect: () => {
                    setConfirmAction({
                        headline: "Re-enable user account?",
                        body: `${u.email} will be able to sign in again.`,
                        confirmLabel: "Enable",
                        confirmColor: "primary",
                        onConfirm: () =>
                            runConfirmedMutation(
                                "POST",
                                `/users/${u.id}/enable`,
                                "Account enabled",
                                () => `${u.email} is now active.`,
                            ),
                    });
                },
            });
        } else {
            items.push({
                value: "disable",
                label: "Disable account",
                icon: "block",
                tone: "warning",
                disabled: isSelf,
                onSelect: () => {
                    setConfirmAction({
                        headline: "Disable user account?",
                        body: `${u.email} will be blocked from signing in, and all of their sessions and API keys will be revoked.`,
                        confirmLabel: "Disable",
                        confirmColor: "warning",
                        onConfirm: () =>
                            runConfirmedMutation(
                                "POST",
                                `/users/${u.id}/disable`,
                                "Account disabled",
                                (d) =>
                                    `${u.email} disabled (${d.revokedSessions ?? 0} session(s), ${d.revokedKeys ?? 0} key(s) revoked).`,
                            ),
                    });
                },
            });
        }

        items.push({
            value: "delete",
            label: "Delete account",
            icon: "delete",
            tone: "error",
            disabled: isSelf,
            onSelect: () => {
                setConfirmAction({
                    headline: "Delete user account?",
                    body: `Permanently delete ${u.email}. Accounts that are sole organization owners or referenced by deployment/audit history cannot be deleted — disable them instead.`,
                    confirmLabel: "Delete",
                    confirmColor: "error",
                    onConfirm: () =>
                        runConfirmedMutation(
                            "DELETE",
                            `/users/${u.id}`,
                            "User deleted",
                            () => `${u.email} was permanently deleted.`,
                        ),
                });
            },
        });

        return items;
    }

    return (
        <AppShell
            user={context().user}
            navItems={navItems}
            activeNav="users"
            showDocsLink={initial().features.docs}
        >
            <div class={vstack({ gap: "4", alignItems: "stretch" })}>
                <PageHeader
                    title="Users"
                    description={
                        canManage()
                            ? "Manage instance accounts, roles, sessions, and access."
                            : "Read-only directory of instance accounts (support role)."
                    }
                    actions={
                        <div class={hstack({ gap: "2" })}>
                            <Show when={canManage()}>
                                <Button
                                    type="button"
                                    variant="filled"
                                    label="Provision user"
                                    icon={<MaterialSymbol name="person_add" />}
                                    onClick={() => {
                                        setProvError(null);
                                        setProvisionOpen(true);
                                    }}
                                />
                            </Show>
                            <IconButton
                                type="button"
                                variant="tonal"
                                aria-label="Refresh users"
                                title="Refresh users"
                                icon={<MaterialSymbol name="refresh" />}
                                disabled={loading()}
                                onClick={() => void fetchUsers()}
                            />
                        </div>
                    }
                />

                <Show when={canManage() && !initial().view.sessionFresh}>
                    <AlertBanner tone="warning" title="Recent sign-in required for changes">
                        <Text as="span" textStyle="bodySmall">
                            Your session is older than 15 minutes. Sign out and sign back in before
                            provisioning, modifying, disabling, or deleting users.
                        </Text>
                    </AlertBanner>
                </Show>

                <Show when={error()}>
                    {(msg) => (
                        <AlertBanner tone="error">
                            <Text as="span" textStyle="bodySmall">
                                {msg()}
                            </Text>
                        </AlertBanner>
                    )}
                </Show>

                <Card variant="outlined">
                    <div class={cardBodyClass}>
                        <form
                            onSubmit={(e) => {
                                e.preventDefault();
                                void fetchUsers(undefined, query().trim());
                            }}
                            class={flex({ gap: "3", wrap: "wrap", align: "flex-end" })}
                        >
                            <TextField
                                variant="outlined"
                                label="Search email or name"
                                name="q"
                                value={query()}
                                onValueChange={(d) => setQuery(d.value)}
                            />
                            <Select
                                variant="outlined"
                                label="Role"
                                name="role"
                                value={roleFilter()}
                                onValueChange={(d) => {
                                    if (d.value) {
                                        setRoleFilter(d.value as InstanceRoleName | "all");
                                        void fetchUsers();
                                    }
                                }}
                                items={[
                                    { value: "all", label: "All roles" },
                                    { value: "operator", label: "Operator" },
                                    { value: "support", label: "Support" },
                                    { value: "user", label: "User" },
                                ]}
                            />
                            <Select
                                variant="outlined"
                                label="Status"
                                name="status"
                                value={statusFilter()}
                                onValueChange={(d) => {
                                    if (d.value) {
                                        setStatusFilter(d.value as UserStatusFilter);
                                        void fetchUsers();
                                    }
                                }}
                                items={[
                                    { value: "all", label: "All statuses" },
                                    { value: "active", label: "Active" },
                                    { value: "disabled", label: "Disabled" },
                                ]}
                            />
                            <Button
                                type="submit"
                                variant="tonal"
                                label={loading() ? "Searching…" : "Search"}
                                disabled={loading()}
                            />
                        </form>

                        <div class={tableWrapClass}>
                            <Table.Root density="-1" class={tableRootClass}>
                                <Table.Header>
                                    <Table.HeaderRow>
                                        <Table.HeaderCell>User</Table.HeaderCell>
                                        <Table.HeaderCell>Role</Table.HeaderCell>
                                        <Table.HeaderCell>Status</Table.HeaderCell>
                                        <Table.HeaderCell>Sessions</Table.HeaderCell>
                                        <Table.HeaderCell>Orgs</Table.HeaderCell>
                                        <Show when={canManage()}>
                                            <Table.HeaderCell class={tableActionCellClass}>
                                                <span aria-label="Actions" />
                                            </Table.HeaderCell>
                                        </Show>
                                    </Table.HeaderRow>
                                </Table.Header>
                                <Table.Body>
                                    <For each={users()}>
                                        {(u, idx) => (
                                            <Table.Row value={u.id} index={idx()}>
                                                <Table.Cell class={tableCellClass}>
                                                    <div class={tableCellStackClass}>
                                                        <span>
                                                            {u.name}
                                                            <Show when={u.id === you()}>
                                                                {" "}
                                                                <Text
                                                                    as="span"
                                                                    textStyle="bodySmall"
                                                                    class={mutedTextClass}
                                                                >
                                                                    (you)
                                                                </Text>
                                                            </Show>
                                                        </span>
                                                        <Text
                                                            as="span"
                                                            textStyle="bodySmall"
                                                            class={mutedTextClass}
                                                        >
                                                            {u.email}
                                                            {u.emailVerified ? "" : " · unverified"}
                                                        </Text>
                                                    </div>
                                                </Table.Cell>
                                                <Table.Cell class={tableCellClass}>
                                                    <StatusChip
                                                        label={u.role}
                                                        color={toneForRole(u.role)}
                                                    />
                                                </Table.Cell>
                                                <Table.Cell class={tableCellClass}>
                                                    <StatusChip
                                                        label={u.disabledAt ? "disabled" : "active"}
                                                        color={u.disabledAt ? "error" : "success"}
                                                    />
                                                </Table.Cell>
                                                <Table.Cell class={tableCellClass}>
                                                    {u.activeSessionCount}
                                                </Table.Cell>
                                                <Table.Cell class={tableCellClass}>
                                                    {u.organizationCount}
                                                </Table.Cell>
                                                <Show when={canManage()}>
                                                    <Table.Cell class={tableActionCellClass}>
                                                        <ActionMenu
                                                            ariaLabel={`Actions for ${u.email}`}
                                                            items={actionsForUser(u)}
                                                            disabled={actionPending()}
                                                        />
                                                    </Table.Cell>
                                                </Show>
                                            </Table.Row>
                                        )}
                                    </For>
                                </Table.Body>
                            </Table.Root>
                        </div>

                        <Show when={users().length === 0}>
                            <Text as="p" textStyle="bodySmall" class={mutedTextClass}>
                                No users match the current filters.
                            </Text>
                        </Show>

                        <Show when={nextCursor()}>
                            {(cursor) => (
                                <div>
                                    <Button
                                        type="button"
                                        variant="tonal"
                                        label={loading() ? "Loading…" : "Load more"}
                                        disabled={loading()}
                                        onClick={() => void fetchUsers(cursor())}
                                    />
                                </div>
                            )}
                        </Show>
                    </div>
                </Card>
            </div>

            <Dialog.Root open={provisionOpen()} onOpenChange={(d) => setProvisionOpen(d.open)}>
                <Dialog.Backdrop />
                <Dialog.Positioner>
                    <Dialog.Content>
                        <Dialog.Headline>Provision user</Dialog.Headline>
                        <Dialog.Body>
                            <form
                                id="provision-user-form"
                                onSubmit={submitProvision}
                                class={vstack({ gap: "3", alignItems: "stretch" })}
                            >
                                <TextField
                                    variant="outlined"
                                    label="Name"
                                    name="name"
                                    value={provName()}
                                    onValueChange={(d) => setProvName(d.value)}
                                    required
                                />
                                <TextField
                                    variant="outlined"
                                    label="Email"
                                    name="email"
                                    type="email"
                                    value={provEmail()}
                                    onValueChange={(d) => setProvEmail(d.value)}
                                    required
                                />
                                <TextField
                                    variant="outlined"
                                    label="Initial password (min 12 characters)"
                                    name="password"
                                    type="password"
                                    value={provPassword()}
                                    onValueChange={(d) => setProvPassword(d.value)}
                                    required
                                />
                                <Show when={provError()}>
                                    {(msg) => (
                                        <AlertBanner tone="error">
                                            <Text as="span" textStyle="bodySmall">
                                                {msg()}
                                            </Text>
                                        </AlertBanner>
                                    )}
                                </Show>
                            </form>
                        </Dialog.Body>
                        <Dialog.Actions>
                            <Dialog.CloseTrigger
                                as={Button}
                                type="button"
                                variant="text"
                                label="Cancel"
                                disabled={provPending()}
                            />
                            <Button
                                type="submit"
                                form="provision-user-form"
                                variant="filled"
                                label={provPending() ? "Provisioning…" : "Provision"}
                                disabled={provPending()}
                            />
                        </Dialog.Actions>
                    </Dialog.Content>
                </Dialog.Positioner>
            </Dialog.Root>

            <Dialog.Root
                open={roleTarget() !== null}
                onOpenChange={(d) => {
                    if (!d.open) setRoleTarget(null);
                }}
            >
                <Dialog.Backdrop />
                <Dialog.Positioner>
                    <Dialog.Content>
                        <Dialog.Headline>Change instance role</Dialog.Headline>
                        <Dialog.Body>
                            <form
                                id="change-role-form"
                                onSubmit={submitRoleChange}
                                class={vstack({ gap: "3", alignItems: "stretch" })}
                            >
                                <Text as="p" textStyle="bodySmall" class={mutedTextClass}>
                                    Target: {roleTarget()?.email}
                                    {initial().view.singleOperatorMode
                                        ? " · Single-operator mode is enabled on this instance."
                                        : ""}
                                </Text>
                                <Select
                                    variant="outlined"
                                    label="Instance role"
                                    name="role"
                                    value={selectedRole()}
                                    onValueChange={(d) => {
                                        if (d.value) {
                                            setSelectedRole(d.value as InstanceRoleName);
                                        }
                                    }}
                                    items={[
                                        { value: "user", label: "user (standard account)" },
                                        { value: "support", label: "support (read-only instance)" },
                                        { value: "operator", label: "operator (full instance)" },
                                    ]}
                                />
                                <Show when={roleError()}>
                                    {(msg) => (
                                        <AlertBanner tone="error">
                                            <Text as="span" textStyle="bodySmall">
                                                {msg()}
                                            </Text>
                                        </AlertBanner>
                                    )}
                                </Show>
                            </form>
                        </Dialog.Body>
                        <Dialog.Actions>
                            <Dialog.CloseTrigger
                                as={Button}
                                type="button"
                                variant="text"
                                label="Cancel"
                                disabled={rolePending()}
                            />
                            <Button
                                type="submit"
                                form="change-role-form"
                                variant="filled"
                                label={rolePending() ? "Saving…" : "Save role"}
                                disabled={rolePending()}
                            />
                        </Dialog.Actions>
                    </Dialog.Content>
                </Dialog.Positioner>
            </Dialog.Root>

            <Dialog.Root
                open={resetTarget() !== null}
                onOpenChange={(d) => {
                    if (!d.open) setResetTarget(null);
                }}
            >
                <Dialog.Backdrop />
                <Dialog.Positioner>
                    <Dialog.Content>
                        <Dialog.Headline>Reset password</Dialog.Headline>
                        <Dialog.Body>
                            <form
                                id="reset-password-form"
                                onSubmit={submitResetPassword}
                                class={vstack({ gap: "3", alignItems: "stretch" })}
                            >
                                <Text as="p" textStyle="bodySmall" class={mutedTextClass}>
                                    Sets a new password for {resetTarget()?.email} and revokes all
                                    of their active sessions and API keys.
                                </Text>
                                <TextField
                                    variant="outlined"
                                    label="New password (min 12 characters)"
                                    name="password"
                                    type="password"
                                    value={newPassword()}
                                    onValueChange={(d) => setNewPassword(d.value)}
                                    required
                                />
                                <Show when={resetError()}>
                                    {(msg) => (
                                        <AlertBanner tone="error">
                                            <Text as="span" textStyle="bodySmall">
                                                {msg()}
                                            </Text>
                                        </AlertBanner>
                                    )}
                                </Show>
                            </form>
                        </Dialog.Body>
                        <Dialog.Actions>
                            <Dialog.CloseTrigger
                                as={Button}
                                type="button"
                                variant="text"
                                label="Cancel"
                                disabled={resetPending()}
                            />
                            <Button
                                type="submit"
                                form="reset-password-form"
                                variant="filled"
                                label={resetPending() ? "Resetting…" : "Reset password"}
                                disabled={resetPending()}
                            />
                        </Dialog.Actions>
                    </Dialog.Content>
                </Dialog.Positioner>
            </Dialog.Root>

            <ConfirmDialog
                open={confirmAction() !== null}
                onOpenChange={(open) => {
                    if (!open) setConfirmAction(null);
                }}
                headline={confirmAction()?.headline ?? ""}
                body={
                    <Text as="p" textStyle="bodyMedium">
                        {confirmAction()?.body ?? ""}
                    </Text>
                }
                confirmLabel={confirmAction()?.confirmLabel ?? "Confirm"}
                confirmColor={confirmAction()?.confirmColor ?? "error"}
                pending={actionPending()}
                onConfirm={() => confirmAction()?.onConfirm()}
            />
        </AppShell>
    );
}
