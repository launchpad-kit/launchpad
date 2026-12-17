import type { CurrentUser } from "../server/session";
import { getMockStore } from "./store";

export type { CurrentUser };

export async function getCurrentUser(): Promise<CurrentUser | null> {
    const active = getMockStore().getSession();
    if (!active) return null;
    const { id, email, name, role } = active.user;
    return { id, email, name, role };
}
