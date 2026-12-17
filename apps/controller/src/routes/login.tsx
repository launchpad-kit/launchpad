import { Button } from "@pureform/solid/button";
import { Card } from "@pureform/solid/card";
import { Text } from "@pureform/solid/text";
import { TextField } from "@pureform/solid/text-field";
import { createFileRoute, Link, redirect, useNavigate } from "@tanstack/solid-router";
import { createSignal, Show } from "solid-js";
import { authClient } from "../lib/auth-client";
import { safeNext } from "../lib/safe-next";
import { getFeaturesFn } from "../server/data";
import { getCurrentUser } from "../server/session";

function nextDestination(next?: string) {
    if (!next) return { to: "/" as const };
    const parsed = new URL(next, "http://launchpad.invalid");
    const search: Record<string, string> = {};
    for (const [key, value] of parsed.searchParams.entries()) {
        search[key] = value;
    }
    return {
        to: parsed.pathname,
        ...(parsed.searchParams.size > 0 ? { search } : {}),
        ...(parsed.hash ? { hash: parsed.hash.slice(1) } : {}),
    };
}

export const Route = createFileRoute("/login")({
    validateSearch: (search: Record<string, unknown>): { next?: string } => {
        const next = safeNext(search.next);
        return next ? { next } : {};
    },
    beforeLoad: async ({ search }) => {
        if (await getCurrentUser()) {
            throw redirect(nextDestination(search.next));
        }
    },
    loader: () => getFeaturesFn(),
    component: Login,
});

function Login() {
    const navigate = useNavigate();
    const features = Route.useLoaderData();
    const search = Route.useSearch();
    const [email, setEmail] = createSignal("");
    const [password, setPassword] = createSignal("");
    const [error, setError] = createSignal<string | null>(null);
    const [pending, setPending] = createSignal(false);

    async function onSubmit(event: SubmitEvent) {
        event.preventDefault();
        setPending(true);
        setError(null);
        let result: Awaited<ReturnType<typeof authClient.signIn.email>>;
        try {
            result = await authClient.signIn.email({
                email: email(),
                password: password(),
            });
        } catch {
            setError("Could not reach the server. Check your connection and retry.");
            return;
        } finally {
            setPending(false);
        }
        if (result.error) {
            setError(
                result.error.status === 429
                    ? "Too many attempts. Wait a minute and try again."
                    : "Invalid email or password.",
            );
            return;
        }
        await navigate(nextDestination(search().next));
    }

    return (
        <main
            style={{
                margin: "0 auto",
                "min-height": "100dvh",
                "max-width": "26rem",
                display: "flex",
                "flex-direction": "column",
                "justify-content": "center",
                padding: "1.5rem",
            }}
        >
            <Card variant="outlined">
                <div
                    style={{
                        display: "flex",
                        "flex-direction": "column",
                        gap: "1.25rem",
                        padding: "1.75rem",
                    }}
                >
                    <Text as="h1" textStyle="headlineSmall">
                        Sign in to Launchpad
                    </Text>
                    <form
                        onSubmit={onSubmit}
                        style={{ display: "flex", "flex-direction": "column", gap: "1rem" }}
                    >
                        <TextField
                            variant="outlined"
                            label="Email"
                            name="email"
                            type="email"
                            value={email()}
                            onValueChange={(details) => setEmail(details.value)}
                            required
                        />
                        <TextField
                            variant="outlined"
                            label="Password"
                            name="password"
                            type="password"
                            value={password()}
                            onValueChange={(details) => setPassword(details.value)}
                            required
                        />
                        <Show when={error()}>
                            {(msg) => (
                                <Text
                                    as="p"
                                    role="alert"
                                    textStyle="bodySmall"
                                    style={{ color: "var(--pf-colors-error, #ba1a1a)", margin: 0 }}
                                >
                                    {msg()}
                                </Text>
                            )}
                        </Show>
                        <Button
                            type="submit"
                            variant="filled"
                            label={pending() ? "Signing in…" : "Sign in"}
                            disabled={pending()}
                        />
                    </form>
                    <Show when={features().emailRecovery}>
                        <Link to="/forgot-password">Forgot your password?</Link>
                    </Show>
                </div>
            </Card>
        </main>
    );
}
