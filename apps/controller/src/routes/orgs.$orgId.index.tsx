import { MaterialSymbol } from "@pureform/icons-material-symbols/solid";
import { Card } from "@pureform/solid-web/card";
import { Text } from "@pureform/solid-web/text";
import { createFileRoute, Link, useNavigate } from "@tanstack/solid-router";
import { Show } from "solid-js";
import { flex, grid, vstack } from "../../styled-system/patterns";
import { cardBodyClass, linkClass, mutedTextClass, PageHeader } from "../components/ui";
import { RuntimeSettingsPanel } from "../components/runtime-settings-panel";
import { getOrganizationViewFn } from "../server/data";

export const Route = createFileRoute("/orgs/$orgId/")({
    loader: ({ params }) => getOrganizationViewFn(params.orgId),
    component: OrganizationOverview,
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

function OrganizationOverview() {
    const view = Route.useLoaderData();
    const navigate = useNavigate();

    const orgId = () => view().organization.id;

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
                <Card
                    variant="elevated"
                    href={`/orgs/${orgId()}/projects`}
                    onClick={(event: MouseEvent) => {
                        if (!isOrdinaryClick(event)) return;
                        event.preventDefault();
                        void navigate({
                            to: "/orgs/$orgId/projects",
                            params: { orgId: orgId() },
                        });
                    }}
                >
                    <div class={cardBodyClass}>
                        <Text as="span" textStyle="labelMedium" class={mutedTextClass}>
                            Projects
                        </Text>
                        <Text as="span" textStyle="headlineMedium">
                            {view().projects.length}
                        </Text>
                        <div class={flex({ justify: "space-between", align: "center", gap: "2" })}>
                            <Text as="span" textStyle="bodySmall" class={linkClass}>
                                Manage projects
                            </Text>
                            <MaterialSymbol name="arrow_forward" />
                        </div>
                    </div>
                </Card>

                <Card
                    variant="elevated"
                    href={`/orgs/${orgId()}/apps`}
                    onClick={(event: MouseEvent) => {
                        if (!isOrdinaryClick(event)) return;
                        event.preventDefault();
                        void navigate({
                            to: "/orgs/$orgId/apps",
                            params: { orgId: orgId() },
                        });
                    }}
                >
                    <div class={cardBodyClass}>
                        <Text as="span" textStyle="labelMedium" class={mutedTextClass}>
                            Apps
                        </Text>
                        <Text as="span" textStyle="headlineMedium">
                            {view().apps.length}
                        </Text>
                        <div class={flex({ justify: "space-between", align: "center", gap: "2" })}>
                            <Text as="span" textStyle="bodySmall" class={linkClass}>
                                Apps, deployments & aliases
                            </Text>
                            <MaterialSymbol name="arrow_forward" />
                        </div>
                    </div>
                </Card>

                <Card
                    variant="elevated"
                    href={`/orgs/${orgId()}/members`}
                    onClick={(event: MouseEvent) => {
                        if (!isOrdinaryClick(event)) return;
                        event.preventDefault();
                        void navigate({
                            to: "/orgs/$orgId/members",
                            params: { orgId: orgId() },
                        });
                    }}
                >
                    <div class={cardBodyClass}>
                        <Text as="span" textStyle="labelMedium" class={mutedTextClass}>
                            Members
                        </Text>
                        <Text as="span" textStyle="headlineMedium">
                            {view().members.length}
                        </Text>
                        <div class={flex({ justify: "space-between", align: "center", gap: "2" })}>
                            <Text as="span" textStyle="bodySmall" class={linkClass}>
                                Team & invitations
                            </Text>
                            <MaterialSymbol name="arrow_forward" />
                        </div>
                    </div>
                </Card>

                <Show when={view().can.manageApiKeys && view().apiKeys !== null}>
                    <Card
                        variant="elevated"
                        href={`/orgs/${orgId()}/api-keys`}
                        onClick={(event: MouseEvent) => {
                            if (!isOrdinaryClick(event)) return;
                            event.preventDefault();
                            void navigate({
                                to: "/orgs/$orgId/api-keys",
                                params: { orgId: orgId() },
                            });
                        }}
                    >
                        <div class={cardBodyClass}>
                            <Text as="span" textStyle="labelMedium" class={mutedTextClass}>
                                API Keys
                            </Text>
                            <Text as="span" textStyle="headlineMedium">
                                {view().apiKeys!.filter((k) => k.status === "active").length} active
                            </Text>
                            <div
                                class={flex({
                                    justify: "space-between",
                                    align: "center",
                                    gap: "2",
                                })}
                            >
                                <Text as="span" textStyle="bodySmall" class={linkClass}>
                                    Manage API keys
                                </Text>
                                <MaterialSymbol name="arrow_forward" />
                            </div>
                        </div>
                    </Card>
                </Show>
            </div>

            <RuntimeSettingsPanel
                scope={{ level: "organization", orgId: orgId() }}
                title="Organization Runtime Settings"
                description="Overrides and child-scope policies for this organization. Settings locked or hidden at the global scope reflect instance policy."
            />
        </div>
    );
}
