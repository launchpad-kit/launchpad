import type { Auth } from "@launchpad-kit/auth";

export async function readSession(auth: Auth) {
    return auth.api.getSession({ headers: new Headers() });
}
