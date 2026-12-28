/// <reference types="@pureform/bundler/client-web" />
import "material-symbols/outlined.css";
import { PureformProvider } from "@pureform/solid-web";
import { type QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { RouterProvider } from "@tanstack/solid-router";
import { registry } from "virtual:pureform/registry";
import { createAppRouter, createQueryClient } from "./router";
import "./styles.css";

export interface AppProps {
    queryClient?: QueryClient;
    router?: ReturnType<typeof createAppRouter>;
}

// Created outside `hydrate()` on the client so router/query initialization does not
// consume hydration IDs (on the server, `setup.tsx` creates per-request instances before `renderToStream`).
const clientQueryClient = typeof window !== "undefined" ? createQueryClient() : undefined;
const clientRouter = clientQueryClient ? createAppRouter(clientQueryClient) : undefined;

export default function App(props: AppProps) {
    const queryClient = props.queryClient ?? clientQueryClient;
    const router = props.router ?? clientRouter;
    if (!queryClient || !router) {
        throw new Error("App requires queryClient and router instances on the server.");
    }
    return (
        <PureformProvider registry={registry}>
            <QueryClientProvider client={queryClient}>
                <RouterProvider router={router} />
            </QueryClientProvider>
        </PureformProvider>
    );
}
