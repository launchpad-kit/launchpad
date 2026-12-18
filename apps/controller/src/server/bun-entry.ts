import { existsSync, statSync } from "node:fs";
import path from "node:path";
// @ts-expect-error Built by `vite build` immediately before `vite.config.server.ts` compiles this entry.
import { handleRequest } from "../../dist/server/server.js";
import { validateStartupSettings } from "./startup-settings";

validateStartupSettings();

const publicDir = path.resolve(import.meta.dir, "../public");
const host = process.env.HOST ?? "0.0.0.0";
const port = Number(process.env.PORT ?? 3000);

const STATIC_SECURITY_HEADERS: Record<string, string> = {
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "content-security-policy": "frame-ancestors 'none'",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

function resolveStaticFile(pathname: string): string | null {
    if (pathname === "/" || pathname.includes("\0")) return null;
    let decoded: string;
    try {
        decoded = decodeURIComponent(pathname);
    } catch {
        return null;
    }
    const candidate = path.resolve(publicDir, `.${decoded}`);
    if (!candidate.startsWith(`${publicDir}${path.sep}`)) return null;
    if (!existsSync(candidate)) return null;
    try {
        return statSync(candidate).isFile() ? candidate : null;
    } catch {
        return null;
    }
}

const server = Bun.serve({
    hostname: host,
    port,
    async fetch(request, srv) {
        if (request.method === "GET" || request.method === "HEAD") {
            const url = new URL(request.url);
            const filePath = resolveStaticFile(url.pathname);
            if (filePath) {
                const file = Bun.file(filePath);
                const immutable =
                    url.pathname.startsWith("/assets/") || url.pathname.startsWith("/_scalar/");
                return new Response(request.method === "HEAD" ? null : file, {
                    status: 200,
                    headers: {
                        "content-type": file.type,
                        ...(immutable
                            ? { "cache-control": "public, max-age=31536000, immutable" }
                            : {}),
                        ...STATIC_SECURITY_HEADERS,
                    },
                });
            }
        }
        const socketIp = srv.requestIP(request)?.address ?? null;
        return handleRequest(request, {
            event: { nativeEvent: { socketIp } },
        });
    },
});

console.log(`Listening on http://${server.hostname}:${server.port}`);

let stopping = false;
async function shutdown() {
    if (stopping) return;
    stopping = true;
    await server.stop();
    process.exit(0);
}

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
