/// <reference types="@pureform/bundler/client-web" />
import type { StartRequestEvent } from "@solidjs/vite-plugin";
import { PureformProvider } from "@pureform/solid";
import { createMemoryHistory, RouterProvider } from "@tanstack/solid-router";
import { registry } from "virtual:pureform/registry";
import { createAppRouter } from "./router";

export default async function setup(event: StartRequestEvent) {
    const url = new URL(event.request.url);
    const router = createAppRouter(
        createMemoryHistory({ initialEntries: [url.pathname + url.search] }),
    );

    await router.load();

    const result = (
        router as unknown as {
            _serverResult?: {
                type: string;
                status: number;
                redirect?: { status: number; headers: Headers };
            };
        }
    )._serverResult;

    if (result?.type === "redirect" && result.redirect) {
        result.redirect.headers.forEach((value, key) =>
            key === "set-cookie"
                ? event.response.headers.append(key, value)
                : event.response.headers.set(key, value),
        );
        event.response.status = result.redirect.status;
        return () => null;
    }

    if (result && (!event.response.status || event.response.status === 200)) {
        event.response.status = result.status;
    }

    return () => (
        <PureformProvider registry={registry}>
            <RouterProvider router={router} />
        </PureformProvider>
    );
}
