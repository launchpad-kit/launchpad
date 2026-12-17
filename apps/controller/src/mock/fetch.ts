import { CLIENT_IP_HEADER } from "@launchpad-kit/auth";
import { DEFAULT_ARTIFACT_LIMITS } from "@launchpad-kit/services";
import { framingResponse } from "../server/body-framing";
import { SESSION_COOKIE_NAME } from "./mock-auth";
import { getReadyRuntime, type MockRuntime } from "./runtime.mock";

let installed = false;

const MAX_MOCK_BODY_BYTES = DEFAULT_ARTIFACT_LIMITS.maxUploadBytes;
const textEncoder = new TextEncoder();

function abortError(signal: AbortSignal): unknown {
    return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function throwIfAborted(signal?: AbortSignal | null): void {
    if (signal?.aborted) {
        throw abortError(signal);
    }
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) {
        return Promise.reject(abortError(signal));
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(abortError(signal));
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
            (value) => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            (error) => {
                signal.removeEventListener("abort", onAbort);
                reject(error);
            },
        );
    });
}

function knownBodyByteLength(body: BodyInit | null | undefined): number | null {
    if (body == null) return 0;
    if (typeof body === "string") return textEncoder.encode(body).byteLength;
    if (body instanceof Blob) return body.size;
    if (body instanceof ArrayBuffer) return body.byteLength;
    if (ArrayBuffer.isView(body)) return body.byteLength;
    if (body instanceof URLSearchParams) return textEncoder.encode(body.toString()).byteLength;
    return null;
}

async function readBoundedBody(
    stream: ReadableStream<Uint8Array>,
    limit: number,
    signal?: AbortSignal | null,
): Promise<ArrayBuffer | null> {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            throwIfAborted(signal);
            const result = await raceWithAbort(reader.read(), signal);
            if (result.done) break;
            total += result.value.byteLength;
            if (total > limit) {
                void reader.cancel().catch(() => {});
                return null;
            }
            chunks.push(result.value);
        }
    } catch (error) {
        void reader.cancel().catch(() => {});
        throw error;
    } finally {
        reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return merged.buffer;
}

// Browsers strip forbidden request headers (`cookie`, `origin`, `content-length`) when
// constructing a `Request`. Attaching the unguarded `Headers` object (and preserving it
// across `clone()`) lets the in-process API receive the same metadata a real server sees.
function attachMockHeaders(request: Request, headers: Headers): Request {
    Object.defineProperty(request, "headers", {
        value: headers,
        enumerable: true,
        configurable: true,
    });
    const nativeClone = request.clone.bind(request);
    Object.defineProperty(request, "clone", {
        value: () => attachMockHeaders(nativeClone(), new Headers(headers)),
        configurable: true,
    });
    return request;
}

function effectiveSignal(
    input: RequestInfo | URL,
    init?: RequestInit,
): AbortSignal | null | undefined {
    if (init && init.signal !== undefined) {
        return init.signal;
    }
    return input instanceof Request ? input.signal : undefined;
}

export async function dispatchMockRequest(
    runtime: MockRuntime,
    input: RequestInfo | URL,
    init?: RequestInit,
): Promise<Response> {
    const signal = effectiveSignal(input, init);
    throwIfAborted(signal);

    const request = new Request(input, init);
    const headers = new Headers(request.headers);
    if (init?.headers) {
        const initHeaders = new Headers(init.headers);
        initHeaders.forEach((value, key) => {
            headers.set(key, value);
        });
    }
    const origin = new URL(request.url).origin;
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
        const declaredHeader = headers.get("content-length");
        if (declaredHeader !== null && /^\d+$/.test(declaredHeader)) {
            if (Number(declaredHeader) > MAX_MOCK_BODY_BYTES) {
                void request.body.cancel().catch(() => {});
                return framingResponse({ status: 413, title: "Payload Too Large" });
            }
        }
        const knownSize = knownBodyByteLength(init?.body);
        if (knownSize !== null && knownSize > MAX_MOCK_BODY_BYTES) {
            void request.body.cancel().catch(() => {});
            return framingResponse({ status: 413, title: "Payload Too Large" });
        }
        const buffered = await readBoundedBody(request.body, MAX_MOCK_BODY_BYTES, signal);
        if (buffered === null) {
            return framingResponse({ status: 413, title: "Payload Too Large" });
        }
        body = buffered;
        if (!headers.has("content-length")) {
            headers.set("content-length", String(body.byteLength));
        }
    }

    throwIfAborted(signal);
    const forwarded = attachMockHeaders(
        new Request(request.url, {
            method,
            headers,
            body,
            signal,
        }),
        headers,
    );
    return raceWithAbort(Promise.resolve(runtime.api.fetch(forwarded)), signal);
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

        const signal = effectiveSignal(input, init);
        throwIfAborted(signal);
        const runtime = await raceWithAbort(getReadyRuntime(), signal);
        throwIfAborted(signal);
        const normalizedInput = input instanceof Request ? input : parsed.toString();
        return dispatchMockRequest(runtime, normalizedInput, init);
    };
    window.fetch = Object.assign(mockedFetch, {
        preconnect: nativeFetch.preconnect?.bind(window.fetch) ?? (() => {}),
    }) as typeof window.fetch;
}
