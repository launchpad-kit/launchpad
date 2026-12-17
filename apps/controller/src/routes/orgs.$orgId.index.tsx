import { Card } from "@pureform/solid/card";
import { Text } from "@pureform/solid/text";
import { createFileRoute, Link } from "@tanstack/solid-router";
import { Show } from "solid-js";
import { grid, vstack } from "../../styled-system/patterns";
import { cardBodyClass, linkClass, mutedTextClass, PageHeader } from "../components/ui";
import { getOrganizationViewFn } from "../server/data";

export const Route = createFileRoute("/orgs/$orgId/")({
    loader: ({ params }) => getOrganizationViewFn(params.orgId),
    component: OrganizationOverview,
});

function OrganizationOverview() {
    const view = Route.useLoaderData();

    return (
        <div class={vstack({ gap: "4", alignItems: "stretch" })}>
            <PageHeader
                title={view().organization.name}
                description={
                    <>
                        Slug: <code>{view().organization.slug}</code> · Your role:{" "}
                        <strong>{view().organization.role}</strong>
                    </>
                }
                actions={
                    <Link to="/" class={linkClass}>
                        All organizations
                    </Link>
                }
            />

            <div class={grid({ columns: { base: 1, sm: 2, lg: 4 }, gap: "3" })}>
                <Card variant="outlined">
                    <div class={cardBodyClass}>
                        <Text as="span" textStyle="labelMedium" class={mutedTextClass}>
                            Projects
                        </Text>
                        <Text as="span" textStyle="headlineMedium">
                            {view().projects.length}
                        </Text>
                        <Link
                            to="/orgs/$orgId/projects"
                            params={{ orgId: view().organization.id }}
                            class={linkClass}
                        >
                            Manage projects
                        </Link>
                    </div>
                </Card>

                <Card variant="outlined">
                    <div class={cardBodyClass}>
                        <Text as="span" textStyle="labelMedium" class={mutedTextClass}>
                            Apps
                        </Text>
                        <Text as="span" textStyle="headlineMedium">
                            {view().apps.length}
                        </Text>
                        <Link
                            to="/orgs/$orgId/apps"
                            params={{ orgId: view().organization.id }}
                            class={linkClass}
                        >
                            Apps, deployments & aliases
                        </Link>
                    </div>
                </Card>

                <Card variant="outlined">
                    <div class={cardBodyClass}>
                        <Text as="span" textStyle="labelMedium" class={mutedTextClass}>
                            Members
                        </Text>
                        <Text as="span" textStyle="headlineMedium">
                            {view().members.length}
                        </Text>
                        <Link
                            to="/orgs/$orgId/members"
                            params={{ orgId: view().organization.id }}
                            class={linkClass}
                        >
                            Team & invitations
                        </Link>
                    </div>
                </Card>

                <Show when={view().can.manageApiKeys && view().apiKeys !== null}>
                    <Card variant="outlined">
                        <div class={cardBodyClass}>
                            <Text as="span" textStyle="labelMedium" class={mutedTextClass}>
                                API Keys
                            </Text>
                            <Text as="span" textStyle="headlineMedium">
                                {view().apiKeys!.filter((k) => k.status === "active").length} active
                            </Text>
                            <Link
                                to="/orgs/$orgId/api-keys"
                                params={{ orgId: view().organization.id }}
                                class={linkClass}
                            >
                                Manage API keys
                            </Link>
                        </div>
                    </Card>
                </Show>
            </div>
        </div>
    );
}
