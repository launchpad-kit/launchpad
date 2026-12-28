import type { OrganizationRoleName } from "@launchpad-kit/contracts";
import { Button } from "@pureform/solid-web/button";
import { Card } from "@pureform/solid-web/card";
import { List } from "@pureform/solid-web/list";
import { ListItem } from "@pureform/solid-web/list-item";
import { Select } from "@pureform/solid-web/select";
import { Table } from "@pureform/solid-web/table";
import { Text } from "@pureform/solid-web/text";
import { TextField } from "@pureform/solid-web/text-field";
import { createFileRoute, useRouter } from "@tanstack/solid-router";
import { createSignal, For, Show } from "solid-js";
import { grid, hstack, vstack } from "../../styled-system/patterns";
import {
    ActionMenu,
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
} from "../components/ui";
import { apiRequest } from "../lib/api";
import { assignableRoles, canRemoveMemberUi } from "../lib/permissions";
import { toaster } from "../lib/toaster";
import { getOrganizationViewFn } from "../server/data";

export const Route = createFileRoute("/orgs/$orgId/members")({
    remountDeps: ({ params }) => params.orgId,
    loader: ({ params }) => getOrganizationViewFn(params.orgId),
    component: OrganizationMembers,
});

function OrganizationMembers() {
    const view = Route.useLoaderData();
    const router = useRouter();
    const [memberEmail, setMemberEmail] = createSignal("");
    const [memberRole, setMemberRole] = createSignal<OrganizationRoleName>("viewer");
    const [inviteEmail, setInviteEmail] = createSignal("");
    const [inviteRole, setInviteRole] = createSignal<OrganizationRoleName>("viewer");
    const [pending, setPending] = createSignal(false);
    const [memberError, setMemberError] = createSignal<string | null>(null);
    const [inviteError, setInviteError] = createSignal<string | null>(null);
    const [confirmAction, setConfirmAction] = createSignal<{
        headline: string;
        body: string;
        confirmLabel: string;
        onConfirm: () => Promise<void>;
    } | null>(null);

    const orgPath = () => `/organizations/${view().organization.id}`;
    const ownerCount = () => view().members.filter((m) => m.role === "owner").length;
    const allowedRoles = () => assignableRoles(view().organization.role);

    async function runMemberAction(
        call: () => ReturnType<typeof apiRequest>,
        setErr: (msg: string | null) => void,
        successTitle: string,
    ) {
        setPending(true);
        setErr(null);
        try {
            const result = await call();
            if (!result.ok) {
                setErr(result.message);
                toaster.error({ title: "Action failed", description: result.message });
                return false;
            }
            toaster.success({ title: successTitle });
            await router.invalidate({ sync: true });
            return true;
        } finally {
            setPending(false);
        }
    }

    return (
        <div class={vstack({ gap: "4", alignItems: "stretch" })}>
            <PageHeader
                title="Members & Invitations"
                description="Owners can assign or remove any role (except the last owner). Admins can assign and remove deployers and viewers."
            />

            <div class={grid({ columns: { base: 1, lg: 2 }, gap: "4", alignItems: "start" })}>
                <Card variant="outlined">
                    <div class={cardBodyClass}>
                        <Text as="h2" textStyle="titleLarge">
                            Members ({view().members.length})
                        </Text>
                        <Show when={memberError()}>
                            {(msg) => (
                                <AlertBanner tone="error">
                                    <Text as="span" textStyle="bodySmall">
                                        {msg()}
                                    </Text>
                                </AlertBanner>
                            )}
                        </Show>
                        <div class={tableWrapClass}>
                            <Table.Root density="-1" class={tableRootClass}>
                                <Table.Header>
                                    <Table.HeaderRow>
                                        <Table.HeaderCell>User</Table.HeaderCell>
                                        <Table.HeaderCell>Role</Table.HeaderCell>
                                        <Table.HeaderCell class={tableActionCellClass}>
                                            <span aria-label="Actions" />
                                        </Table.HeaderCell>
                                    </Table.HeaderRow>
                                </Table.Header>
                                <Table.Body>
                                    <For each={view().members}>
                                        {(m, idx) => {
                                            const isSelf = () => m.userId === view().you;
                                            const removable = () =>
                                                canRemoveMemberUi({
                                                    actorRole: view().organization.role,
                                                    targetRole: m.role,
                                                    isSelf: isSelf(),
                                                    ownerCount: ownerCount(),
                                                });
                                            return (
                                                <Table.Row value={m.userId} index={idx()}>
                                                    <Table.Cell class={tableCellClass}>
                                                        <div class={tableCellStackClass}>
                                                            <span>{m.name}</span>
                                                            <Text
                                                                as="span"
                                                                textStyle="bodySmall"
                                                                class={mutedTextClass}
                                                            >
                                                                {m.email}
                                                            </Text>
                                                        </div>
                                                    </Table.Cell>
                                                    <Table.Cell class={tableCellClass}>
                                                        <StatusChip
                                                            label={m.role}
                                                            color="secondary"
                                                        />
                                                    </Table.Cell>
                                                    <Table.Cell class={tableActionCellClass}>
                                                        <Show when={removable()}>
                                                            <ActionMenu
                                                                ariaLabel={`Actions for ${m.email}`}
                                                                disabled={pending()}
                                                                items={[
                                                                    {
                                                                        value: "remove",
                                                                        label: isSelf()
                                                                            ? "Leave organization"
                                                                            : "Remove member",
                                                                        icon: isSelf()
                                                                            ? "logout"
                                                                            : "person_remove",
                                                                        tone: "error",
                                                                        onSelect: () => {
                                                                            const self = isSelf();
                                                                            setConfirmAction({
                                                                                headline: self
                                                                                    ? "Leave organization?"
                                                                                    : `Remove ${m.name}?`,
                                                                                body: self
                                                                                    ? `You will lose access to ${view().organization.name} and any API keys you created here will be disabled.`
                                                                                    : `Remove ${m.email} (${m.role}) from ${view().organization.name}? Any API keys they created will be disabled.`,
                                                                                confirmLabel: self
                                                                                    ? "Leave"
                                                                                    : "Remove member",
                                                                                onConfirm:
                                                                                    async () => {
                                                                                        setConfirmAction(
                                                                                            null,
                                                                                        );
                                                                                        await runMemberAction(
                                                                                            () =>
                                                                                                apiRequest(
                                                                                                    "DELETE",
                                                                                                    `${orgPath()}/members/${m.userId}`,
                                                                                                ),
                                                                                            setMemberError,
                                                                                            self
                                                                                                ? "Left organization"
                                                                                                : `Removed ${m.email}`,
                                                                                        );
                                                                                    },
                                                                            });
                                                                        },
                                                                    },
                                                                ]}
                                                            />
                                                        </Show>
                                                    </Table.Cell>
                                                </Table.Row>
                                            );
                                        }}
                                    </For>
                                </Table.Body>
                            </Table.Root>
                        </div>
                    </div>
                </Card>

                <div class={vstack({ gap: "4", alignItems: "stretch" })}>
                    <Show when={view().can.manageMembers}>
                        <Card variant="outlined">
                            <div class={cardBodyClass}>
                                <Text as="h2" textStyle="titleLarge">
                                    Add member
                                </Text>
                                <form
                                    class={vstack({ gap: "3", alignItems: "stretch" })}
                                    onSubmit={async (event) => {
                                        event.preventDefault();
                                        const email = memberEmail();
                                        const ok = await runMemberAction(
                                            () =>
                                                apiRequest("POST", `${orgPath()}/members`, {
                                                    email,
                                                    role: memberRole(),
                                                }),
                                            setMemberError,
                                            `Added ${email}`,
                                        );
                                        if (ok) setMemberEmail("");
                                    }}
                                >
                                    <TextField
                                        variant="outlined"
                                        label="Existing user email"
                                        name="email"
                                        type="email"
                                        value={memberEmail()}
                                        onValueChange={(details) => setMemberEmail(details.value)}
                                        required
                                    />
                                    <Select
                                        variant="outlined"
                                        label="Member role"
                                        name="role"
                                        value={memberRole()}
                                        onValueChange={(details) => {
                                            if (details.value) {
                                                setMemberRole(
                                                    details.value as OrganizationRoleName,
                                                );
                                            }
                                        }}
                                        items={allowedRoles().map((role) => ({
                                            value: role,
                                            label: role,
                                        }))}
                                    />
                                    <div>
                                        <Button
                                            type="submit"
                                            variant="filled"
                                            label={pending() ? "Adding…" : "Add member"}
                                            disabled={pending()}
                                        />
                                    </div>
                                </form>
                            </div>
                        </Card>
                    </Show>

                    <Show when={view().invitations !== null}>
                        <Card variant="outlined">
                            <div class={cardBodyClass}>
                                <Text as="h2" textStyle="titleLarge">
                                    Pending invitations ({view().invitations!.length})
                                </Text>
                                <Show when={inviteError()}>
                                    {(msg) => (
                                        <AlertBanner tone="error">
                                            <Text as="span" textStyle="bodySmall">
                                                {msg()}
                                            </Text>
                                        </AlertBanner>
                                    )}
                                </Show>
                                <Show
                                    when={view().invitations!.length > 0}
                                    fallback={
                                        <Text as="p" textStyle="bodySmall" class={mutedTextClass}>
                                            No pending invitations.
                                        </Text>
                                    }
                                >
                                    <List.Root>
                                        <For each={view().invitations!}>
                                            {(inv) => (
                                                <List.Item>
                                                    <ListItem
                                                        headline={inv.email}
                                                        trailingControl
                                                        trailing={
                                                            <div class={hstack({ gap: "2" })}>
                                                                <StatusChip
                                                                    label={inv.role}
                                                                    color="secondary"
                                                                />
                                                                <ActionMenu
                                                                    ariaLabel={`Actions for invitation ${inv.email}`}
                                                                    disabled={pending()}
                                                                    items={[
                                                                        {
                                                                            value: "revoke",
                                                                            label: "Revoke invitation",
                                                                            icon: "cancel",
                                                                            tone: "error",
                                                                            onSelect: () =>
                                                                                setConfirmAction({
                                                                                    headline:
                                                                                        "Revoke invitation?",
                                                                                    body: `Revoke the pending ${inv.role} invitation for ${inv.email}?`,
                                                                                    confirmLabel:
                                                                                        "Revoke invitation",
                                                                                    onConfirm:
                                                                                        async () => {
                                                                                            setConfirmAction(
                                                                                                null,
                                                                                            );
                                                                                            await runMemberAction(
                                                                                                () =>
                                                                                                    apiRequest(
                                                                                                        "DELETE",
                                                                                                        `${orgPath()}/invitations/${inv.id}`,
                                                                                                    ),
                                                                                                setInviteError,
                                                                                                `Revoked invitation for ${inv.email}`,
                                                                                            );
                                                                                        },
                                                                                }),
                                                                        },
                                                                    ]}
                                                                />
                                                            </div>
                                                        }
                                                    />
                                                </List.Item>
                                            )}
                                        </For>
                                    </List.Root>
                                </Show>
                                <form
                                    class={vstack({ gap: "3", alignItems: "stretch" })}
                                    onSubmit={async (event) => {
                                        event.preventDefault();
                                        const email = inviteEmail();
                                        const ok = await runMemberAction(
                                            () =>
                                                apiRequest("POST", `${orgPath()}/invitations`, {
                                                    email,
                                                    role: inviteRole(),
                                                }),
                                            setInviteError,
                                            `Invitation sent to ${email}`,
                                        );
                                        if (ok) setInviteEmail("");
                                    }}
                                >
                                    <TextField
                                        variant="outlined"
                                        label="Invite by email"
                                        name="inviteEmail"
                                        type="email"
                                        value={inviteEmail()}
                                        onValueChange={(details) => setInviteEmail(details.value)}
                                        required
                                    />
                                    <Select
                                        variant="outlined"
                                        label="Invitation role"
                                        name="inviteRole"
                                        value={inviteRole()}
                                        onValueChange={(details) => {
                                            if (details.value) {
                                                setInviteRole(
                                                    details.value as OrganizationRoleName,
                                                );
                                            }
                                        }}
                                        items={allowedRoles().map((role) => ({
                                            value: role,
                                            label: role,
                                        }))}
                                    />
                                    <div>
                                        <Button
                                            type="submit"
                                            variant="filled"
                                            label={pending() ? "Sending…" : "Send invitation"}
                                            disabled={pending()}
                                        />
                                    </div>
                                </form>
                            </div>
                        </Card>
                    </Show>
                </div>
            </div>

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
                confirmColor="error"
                pending={pending()}
                onConfirm={() => {
                    const action = confirmAction();
                    if (action) void action.onConfirm();
                }}
            />
        </div>
    );
}
