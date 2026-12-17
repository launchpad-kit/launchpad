import { createRootRoute, Outlet } from "@tanstack/solid-router";
import { ErrorPage } from "../components/service-unavailable";

export const Route = createRootRoute({
    component: Outlet,
    errorComponent: ({ error }) => <ErrorPage error={error} />,
});
