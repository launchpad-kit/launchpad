import type { Auth } from "@launchpad-kit/auth";
import type { StartRequestEvent } from "@solidjs/vite-plugin";
import { getRequestEvent } from "@solidjs/web";

// Reads the session for the current request and forwards any cookies Better Auth
// refreshed along the way. When a session passes its update age the database expiry
// moves forward and a new cookie is issued; dropping it would end the browser's
// session at the original cookie expiry even for an active user.
export async function readSession(auth: Auth) {
    const event = getRequestEvent() as StartRequestEvent | undefined;
    if (!event) {
        return null;
    }
    const result = await auth.api.getSession({
        headers: event.request.headers,
        returnHeaders: true,
    });
    for (const cookie of result.headers.getSetCookie()) {
        event.response.headers.append("set-cookie", cookie);
    }
    return result.response;
}
