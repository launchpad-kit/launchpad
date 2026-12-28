import { Toaster } from "@pureform/solid-web/toast";
import { createRootRouteWithContext, Outlet } from "@tanstack/solid-router";
import { onSettled } from "solid-js";
import { MockBanner } from "../components/mock-banner";
import { ErrorPage } from "../components/service-unavailable";
import { initTheme } from "../lib/theme";
import { toaster } from "../lib/toaster";
import type { RouterContext } from "../router";

function RootLayout() {
    onSettled(() => {
        initTheme();
    });

    return (
        <>
            <Outlet />
            <MockBanner />
            <Toaster toaster={toaster} />
        </>
    );
}

export const Route = createRootRouteWithContext<RouterContext>()({
    component: RootLayout,
    errorComponent: ({ error }) => (
        <>
            <ErrorPage error={error} />
            <MockBanner />
            <Toaster toaster={toaster} />
        </>
    ),
});
