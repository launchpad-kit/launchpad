/// <reference types="@pureform/bundler/client-web" />
import "material-symbols/outlined.css";
import { PureformProvider } from "@pureform/solid";
import { RouterProvider } from "@tanstack/solid-router";
import { registry } from "virtual:pureform/registry";
import { createAppRouter } from "./router";
import "./styles.css";

export interface AppProps {
    router?: ReturnType<typeof createAppRouter>;
}

// Created outside `hydrate()` on the client so router/query initialization does not
// consume hydration IDs (on the server, `setup.tsx` creates the router before `renderToStream`).
const clientRouter = typeof window !== "undefined" ? createAppRouter() : undefined;

export default function App(props: AppProps) {
    const router = props.router ?? clientRouter;
    if (!router) {
        throw new Error("App requires a router instance on the server.");
    }
    return (
        <PureformProvider registry={registry}>
            <RouterProvider router={router} />
        </PureformProvider>
    );
}
