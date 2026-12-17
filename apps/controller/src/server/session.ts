export interface CurrentUser {
    id: string;
    email: string;
    name: string;
    role: "user" | "operator";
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
        const { id, email, name } = session.user;
        const role = (session.user as { role?: string }).role;
        return {
            id,
            email,
            name,
            role: role === "operator" ? "operator" : "user",
        };
    });
}
