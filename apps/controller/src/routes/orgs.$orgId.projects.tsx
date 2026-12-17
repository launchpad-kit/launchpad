import { createProjectSchema } from "@launchpad-kit/contracts";
import { Button } from "@pureform/solid/button";
import { Card } from "@pureform/solid/card";
import { Text } from "@pureform/solid/text";
import { TextField } from "@pureform/solid/text-field";
import { createFileRoute, useRouter } from "@tanstack/solid-router";
import { createSignal, For, Show } from "solid-js";
import { apiRequest } from "../lib/api";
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
            return;
        }
        setName("");
        setSlug("");
        await router.invalidate({ sync: true });
    }

    return (
        <div class="lp-stack">
            <div>
                <Text as="h1" textStyle="headlineMedium">
                    Projects
                </Text>
                <Text as="p" textStyle="bodySmall" class="lp-muted">
                    Projects group apps, artifact uploads, and project-scoped API keys.
                </Text>
            </div>

            <div class="lp-two-col">
                <Card variant="outlined">
                    <div class="lp-card-body">
                        <Text as="h2" textStyle="titleLarge">
                            Existing projects ({view().projects.length})
                        </Text>
                        <Show
                            when={view().projects.length > 0}
                            fallback={
                                <Text as="p" textStyle="bodyMedium" class="lp-muted">
                                    No projects yet.
                                </Text>
                            }
                        >
                            <div class="lp-table-wrap">
                                <table class="lp-table">
                                    <thead>
                                        <tr>
                                            <th>Name</th>
                                            <th>Slug</th>
                                            <th>Created</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        <For each={view().projects}>
                                            {(project) => (
                                                <tr>
                                                    <td>{project.name}</td>
                                                    <td>
                                                        <code>{project.slug}</code>
                                                    </td>
                                                    <td>{project.createdAt}</td>
                                                </tr>
                                            )}
                                        </For>
                                    </tbody>
                                </table>
                            </div>
                        </Show>
                    </div>
                </Card>

                <Card variant="outlined">
                    <div class="lp-card-body">
                        <Text as="h2" textStyle="titleLarge">
                            Create project
                        </Text>
                        <Show
                            when={view().can.createProject}
                            fallback={
                                <Text as="p" textStyle="bodyMedium" class="lp-muted">
                                    Your role ({view().organization.role}) cannot create projects.
                                    Requires deployer or higher.
                                </Text>
                            }
                        >
                            <form onSubmit={onCreate} class="lp-stack-sm">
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
                                        label={pending() ? "Creating…" : "Create project"}
                                        disabled={pending()}
                                    />
                                </div>
                            </form>
                        </Show>
                    </div>
                </Card>
            </div>
        </div>
    );
}
