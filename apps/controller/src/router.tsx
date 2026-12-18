import { QueryClient } from "@tanstack/solid-query";
import { createRouter, type RouterHistory } from "@tanstack/solid-router";
import { ErrorPage } from "./components/service-unavailable";
import { routeTree } from "./routeTree.gen";

export interface RouterContext {
    queryClient: QueryClient;
}

export function createQueryClient() {
    return new QueryClient({
        defaultOptions: {
            queries: {
                staleTime: 30_000,
                retry: 1,
                refetchOnWindowFocus: false,
                networkMode: "always",
            },
        },
    });
}

export function createAppRouter(queryClient: QueryClient, history?: RouterHistory) {
    return createRouter({
        routeTree,
        history,
        context: { queryClient },
        defaultPreload: "intent",
        scrollRestoration: true,
        defaultErrorComponent: ({ error }) => <ErrorPage error={error} />,
    });
}

declare module "@tanstack/solid-router" {
    interface Register {
        router: ReturnType<typeof createAppRouter>;
    }
}
