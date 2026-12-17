import { Button } from "@pureform/solid/button";
import { Card } from "@pureform/solid/card";
import { Text } from "@pureform/solid/text";
import { TextField } from "@pureform/solid/text-field";
import { createFileRoute, Link, redirect, useRouter } from "@tanstack/solid-router";
import { createSignal, For, Show } from "solid-js";
import { AppShell, type NavItem } from "../components/app-shell";
import { apiRequest } from "../lib/api";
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

function Home() {
    const context = Route.useRouteContext();
    const data = Route.useLoaderData();

    const navItems = (): NavItem[] => {
        const items: NavItem[] = [
            { value: "orgs", label: "Organizations", icon: "domain", to: "/" },
        ];
        if (context().user.role === "operator") {
            items.push({
                value: "operator",
                label: "Instance Status",
                icon: "monitoring",
                to: "/operator",
            });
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
            <div class="lp-stack">
                <div class="lp-row-between">
                    <div>
                        <Text as="h1" textStyle="headlineMedium">
                            Organizations
                        </Text>
                        <Text as="p" textStyle="bodyMedium" class="lp-muted">
                            Select an organization workspace to manage projects, apps, deployments,
                            aliases, and access.
                        </Text>
                    </div>
                </div>

                <Show
                    when={data().organizations.length > 0}
                    fallback={
                        <Card variant="outlined">
                            <div class="lp-card-body">
                                <Text as="p" textStyle="bodyMedium">
                                    You are not a member of any organization.
                                    {context().user.role === "operator"
                                        ? " Create one below and name its first owner."
                                        : " Ask the operator to add you to one."}
                                </Text>
                            </div>
                        </Card>
                    }
                >
                    <div class="lp-grid-cards">
                        <For each={data().organizations}>
                            {(org) => (
                                <Card variant="outlined">
                                    <div class="lp-card-body">
                                        <div class="lp-row-between">
                                            <Link to="/orgs/$orgId" params={{ orgId: org.id }}>
                                                <Text as="span" textStyle="titleMedium">
                                                    {org.name}
                                                </Text>
                                            </Link>
                                            <span class="lp-pill lp-pill-tonal">{org.role}</span>
                                        </div>
                                        <Text as="span" textStyle="bodySmall" class="lp-muted">
                                            <code>{org.slug}</code>
                                        </Text>
                                    </div>
                                </Card>
                            )}
                        </For>
                    </div>
                </Show>

                <Show when={context().user.role === "operator"}>
                    <CreateOrganization />
                </Show>
            </div>
        </AppShell>
    );
}

function CreateOrganization() {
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
        const result = await apiRequest("POST", "/organizations", {
            name: name(),
            slug: slug(),
            ownerEmail: ownerEmail(),
        });
        setPending(false);
        if (!result.ok) {
            setError(result.message);
            return;
        }
        setName("");
        setSlug("");
        setOwnerEmail("");
        await router.invalidate();
    }

    return (
        <Card variant="outlined">
            <div class="lp-card-body">
                <Text as="h2" textStyle="titleLarge">
                    Create organization
                </Text>
                <Text as="p" textStyle="bodySmall" class="lp-muted">
                    Operator-only. Assigns an existing verified or provisioned user as the initial
                    owner; the operator does not gain implicit membership.
                </Text>
                <form onSubmit={onSubmit} class="lp-stack-sm" style={{ "max-width": "32rem" }}>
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
                    <TextField
                        variant="outlined"
                        label="Owner email (existing user)"
                        name="ownerEmail"
                        type="email"
                        value={ownerEmail()}
                        onValueChange={(details) => setOwnerEmail(details.value)}
                        required
                    />
                    <Show when={error()}>
                        {(msg) => (
                            <div role="alert" class="lp-banner lp-banner-error">
                                <Text as="span" textStyle="bodySmall">
                                    {msg()}
                                </Text>
                            </div>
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
