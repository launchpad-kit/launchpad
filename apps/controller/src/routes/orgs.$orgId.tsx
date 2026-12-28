import { Card } from "@pureform/solid-web/card";
import { Text } from "@pureform/solid-web/text";
import { createFileRoute, Link, Outlet, redirect, useLocation } from "@tanstack/solid-router";
import { css } from "../../styled-system/css";
import { AppShell, type NavItem } from "../components/app-shell";
import { ErrorPage } from "../components/service-unavailable";
import { cardBodyClass, linkClass } from "../components/ui";
import { describeProblem } from "../lib/problem";
import { getOrganizationContextFn } from "../server/data";
import { getCurrentUser } from "../server/session";

export const Route = createFileRoute("/orgs/$orgId")({
    beforeLoad: async () => {
        const user = await getCurrentUser();
        if (!user) {
            throw redirect({ to: "/login" });
        }
        return { user };
    },
    loader: ({ params }) => getOrganizationContextFn(params.orgId),
    errorComponent: ({ error }) =>
        describeProblem(error)?.code === "not-found" ? (
            <main
                class={css({
                    marginInline: "auto",
                    maxWidth: "40rem",
                    paddingBlock: "3rem",
                    paddingInline: "1.5rem",
                })}
            >
                <Card variant="outlined">
                    <div class={cardBodyClass}>
                        <Text as="p" role="alert" textStyle="titleMedium">
                            Organization not found.
                        </Text>
                        <Link to="/" class={linkClass}>
                            Back to organizations
                        </Link>
                    </div>
                </Card>
            </main>
        ) : (
            <ErrorPage error={error} />
        ),
    component: OrganizationLayout,
});

function OrganizationLayout() {
    const context = Route.useRouteContext();
    const orgContext = Route.useLoaderData();
    const location = useLocation();

    const base = () => `/orgs/${orgContext().organization.id}`;

    const navItems = (): NavItem[] => {
        const items: NavItem[] = [
            { value: "overview", label: "Overview", icon: "dashboard", to: base() },
            { value: "projects", label: "Projects", icon: "folder", to: `${base()}/projects` },
            { value: "apps", label: "Apps", icon: "rocket_launch", to: `${base()}/apps` },
            { value: "members", label: "Members", icon: "group", to: `${base()}/members` },
        ];
        if (orgContext().can.manageApiKeys) {
            items.push({
                value: "api-keys",
                label: "API Keys",
                icon: "key",
                to: `${base()}/api-keys`,
            });
        }
        if (context().user.role === "operator") {
            items.push({
                value: "operator",
                label: "Status",
                icon: "monitoring",
                to: "/operator",
            });
        }
        return items;
    };

    const activeNav = () => {
        const pathname = location().pathname;
        if (pathname.endsWith("/projects")) return "projects";
        if (pathname.endsWith("/apps")) return "apps";
        if (pathname.endsWith("/members")) return "members";
        if (pathname.endsWith("/api-keys")) return "api-keys";
        return "overview";
    };

    return (
        <AppShell
            user={context().user}
            navItems={navItems()}
            activeNav={activeNav()}
            org={orgContext().organization}
            organizations={orgContext().organizations}
            showDocsLink={orgContext().features.docs}
        >
            <Outlet />
        </AppShell>
    );
}
