import { Card } from "@pureform/solid/card";
import { Text } from "@pureform/solid/text";
import { createFileRoute, Link } from "@tanstack/solid-router";
import { Show } from "solid-js";
import { getOrganizationViewFn } from "../server/data";

export const Route = createFileRoute("/orgs/$orgId/")({
    loader: ({ params }) => getOrganizationViewFn(params.orgId),
    component: OrganizationOverview,
});

function OrganizationOverview() {
    const view = Route.useLoaderData();

    return (
        <div class="lp-stack">
            <div class="lp-row-between">
                <div>
                    <Text as="h1" textStyle="headlineMedium">
                        {view().organization.name}
                    </Text>
                    <Text as="p" textStyle="bodySmall" class="lp-muted">
                        Slug: <code>{view().organization.slug}</code> · Your role:{" "}
                        <strong>{view().organization.role}</strong>
                    </Text>
                </div>
                <Link to="/">All organizations</Link>
            </div>

            <div class="lp-grid-cards">
                <Card variant="outlined">
                    <div class="lp-card-body">
                        <Text as="span" textStyle="labelMedium" class="lp-muted">
                            Projects
                        </Text>
                        <Text as="span" textStyle="headlineMedium">
                            {view().projects.length}
                        </Text>
                        <Link to="/orgs/$orgId/projects" params={{ orgId: view().organization.id }}>
                            Manage projects
                        </Link>
                    </div>
                </Card>

                <Card variant="outlined">
                    <div class="lp-card-body">
                        <Text as="span" textStyle="labelMedium" class="lp-muted">
                            Apps
                        </Text>
                        <Text as="span" textStyle="headlineMedium">
                            {view().apps.length}
                        </Text>
                        <Link to="/orgs/$orgId/apps" params={{ orgId: view().organization.id }}>
                            Apps, deployments & aliases
                        </Link>
                    </div>
                </Card>

                <Card variant="outlined">
                    <div class="lp-card-body">
                        <Text as="span" textStyle="labelMedium" class="lp-muted">
                            Members
                        </Text>
                        <Text as="span" textStyle="headlineMedium">
                            {view().members.length}
                        </Text>
                        <Link to="/orgs/$orgId/members" params={{ orgId: view().organization.id }}>
                            Team & invitations
                        </Link>
                    </div>
                </Card>

                <Show when={view().can.manageApiKeys && view().apiKeys !== null}>
                    <Card variant="outlined">
                        <div class="lp-card-body">
                            <Text as="span" textStyle="labelMedium" class="lp-muted">
                                API Keys
                            </Text>
                            <Text as="span" textStyle="headlineMedium">
                                {view().apiKeys!.filter((k) => k.status === "active").length} active
                            </Text>
                            <Link
                                to="/orgs/$orgId/api-keys"
                                params={{ orgId: view().organization.id }}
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
