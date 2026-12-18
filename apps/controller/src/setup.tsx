import type { StartRequestEvent } from "@solidjs/vite-plugin";
import { createMemoryHistory } from "@tanstack/solid-router";
import type AppComponent from "./App";
import { createAppRouter, createQueryClient } from "./router";

export default async function setup(event: StartRequestEvent, App: typeof AppComponent) {
    const url = new URL(event.request.url);
    const queryClient = createQueryClient();
    const router = createAppRouter(
        queryClient,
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

    return () => <App queryClient={queryClient} router={router} />;
}
