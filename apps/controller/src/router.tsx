import { createRouter, type RouterHistory } from "@tanstack/solid-router";
import { ErrorPage } from "./components/service-unavailable";
import { routeTree } from "./routeTree.gen";

export function createAppRouter(history?: RouterHistory) {
    return createRouter({
        routeTree,
        history,
        scrollRestoration: true,
        defaultErrorComponent: ({ error }) => <ErrorPage error={error} />,
    });
}

declare module "@tanstack/solid-router" {
    interface Register {
        router: ReturnType<typeof createAppRouter>;
    }
}
