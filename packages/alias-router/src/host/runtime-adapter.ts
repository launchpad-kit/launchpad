import type { BlobStore } from "@launchpad-kit/blob-store";
import type { DeploymentManifest, StaticUnitTarget, UnitTarget } from "@launchpad-kit/contracts";
import { text } from "./http";

export interface RouteMatchContext {
    deploymentId: string;
    hostname: string;
    pathname: string;
    search: string;
    unitName: string;
}

export interface RuntimeAdapter<TTarget extends UnitTarget = UnitTarget> {
    readonly runtime: TTarget["runtime"] | string;
    exists?(target: TTarget, pathname: string, signal?: AbortSignal): Promise<boolean>;
    handle(target: TTarget, request: Request, ctx: RouteMatchContext): Promise<Response>;
}

export class RuntimeAdapterRegistry {
    readonly #adapters = new Map<string, RuntimeAdapter>();

    register<TTarget extends UnitTarget>(adapter: RuntimeAdapter<TTarget>): this {
        this.#adapters.set(adapter.runtime, adapter as unknown as RuntimeAdapter);
        return this;
    }

    get(runtime: string): RuntimeAdapter | undefined {
        return this.#adapters.get(runtime);
    }

    has(runtime: string): boolean {
        return this.#adapters.has(runtime);
    }
}

const STATIC_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Normalizes a request pathname into a safe relative path under a static unit prefix.
 * Returns null for any path attempting traversal, null bytes, backslashes, or invalid encoding.
 */
export function confineStaticPath(rawPathname: string): string | null {
    if (!rawPathname.startsWith("/") || rawPathname.includes("\0") || rawPathname.includes("\\")) {
        return null;
    }
    let decoded: string;
    try {
        decoded = decodeURIComponent(rawPathname);
    } catch {
        return null;
    }
    if (decoded.includes("\0") || decoded.includes("\\")) return null;
    const rawSegments = decoded.slice(1).split("/");
    const clean: string[] = [];
    for (let i = 0; i < rawSegments.length; i++) {
        const seg = rawSegments[i]!;
        if (seg === "..") return null;
        if (seg === ".") return null;
        if (seg === "") {
            // Trailing slash is allowed (directory index); empty inner segment like `//` is ignored or rejected.
            if (i === rawSegments.length - 1) continue;
            return null;
        }
        clean.push(seg);
    }
    return clean.join("/");
}

function candidateKeys(prefix: string, relativePath: string, trailingSlash: boolean): string[] {
    if (relativePath === "") return [`${prefix}index.html`];
    if (trailingSlash) return [`${prefix}${relativePath}/index.html`];
    return [`${prefix}${relativePath}`, `${prefix}${relativePath}/index.html`];
}

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
    if (!ifNoneMatch) return false;
    const trimmed = ifNoneMatch.trim();
    if (trimmed === "*") return true;
    const normalize = (value: string) => value.trim().replace(/^W\//, "");
    const target = normalize(etag);
    return trimmed.split(",").some((part) => normalize(part) === target);
}

export function createStaticRuntimeAdapter(blobStore: BlobStore): RuntimeAdapter<StaticUnitTarget> {
    async function resolveStaticKey(
        target: StaticUnitTarget,
        pathname: string,
        signal?: AbortSignal,
    ): Promise<string | null> {
        const relative = confineStaticPath(pathname);
        if (relative === null) return null;
        const trailingSlash = pathname.endsWith("/");
        for (const key of candidateKeys(target.prefix, relative, trailingSlash)) {
            if (await blobStore.head(key, signal)) return key;
        }
        return null;
    }

    return {
        runtime: "static",

        async exists(target, pathname, signal) {
            return (await resolveStaticKey(target, pathname, signal)) !== null;
        },

        async handle(target, request, ctx) {
            if (!STATIC_METHODS.has(request.method)) {
                return text(405, "Method not allowed\n", { allow: "GET, HEAD, OPTIONS" });
            }
            const length = request.headers.get("content-length");
            if (request.headers.has("transfer-encoding") || (length !== null && length !== "0")) {
                return text(400, "Bad request\n");
            }
            const baseHeaders = {
                "x-launchpad-deployment": ctx.deploymentId.replaceAll("-", ""),
                "x-content-type-options": "nosniff",
            };
            if (request.method === "OPTIONS") {
                return new Response(null, {
                    status: 204,
                    headers: {
                        ...baseHeaders,
                        allow: "GET, HEAD, OPTIONS",
                    },
                });
            }

            const relative = confineStaticPath(ctx.pathname);
            if (relative === null) {
                return new Response("Not found\n", {
                    status: 404,
                    headers: {
                        ...baseHeaders,
                        "content-type": "text/plain; charset=utf-8",
                    },
                });
            }

            const trailingSlash = ctx.pathname.endsWith("/");
            let matchedKey: string | null = null;
            for (const key of candidateKeys(target.prefix, relative, trailingSlash)) {
                if (await blobStore.head(key, request.signal)) {
                    matchedKey = key;
                    break;
                }
            }
            if (matchedKey === null && target.spa) {
                const indexKey = `${target.prefix}index.html`;
                if (await blobStore.head(indexKey, request.signal)) {
                    matchedKey = indexKey;
                }
            }
            if (matchedKey === null) {
                return new Response("Not found\n", {
                    status: 404,
                    headers: {
                        ...baseHeaders,
                        "content-type": "text/plain; charset=utf-8",
                    },
                });
            }

            if (request.method === "HEAD") {
                const head = await blobStore.head(matchedKey, request.signal);
                if (!head) {
                    return new Response("Not found\n", {
                        status: 404,
                        headers: {
                            ...baseHeaders,
                            "content-type": "text/plain; charset=utf-8",
                        },
                    });
                }
                if (etagMatches(request.headers.get("if-none-match"), head.etag)) {
                    return new Response(null, {
                        status: 304,
                        headers: { ...baseHeaders, etag: head.etag },
                    });
                }
                return new Response(null, {
                    status: 200,
                    headers: {
                        ...baseHeaders,
                        "content-type": head.contentType,
                        "content-length": String(head.size),
                        etag: head.etag,
                    },
                });
            }

            const obj = await blobStore.get(matchedKey, request.signal);
            if (!obj) {
                return new Response("Not found\n", {
                    status: 404,
                    headers: {
                        ...baseHeaders,
                        "content-type": "text/plain; charset=utf-8",
                    },
                });
            }
            if (etagMatches(request.headers.get("if-none-match"), obj.etag)) {
                await obj.body.cancel().catch(() => undefined);
                return new Response(null, {
                    status: 304,
                    headers: { ...baseHeaders, etag: obj.etag },
                });
            }
            return new Response(obj.body, {
                status: 200,
                headers: {
                    ...baseHeaders,
                    "content-type": obj.contentType,
                    "content-length": String(obj.size),
                    etag: obj.etag,
                },
            });
        },
    };
}

export interface MatchedRoute {
    unitName: string;
    target: UnitTarget;
    adapter: RuntimeAdapter;
    pathname: string;
}

export async function matchDeploymentRoute(
    manifest: DeploymentManifest,
    pathname: string,
    adapters: RuntimeAdapterRegistry,
    signal?: AbortSignal,
): Promise<MatchedRoute | null> {
    for (const rule of manifest.routes) {
        const target = manifest.units[rule.unit];
        if (!target) continue;
        const adapter = adapters.get(target.runtime);
        if (!adapter) continue;

        if (rule.type === "prefix") {
            const normalizedPrefix =
                rule.path.length > 1 && rule.path.endsWith("/")
                    ? rule.path.slice(0, -1)
                    : rule.path;
            const matches =
                normalizedPrefix === "/" ||
                pathname === normalizedPrefix ||
                pathname.startsWith(`${normalizedPrefix}/`);
            if (!matches) continue;
            const effectivePath =
                rule.stripPrefix && normalizedPrefix !== "/"
                    ? pathname.slice(normalizedPrefix.length) || "/"
                    : pathname;
            return { unitName: rule.unit, target, adapter, pathname: effectivePath };
        }

        if (rule.type === "filesystem") {
            if (adapter.exists && (await adapter.exists(target, pathname, signal))) {
                return { unitName: rule.unit, target, adapter, pathname };
            }
            continue;
        }

        if (rule.type === "fallback") {
            return { unitName: rule.unit, target, adapter, pathname };
        }
    }
    return null;
}
