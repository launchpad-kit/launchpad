import { getMockStore, MockHttpError, type MockStore } from "./store";

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
    });
}

function pageOrArray<T>(items: T[], url: URL): unknown {
    if (url.searchParams.has("limit") || url.searchParams.has("cursor")) {
        return { items, nextCursor: null };
    }
    return items;
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
    try {
        return (await request.json()) as Record<string, unknown>;
    } catch {
        return {};
    }
}

export async function handleMockApiRequest(
    request: Request,
    store: MockStore = getMockStore(),
): Promise<Response> {
    const url = new URL(request.url, "http://mock.local");
    const path = url.pathname;
    const method = request.method.toUpperCase();

    try {
        if (method === "GET" && path === "/api/health") {
            return json({ status: "ok", mode: "mock" });
        }
        if (method === "GET" && path === "/api/ready") {
            return json({ status: "ready" });
        }

        // ---- Better Auth compatible endpoints ----
        if (method === "POST" && path === "/api/auth/sign-in/email") {
            const body = await readJson(request);
            const { session, user } = store.signIn(
                String(body.email ?? ""),
                String(body.password ?? ""),
            );
            return json({
                token: session.id,
                user: {
                    id: user.id,
                    email: user.email,
                    name: user.name,
                    role: user.role,
                    emailVerified: true,
                },
            });
        }
        if (method === "POST" && path === "/api/auth/sign-out") {
            store.signOut();
            return json({ success: true });
        }
        if (method === "GET" && path === "/api/auth/get-session") {
            const active = store.getSession();
            if (!active) return json(null);
            return json({
                session: active.session,
                user: {
                    id: active.user.id,
                    email: active.user.email,
                    name: active.user.name,
                    role: active.user.role,
                },
            });
        }
        if (
            method === "POST" &&
            (path === "/api/auth/request-password-reset" || path === "/api/auth/forget-password")
        ) {
            return json({ status: true });
        }
        if (method === "POST" && path === "/api/auth/reset-password") {
            return json({ status: true });
        }

        // ---- Launchpad /api/v1/* ----
        if (method === "GET" && path === "/api/v1/me") {
            const { user } = store.requireSession();
            return json({ id: user.id, email: user.email, name: user.name, role: user.role });
        }
        if (method === "GET" && path === "/api/v1/status") {
            return json(store.getOperatorStatus());
        }
        if (path === "/api/v1/organizations") {
            if (method === "GET") return json(pageOrArray(store.listMyOrganizations(), url));
            if (method === "POST")
                return json(store.createOrganization(await readJson(request)), 201);
        }

        let m: RegExpExecArray | null;

        // Projects
        if ((m = /^\/api\/v1\/organizations\/([^/]+)\/projects$/.exec(path))) {
            const orgId = decodeURIComponent(m[1]!);
            if (method === "POST") {
                return json(store.createProject(orgId, await readJson(request)), 201);
            }
        }

        // Members
        if ((m = /^\/api\/v1\/organizations\/([^/]+)\/members$/.exec(path))) {
            const orgId = decodeURIComponent(m[1]!);
            if (method === "POST") {
                return json(store.addMember(orgId, await readJson(request)), 201);
            }
        }
        if ((m = /^\/api\/v1\/organizations\/([^/]+)\/members\/([^/]+)$/.exec(path))) {
            const orgId = decodeURIComponent(m[1]!);
            const userId = decodeURIComponent(m[2]!);
            if (method === "DELETE") {
                store.removeMember(orgId, userId);
                return new Response(null, { status: 204 });
            }
        }

        // Invitations
        if ((m = /^\/api\/v1\/organizations\/([^/]+)\/invitations$/.exec(path))) {
            const orgId = decodeURIComponent(m[1]!);
            if (method === "POST") {
                return json(store.createInvitation(orgId, await readJson(request)), 201);
            }
        }
        if ((m = /^\/api\/v1\/organizations\/([^/]+)\/invitations\/([^/]+)$/.exec(path))) {
            const orgId = decodeURIComponent(m[1]!);
            const invId = decodeURIComponent(m[2]!);
            if (method === "DELETE") {
                store.revokeInvitation(orgId, invId);
                return new Response(null, { status: 204 });
            }
        }

        // API keys
        if ((m = /^\/api\/v1\/organizations\/([^/]+)\/api-keys$/.exec(path))) {
            const orgId = decodeURIComponent(m[1]!);
            if (method === "GET") return json(pageOrArray(store.listApiKeys(orgId), url));
            if (method === "POST")
                return json(store.createApiKey(orgId, await readJson(request)), 201);
        }
        if ((m = /^\/api\/v1\/organizations\/([^/]+)\/api-keys\/([^/]+)$/.exec(path))) {
            const orgId = decodeURIComponent(m[1]!);
            const keyId = decodeURIComponent(m[2]!);
            if (method === "DELETE") {
                store.revokeApiKey(orgId, keyId);
                return new Response(null, { status: 204 });
            }
        }

        // Artifacts & Apps under project
        if (
            (m = /^\/api\/v1\/organizations\/([^/]+)\/projects\/([^/]+)\/artifacts$/.exec(path)) &&
            method === "POST"
        ) {
            const orgId = decodeURIComponent(m[1]!);
            const projectId = decodeURIComponent(m[2]!);
            const bytes = (await request.arrayBuffer().catch(() => new ArrayBuffer(0))).byteLength;
            return json(store.uploadArtifact(orgId, projectId, bytes), 201);
        }
        if (
            (m = /^\/api\/v1\/organizations\/([^/]+)\/projects\/([^/]+)\/apps$/.exec(path)) &&
            method === "POST"
        ) {
            const orgId = decodeURIComponent(m[1]!);
            const projectId = decodeURIComponent(m[2]!);
            return json(store.createApp(orgId, projectId, await readJson(request)), 201);
        }

        // Apps
        if ((m = /^\/api\/v1\/organizations\/([^/]+)\/apps$/.exec(path)) && method === "GET") {
            const orgId = decodeURIComponent(m[1]!);
            return json(pageOrArray(store.listApps(orgId), url));
        }
        if (
            (m = /^\/api\/v1\/organizations\/([^/]+)\/apps\/([^/]+)\/shutdown$/.exec(path)) &&
            method === "POST"
        ) {
            return json(
                store.shutdownApp(decodeURIComponent(m[1]!), decodeURIComponent(m[2]!)),
                200,
            );
        }
        if (
            (m = /^\/api\/v1\/organizations\/([^/]+)\/apps\/([^/]+)\/reconciliation-requests$/.exec(
                path,
            )) &&
            method === "POST"
        ) {
            return json(
                store.requestReconciliation(decodeURIComponent(m[1]!), decodeURIComponent(m[2]!)),
                201,
            );
        }

        // Deployments & events
        if ((m = /^\/api\/v1\/organizations\/([^/]+)\/apps\/([^/]+)\/deployments$/.exec(path))) {
            const orgId = decodeURIComponent(m[1]!);
            const appId = decodeURIComponent(m[2]!);
            if (method === "GET")
                return json(pageOrArray(store.listDeployments(orgId, appId), url));
            if (method === "POST") {
                return json(store.createDeployment(orgId, appId, await readJson(request)), 201);
            }
        }
        if (
            (m = /^\/api\/v1\/organizations\/([^/]+)\/apps\/([^/]+)\/deployments\/([^/]+)$/.exec(
                path,
            )) &&
            method === "DELETE"
        ) {
            return json(
                store.deleteDeployment(
                    decodeURIComponent(m[1]!),
                    decodeURIComponent(m[2]!),
                    decodeURIComponent(m[3]!),
                ),
                202,
            );
        }
        if (
            (m =
                /^\/api\/v1\/organizations\/([^/]+)\/apps\/([^/]+)\/deployments\/([^/]+)\/events$/.exec(
                    path,
                )) &&
            method === "GET"
        ) {
            return json(
                pageOrArray(
                    store.listDeploymentEvents(
                        decodeURIComponent(m[1]!),
                        decodeURIComponent(m[3]!),
                    ),
                    url,
                ),
            );
        }

        // Aliases & promotion operations
        if ((m = /^\/api\/v1\/organizations\/([^/]+)\/apps\/([^/]+)\/aliases$/.exec(path))) {
            const orgId = decodeURIComponent(m[1]!);
            const appId = decodeURIComponent(m[2]!);
            if (method === "GET") return json(pageOrArray(store.listAliases(orgId, appId), url));
            if (method === "POST") {
                return json(store.createAlias(orgId, appId, await readJson(request)), 201);
            }
        }
        if (
            (m =
                /^\/api\/v1\/organizations\/([^/]+)\/apps\/([^/]+)\/aliases\/([^/]+)\/promote$/.exec(
                    path,
                )) &&
            method === "POST"
        ) {
            const body = await readJson(request);
            return json(
                store.promoteAlias(
                    decodeURIComponent(m[1]!),
                    decodeURIComponent(m[2]!),
                    decodeURIComponent(m[3]!),
                    String(body.deploymentId ?? ""),
                ),
                202,
            );
        }
        if (
            (m =
                /^\/api\/v1\/organizations\/([^/]+)\/apps\/([^/]+)\/aliases\/([^/]+)\/binding$/.exec(
                    path,
                )) &&
            method === "DELETE"
        ) {
            return json(
                store.withdrawAlias(
                    decodeURIComponent(m[1]!),
                    decodeURIComponent(m[2]!),
                    decodeURIComponent(m[3]!),
                ),
                202,
            );
        }
        if (
            (m =
                /^\/api\/v1\/organizations\/([^/]+)\/apps\/([^/]+)\/aliases\/([^/]+)\/operations$/.exec(
                    path,
                )) &&
            method === "GET"
        ) {
            return json(
                pageOrArray(
                    store.listAliasOperations(decodeURIComponent(m[1]!), decodeURIComponent(m[3]!)),
                    url,
                ),
            );
        }

        return json({ code: "not-found", status: 404, title: "Not Found" }, 404);
    } catch (error) {
        if (error instanceof MockHttpError) {
            return json(
                {
                    code: error.code,
                    status: error.status,
                    title: error.title,
                    ...(error.detail ? { detail: error.detail } : {}),
                },
                error.status,
            );
        }
        return json({ code: "internal", status: 500, title: "Internal Server Error" }, 500);
    }
}

let installed = false;

export function installMockFetch(store: MockStore = getMockStore()): void {
    if (installed || typeof window === "undefined") return;
    installed = true;
    const nativeFetch = window.fetch.bind(window);
    const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url, window.location.origin);
        if (
            url.origin === window.location.origin &&
            (url.pathname === "/api" || url.pathname.startsWith("/api/"))
        ) {
            return handleMockApiRequest(request, store);
        }
        return nativeFetch(input, init);
    };
    window.fetch = Object.assign(mockFetch, { preconnect: nativeFetch.preconnect });
}
