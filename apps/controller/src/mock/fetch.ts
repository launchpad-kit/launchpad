import { CLIENT_IP_HEADER } from "@launchpad-kit/auth";
import { SESSION_COOKIE_NAME } from "./mock-auth";
import { getReadyRuntime, type MockRuntime } from "./runtime.mock";

let installed = false;

export async function dispatchMockRequest(
    runtime: MockRuntime,
    url: string,
    init?: RequestInit,
): Promise<Response> {
    const request = new Request(url, init);
    const headers = new Headers(request.headers);
    const origin = new URL(url).origin;
    headers.set(CLIENT_IP_HEADER, "127.0.0.1");
    if (!headers.has("origin")) {
        headers.set("origin", origin);
    }
    const token = runtime.authController.getActiveToken();
    if (token && !headers.has("authorization") && !headers.has("cookie")) {
        headers.set("cookie", `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`);
    }

    const method = request.method.toUpperCase();
    let body: ArrayBuffer | undefined;
    if (method !== "GET" && method !== "HEAD" && request.body !== null) {
        body = await request.arrayBuffer();
        if (!headers.has("content-length")) {
            headers.set("content-length", String(body.byteLength));
        }
    }

    const forwarded = new Request(url, {
        method,
        headers,
        body,
    });
    return runtime.api.fetch(forwarded);
}

export function installMockFetch() {
    if (installed || typeof window === "undefined") {
        return;
    }
    installed = true;
    const nativeFetch = window.fetch.bind(window);

    const mockedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const rawUrl =
            typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const parsed = new URL(rawUrl, window.location.origin);
        if (parsed.origin !== window.location.origin || !parsed.pathname.startsWith("/api/")) {
            return nativeFetch(input, init);
        }

        const runtime = await getReadyRuntime();
        return dispatchMockRequest(runtime, parsed.toString(), init);
    };
    window.fetch = Object.assign(mockedFetch, {
        preconnect: nativeFetch.preconnect?.bind(window.fetch) ?? (() => {}),
    }) as typeof window.fetch;
}
