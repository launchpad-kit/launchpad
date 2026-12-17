import { QueryClient } from "@tanstack/solid-query";
import { createRouter, type RouterHistory } from "@tanstack/solid-router";
import { setupRouterSsrQueryIntegration } from "@tanstack/solid-router-ssr-query";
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

export function createAppRouter(history?: RouterHistory, queryClient = createQueryClient()) {
    const router = createRouter({
        routeTree,
        history,
        context: { queryClient },
        scrollRestoration: true,
        defaultErrorComponent: ({ error }) => <ErrorPage error={error} />,
    });

    setupRouterSsrQueryIntegration({
        router,
        queryClient,
    });

    return router;
}

declare module "@tanstack/solid-router" {
    interface Register {
        router: ReturnType<typeof createAppRouter>;
    }
}
