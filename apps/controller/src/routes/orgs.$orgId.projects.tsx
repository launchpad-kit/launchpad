import { createProjectSchema } from "@launchpad-kit/contracts";
import { Button } from "@pureform/solid-web/button";
import { Card } from "@pureform/solid-web/card";
import { Table } from "@pureform/solid-web/table";
import { Text } from "@pureform/solid-web/text";
import { TextField } from "@pureform/solid-web/text-field";
import { createFileRoute, useRouter } from "@tanstack/solid-router";
import { createSignal, For, Show } from "solid-js";
import { grid, vstack } from "../../styled-system/patterns";
import { RuntimeSettingsPanel } from "../components/runtime-settings-panel";
import {
    AlertBanner,
    cardBodyClass,
    mutedTextClass,
    PageHeader,
    tableCellClass,
    tableRootClass,
    tableWrapClass,
} from "../components/ui";
import { apiRequest } from "../lib/api";
import { toaster } from "../lib/toaster";
import { getOrganizationViewFn } from "../server/data";

export const Route = createFileRoute("/orgs/$orgId/projects")({
    remountDeps: ({ params }) => params.orgId,
    loader: ({ params }) => getOrganizationViewFn(params.orgId),
    component: OrganizationProjects,
});

function OrganizationProjects() {
    const view = Route.useLoaderData();
    const router = useRouter();
    const [name, setName] = createSignal("");
    const [slug, setSlug] = createSignal("");
    const [pending, setPending] = createSignal(false);
    const [error, setError] = createSignal<string | null>(null);
    const [selectedProjectId, setSelectedProjectId] = createSignal<string | null>(null);

    const activeProject = () =>
        view().projects.find((p) => p.id === selectedProjectId()) ?? view().projects[0] ?? null;

    const orgPath = () => `/organizations/${view().organization.id}`;

    async function onCreate(event: SubmitEvent) {
        event.preventDefault();
        const parsed = createProjectSchema.safeParse({ name: name(), slug: slug() });
        if (!parsed.success) {
            setError(
                parsed.error.issues
                    .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
                    .join("; "),
            );
            return;
        }
        setPending(true);
        setError(null);
        const result = await apiRequest("POST", `${orgPath()}/projects`, parsed.data);
        setPending(false);
        if (!result.ok) {
            setError(result.message);
            toaster.error({ title: "Could not create project", description: result.message });
            return;
        }
        setName("");
        setSlug("");
        toaster.success({ title: "Project created", description: parsed.data.name });
        await router.invalidate({ sync: true });
    }

    return (
        <div class={vstack({ gap: "4", alignItems: "stretch" })}>
            <PageHeader
                title="Projects"
                description="Projects group apps, artifact uploads, and project-scoped API keys."
            />

            <div class={grid({ columns: { base: 1, lg: 2 }, gap: "4", alignItems: "start" })}>
                <Card variant="outlined">
                    <div class={cardBodyClass}>
                        <Text as="h2" textStyle="titleLarge">
                            Existing projects ({view().projects.length})
                        </Text>
                        <Show
                            when={view().projects.length > 0}
                            fallback={
                                <Text as="p" textStyle="bodyMedium" class={mutedTextClass}>
                                    No projects yet.
                                </Text>
                            }
                        >
                            <div class={tableWrapClass}>
                                <Table.Root density="-1" class={tableRootClass}>
                                    <Table.Header>
                                        <Table.HeaderRow>
                                            <Table.HeaderCell>Name</Table.HeaderCell>
                                            <Table.HeaderCell>Slug</Table.HeaderCell>
                                            <Table.HeaderCell>Created</Table.HeaderCell>
                                            <Table.HeaderCell>Settings</Table.HeaderCell>
                                        </Table.HeaderRow>
                                    </Table.Header>
                                    <Table.Body>
                                        <For each={view().projects}>
                                            {(project, idx) => (
                                                <Table.Row value={project.id} index={idx()}>
                                                    <Table.Cell class={tableCellClass}>
                                                        {project.name}
                                                    </Table.Cell>
                                                    <Table.Cell class={tableCellClass}>
                                                        <code>{project.slug}</code>
                                                    </Table.Cell>
                                                    <Table.Cell class={tableCellClass}>
                                                        {project.createdAt}
                                                    </Table.Cell>
                                                    <Table.Cell class={tableCellClass}>
                                                        <Button
                                                            variant={
                                                                activeProject()?.id === project.id
                                                                    ? "filled"
                                                                    : "outlined"
                                                            }
                                                            label="Settings"
                                                            onClick={() =>
                                                                setSelectedProjectId(project.id)
                                                            }
                                                        />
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

                <Card variant="outlined">
                    <div class={cardBodyClass}>
                        <Text as="h2" textStyle="titleLarge">
                            Create project
                        </Text>
                        <Show
                            when={view().can.createProject}
                            fallback={
                                <Text as="p" textStyle="bodyMedium" class={mutedTextClass}>
                                    Your role ({view().organization.role}) cannot create projects.
                                    Requires deployer or higher.
                                </Text>
                            }
                        >
                            <form
                                onSubmit={onCreate}
                                class={vstack({ gap: "3", alignItems: "stretch" })}
                            >
                                <TextField
                                    variant="outlined"
                                    label="Project name"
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
                                        label={pending() ? "Creating…" : "Create project"}
                                        disabled={pending()}
                                    />
                                </div>
                            </form>
                        </Show>
                    </div>
                </Card>
            </div>

            <Show when={activeProject()}>
                {(project) => (
                    <RuntimeSettingsPanel
                        scope={{
                            level: "project",
                            orgId: view().organization.id,
                            projectId: project().id,
                        }}
                        title={`Project Settings: ${project().name}`}
                        description="Overrides and child-scope policies for this project's apps."
                    />
                )}
            </Show>
        </div>
    );
}
