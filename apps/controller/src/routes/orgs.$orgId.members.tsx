import type { OrganizationRoleName } from "@launchpad-kit/contracts";
import { Button } from "@pureform/solid/button";
import { Card } from "@pureform/solid/card";
import { NativeSelect } from "@pureform/solid/native-select";
import { Text } from "@pureform/solid/text";
import { TextField } from "@pureform/solid/text-field";
import { createFileRoute, useRouter } from "@tanstack/solid-router";
import { createSignal, For, Show } from "solid-js";
import { apiRequest } from "../lib/api";
import { assignableRoles, canRemoveMemberUi } from "../lib/permissions";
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

    const orgPath = () => `/organizations/${view().organization.id}`;
    const ownerCount = () => view().members.filter((m) => m.role === "owner").length;
    const allowedRoles = () => assignableRoles(view().organization.role);

    async function runMemberAction(
        call: () => ReturnType<typeof apiRequest>,
        setErr: (msg: string | null) => void,
    ) {
        setPending(true);
        setErr(null);
        try {
            const result = await call();
            if (!result.ok) {
                setErr(result.message);
                return false;
            }
            await router.invalidate({ sync: true });
            return true;
        } finally {
            setPending(false);
        }
    }

    return (
        <div class="lp-stack">
            <div>
                <Text as="h1" textStyle="headlineMedium">
                    Members & Invitations
                </Text>
                <Text as="p" textStyle="bodySmall" class="lp-muted">
                    Owners can assign or remove any role (except the last owner). Admins can assign
                    and remove deployers and viewers.
                </Text>
            </div>

            <div class="lp-two-col">
                <Card variant="outlined">
                    <div class="lp-card-body">
                        <Text as="h2" textStyle="titleLarge">
                            Members ({view().members.length})
                        </Text>
                        <Show when={memberError()}>
                            {(msg) => (
                                <div role="alert" class="lp-banner lp-banner-error">
                                    <Text as="span" textStyle="bodySmall">
                                        {msg()}
                                    </Text>
                                </div>
                            )}
                        </Show>
                        <div class="lp-table-wrap">
                            <table class="lp-table">
                                <thead>
                                    <tr>
                                        <th>User</th>
                                        <th>Role</th>
                                        <th>Action</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <For each={view().members}>
                                        {(m) => {
                                            const isSelf = m.userId === view().you;
                                            const removable = () =>
                                                canRemoveMemberUi({
                                                    actorRole: view().organization.role,
                                                    targetRole: m.role,
                                                    isSelf,
                                                    ownerCount: ownerCount(),
                                                });
                                            return (
                                                <tr>
                                                    <td>
                                                        <div>{m.name}</div>
                                                        <div class="lp-muted">{m.email}</div>
                                                    </td>
                                                    <td>
                                                        <span class="lp-pill lp-pill-tonal">
                                                            {m.role}
                                                        </span>
                                                    </td>
                                                    <td>
                                                        <Show when={removable()}>
                                                            <Button
                                                                type="button"
                                                                size="small"
                                                                variant="tonal"
                                                                label={isSelf ? "Leave" : "Remove"}
                                                                disabled={pending()}
                                                                onClick={() =>
                                                                    void runMemberAction(
                                                                        () =>
                                                                            apiRequest(
                                                                                "DELETE",
                                                                                `${orgPath()}/members/${m.userId}`,
                                                                            ),
                                                                        setMemberError,
                                                                    )
                                                                }
                                                            />
                                                        </Show>
                                                    </td>
                                                </tr>
                                            );
                                        }}
                                    </For>
                                </tbody>
                            </table>
                        </div>
                    </div>
                </Card>

                <div class="lp-stack">
                    <Show when={view().can.manageMembers}>
                        <Card variant="outlined">
                            <div class="lp-card-body">
                                <Text as="h2" textStyle="titleLarge">
                                    Add member
                                </Text>
                                <form
                                    class="lp-stack-sm"
                                    onSubmit={async (event) => {
                                        event.preventDefault();
                                        const ok = await runMemberAction(
                                            () =>
                                                apiRequest("POST", `${orgPath()}/members`, {
                                                    email: memberEmail(),
                                                    role: memberRole(),
                                                }),
                                            setMemberError,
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
                                    <NativeSelect
                                        aria-label="Member role"
                                        name="role"
                                        value={memberRole()}
                                        onValueChange={(details) => {
                                            setMemberRole(details.value as OrganizationRoleName);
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
                            <div class="lp-card-body">
                                <Text as="h2" textStyle="titleLarge">
                                    Pending invitations ({view().invitations!.length})
                                </Text>
                                <Show when={inviteError()}>
                                    {(msg) => (
                                        <div role="alert" class="lp-banner lp-banner-error">
                                            <Text as="span" textStyle="bodySmall">
                                                {msg()}
                                            </Text>
                                        </div>
                                    )}
                                </Show>
                                <Show
                                    when={view().invitations!.length > 0}
                                    fallback={
                                        <Text as="p" textStyle="bodySmall" class="lp-muted">
                                            No pending invitations.
                                        </Text>
                                    }
                                >
                                    <ul class="lp-list-reset">
                                        <For each={view().invitations!}>
                                            {(inv) => (
                                                <li class="lp-row-between">
                                                    <div class="lp-row">
                                                        <span>{inv.email}</span>
                                                        <span class="lp-pill lp-pill-tonal">
                                                            {inv.role}
                                                        </span>
                                                    </div>
                                                    <Button
                                                        type="button"
                                                        size="small"
                                                        variant="tonal"
                                                        label="Revoke"
                                                        disabled={pending()}
                                                        onClick={() =>
                                                            void runMemberAction(
                                                                () =>
                                                                    apiRequest(
                                                                        "DELETE",
                                                                        `${orgPath()}/invitations/${inv.id}`,
                                                                    ),
                                                                setInviteError,
                                                            )
                                                        }
                                                    />
                                                </li>
                                            )}
                                        </For>
                                    </ul>
                                </Show>
                                <form
                                    class="lp-stack-sm"
                                    onSubmit={async (event) => {
                                        event.preventDefault();
                                        const ok = await runMemberAction(
                                            () =>
                                                apiRequest("POST", `${orgPath()}/invitations`, {
                                                    email: inviteEmail(),
                                                    role: inviteRole(),
                                                }),
                                            setInviteError,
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
                                    <NativeSelect
                                        aria-label="Invitation role"
                                        name="inviteRole"
                                        value={inviteRole()}
                                        onValueChange={(details) => {
                                            setInviteRole(details.value as OrganizationRoleName);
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
        </div>
    );
}
