import { Button } from "@pureform/solid-web/button";
import { Card } from "@pureform/solid-web/card";
import { Text } from "@pureform/solid-web/text";
import { TextField } from "@pureform/solid-web/text-field";
import { createFileRoute, redirect, useNavigate, useRouter } from "@tanstack/solid-router";
import { createSignal, For, Show } from "solid-js";
import { css } from "../../styled-system/css";
import { flex, grid, vstack } from "../../styled-system/patterns";
import { AppShell, type NavItem } from "../components/app-shell";
import {
    AlertBanner,
    cardBodyClass,
    mutedTextClass,
    PageHeader,
    StatusChip,
} from "../components/ui";
import { apiRequest } from "../lib/api";
import { toaster } from "../lib/toaster";
import { getFeaturesFn, listOrganizationsFn } from "../server/data";
import { getCurrentUser } from "../server/session";

export const Route = createFileRoute("/")({
    beforeLoad: async () => {
        const user = await getCurrentUser();
        if (!user) {
            throw redirect({ to: "/login" });
        }
        return { user };
    },
    loader: async () => {
        const [organizations, features] = await Promise.all([
            listOrganizationsFn(),
            getFeaturesFn(),
        ]);
        return { organizations, features };
    },
    component: Home,
});

function isOrdinaryClick(event: MouseEvent): boolean {
    return (
        !event.defaultPrevented &&
        event.button === 0 &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        !event.altKey
    );
}

function Home() {
    const context = Route.useRouteContext();
    const data = Route.useLoaderData();
    const navigate = useNavigate();

    const isOperator = () => context().user.role === "operator";
    const isStaff = () => context().user.role === "operator" || context().user.role === "support";
    const canCreateOrg = () =>
        isOperator() || (data().features.selfServiceOrgs && context().user.emailVerified);
    const needsVerificationForSelfServiceOrg = () =>
        !isOperator() && data().features.selfServiceOrgs && !context().user.emailVerified;
    const [resendingVerification, setResendingVerification] = createSignal(false);

    async function resendVerification() {
        setResendingVerification(true);
        try {
            const response = await fetch("/api/auth/send-verification-email", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    email: context().user.email,
                    callbackURL: "/verify-email",
                }),
            });
            if (!response.ok) {
                toaster.error({
                    title: "Could not send verification email",
                    description: "Please try again shortly.",
                });
                return;
            }
            toaster.success({
                title: "Verification email sent",
                description: `Check ${context().user.email} for a verification link.`,
            });
        } catch {
            toaster.error({
                title: "Connection error",
                description: "Could not reach the server to resend your verification email.",
            });
        } finally {
            setResendingVerification(false);
        }
    }

    const navItems = (): NavItem[] => {
        const items: NavItem[] = [
            { value: "orgs", label: "Organizations", icon: "domain", to: "/" },
        ];
        if (isStaff()) {
            items.push(
                {
                    value: "operator",
                    label: "Instance Status",
                    icon: "monitoring",
                    to: "/operator",
                },
                {
                    value: "users",
                    label: "Users",
                    icon: "group",
                    to: "/operator/users",
                },
            );
        }
        return items;
    };

    return (
        <AppShell
            user={context().user}
            navItems={navItems()}
            activeNav="orgs"
            showDocsLink={data().features.docs}
        >
            <div class={vstack({ gap: "4", alignItems: "stretch" })}>
                <PageHeader
                    title="Organizations"
                    description="Select an organization workspace to manage projects, apps, deployments, aliases, and access."
                />

                <Show when={data().features.email && !context().user.emailVerified}>
                    <AlertBanner tone="warning" title="Verify your email address">
                        <div
                            class={flex({
                                justify: "space-between",
                                align: "center",
                                gap: "3",
                                wrap: "wrap",
                            })}
                        >
                            <Text as="span" textStyle="bodySmall">
                                Your email address ({context().user.email}) is not verified yet.
                            </Text>
                            <Button
                                type="button"
                                variant="tonal"
                                label={
                                    resendingVerification()
                                        ? "Sending…"
                                        : "Resend verification email"
                                }
                                disabled={resendingVerification()}
                                onClick={() => void resendVerification()}
                            />
                        </div>
                    </AlertBanner>
                </Show>

                <Show
                    when={data().organizations.length > 0}
                    fallback={
                        <Card variant="outlined">
                            <div class={cardBodyClass}>
                                <Text as="p" textStyle="bodyMedium">
                                    You are not a member of any organization.
                                    {canCreateOrg()
                                        ? isOperator()
                                            ? " Create one below and name its first owner."
                                            : " Create one below to get started."
                                        : " Ask the operator to add you to one."}
                                </Text>
                            </div>
                        </Card>
                    }
                >
                    <div
                        class={grid({
                            columns: { base: 1, sm: 2, lg: 3 },
                            gap: "3",
                        })}
                    >
                        <For each={data().organizations}>
                            {(org) => (
                                <Card
                                    variant="elevated"
                                    href={`/orgs/${org.id}`}
                                    onClick={(event: MouseEvent) => {
                                        if (!isOrdinaryClick(event)) return;
                                        event.preventDefault();
                                        void navigate({
                                            to: "/orgs/$orgId",
                                            params: { orgId: org.id },
                                        });
                                    }}
                                >
                                    <div class={cardBodyClass}>
                                        <div
                                            class={flex({
                                                justify: "space-between",
                                                align: "center",
                                                gap: "3",
                                            })}
                                        >
                                            <Text as="span" textStyle="titleMedium">
                                                {org.name}
                                            </Text>
                                            <StatusChip label={org.role} color="secondary" />
                                        </div>
                                        <Text
                                            as="span"
                                            textStyle="bodySmall"
                                            class={mutedTextClass}
                                        >
                                            <code>{org.slug}</code>
                                        </Text>
                                    </div>
                                </Card>
                            )}
                        </For>
                    </div>
                </Show>

                <Show when={canCreateOrg()}>
                    <CreateOrganization isOperator={isOperator()} />
                </Show>

                <Show when={needsVerificationForSelfServiceOrg()}>
                    <AlertBanner tone="info" title="Verify your email to create an organization">
                        <Text as="span" textStyle="bodySmall">
                            Self-service organization creation requires a verified email address.
                            Confirm your address first, then refresh this page.
                        </Text>
                    </AlertBanner>
                </Show>
            </div>
        </AppShell>
    );
}

function CreateOrganization(props: { isOperator: boolean }) {
    const router = useRouter();
    const [name, setName] = createSignal("");
    const [slug, setSlug] = createSignal("");
    const [ownerEmail, setOwnerEmail] = createSignal("");
    const [error, setError] = createSignal<string | null>(null);
    const [pending, setPending] = createSignal(false);

    async function onSubmit(event: SubmitEvent) {
        event.preventDefault();
        setPending(true);
        setError(null);
        const createdName = name();
        const payload = props.isOperator
            ? { name: createdName, slug: slug(), ownerEmail: ownerEmail() }
            : { name: createdName, slug: slug() };
        const result = await apiRequest("POST", "/organizations", payload);
        setPending(false);
        if (!result.ok) {
            setError(result.message);
            toaster.error({ title: "Could not create organization", description: result.message });
            return;
        }
        setName("");
        setSlug("");
        setOwnerEmail("");
        toaster.success({ title: "Organization created", description: createdName });
        await router.invalidate();
    }

    return (
        <Card variant="outlined">
            <div class={cardBodyClass}>
                <div class={vstack({ gap: "1", alignItems: "flex-start" })}>
                    <Text as="h2" textStyle="titleLarge">
                        Create organization
                    </Text>
                    <Text as="p" textStyle="bodySmall" class={mutedTextClass}>
                        {props.isOperator
                            ? "Operator provisioning. Assigns an existing verified or provisioned user as the initial owner; the operator does not gain implicit membership."
                            : "Create a new organization workspace. You will be assigned as its initial owner."}
                    </Text>
                </div>
                <form
                    onSubmit={onSubmit}
                    class={css({
                        display: "flex",
                        flexDirection: "column",
                        gap: "3",
                        maxWidth: "32rem",
                    })}
                >
                    <TextField
                        variant="outlined"
                        label="Name"
                        name="name"
                        value={name()}
                        onValueChange={(details) => setName(details.value)}
                        required
                    />
                    <TextField
                        variant="outlined"
                        label="Slug"
                        name="slug"
                        value={slug()}
                        onValueChange={(details) => setSlug(details.value)}
                        required
                    />
                    <Show when={props.isOperator}>
                        <TextField
                            variant="outlined"
                            label="Owner email (existing user)"
                            name="ownerEmail"
                            type="email"
                            value={ownerEmail()}
                            onValueChange={(details) => setOwnerEmail(details.value)}
                            required
                        />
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
                    <div>
                        <Button
                            type="submit"
                            variant="filled"
                            label={pending() ? "Creating…" : "Create organization"}
                            disabled={pending()}
                        />
                    </div>
                </form>
            </div>
        </Card>
    );
}
