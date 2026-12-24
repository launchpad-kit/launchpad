import type { InstanceRoleName } from "@launchpad-kit/contracts";

export interface CurrentUser {
    id: string;
    email: string;
    name: string;
    role: InstanceRoleName;
    emailVerified: boolean;
}

function toInstanceRole(role: string | undefined): InstanceRoleName {
    if (role === "operator" || role === "support") {
        return role;
    }
    return "user";
}

export async function getCurrentUser(): Promise<CurrentUser | null> {
    "use server";
    const { withDatabaseProblems } = await import("./database-problem");
    return withDatabaseProblems(async () => {
        const { getReadyRuntime } = await import("./runtime");
        const { readSession } = await import("./auth-session");
        const session = await readSession((await getReadyRuntime()).auth);
        if (!session) {
            return null;
        }
        const user = session.user as {
            id: string;
            email: string;
            name: string;
            role?: string;
            disabledAt?: Date | string | null;
            emailVerified?: boolean;
        };
        if (user.disabledAt != null) {
            return null;
        }
        return {
            id: user.id,
            email: user.email,
            name: user.name,
            role: toInstanceRole(user.role),
            emailVerified: Boolean(user.emailVerified),
        };
    });
}
