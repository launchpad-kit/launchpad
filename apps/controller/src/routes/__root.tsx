import { createRootRoute, Outlet } from "@tanstack/solid-router";
import { MockBanner } from "../components/mock-banner";
import { ErrorPage } from "../components/service-unavailable";

function RootLayout() {
    return (
        <>
            <MockBanner />
            <Outlet />
        </>
    );
}

export const Route = createRootRoute({
    component: RootLayout,
    errorComponent: ({ error }) => (
        <>
            <MockBanner />
            <ErrorPage error={error} />
        </>
    ),
});
