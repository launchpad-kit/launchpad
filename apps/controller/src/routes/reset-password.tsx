import { Button } from "@pureform/solid/button";
import { Card } from "@pureform/solid/card";
import { Text } from "@pureform/solid/text";
import { TextField } from "@pureform/solid/text-field";
import { createFileRoute, Link, useNavigate } from "@tanstack/solid-router";
import { createSignal, Show } from "solid-js";
import { authClient } from "../lib/auth-client";

export const Route = createFileRoute("/reset-password")({
    validateSearch: (search: Record<string, unknown>) => ({
        token: typeof search.token === "string" ? search.token : "",
    }),
    component: ResetPassword,
});

function ResetPassword() {
    const search = Route.useSearch();
    const navigate = useNavigate();
    const [password, setPassword] = createSignal("");
    const [error, setError] = createSignal<string | null>(null);
    const [pending, setPending] = createSignal(false);

    async function onSubmit(event: SubmitEvent) {
        event.preventDefault();
        setPending(true);
        setError(null);
        let result: Awaited<ReturnType<typeof authClient.resetPassword>>;
        try {
            result = await authClient.resetPassword({
                newPassword: password(),
                token: search().token,
            });
        } catch {
            setError("Could not reach the server. Check your connection and retry.");
            return;
        } finally {
            setPending(false);
        }
        if (result.error) {
            setError(
                "This reset link is invalid or has expired, or the password is not acceptable.",
            );
            return;
        }
        await navigate({ to: "/login", search: { next: "/" } });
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
                        Choose a new password
                    </Text>
                    <Show
                        when={search().token}
                        fallback={
                            <Text as="p" role="alert" textStyle="bodyMedium">
                                This reset link is incomplete.
                            </Text>
                        }
                    >
                        <form
                            onSubmit={onSubmit}
                            style={{ display: "flex", "flex-direction": "column", gap: "1rem" }}
                        >
                            <TextField
                                variant="outlined"
                                label="New password (12-128 characters)"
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
                                        style={{
                                            color: "var(--pf-colors-error, #ba1a1a)",
                                            margin: 0,
                                        }}
                                    >
                                        {msg()}
                                    </Text>
                                )}
                            </Show>
                            <Button
                                type="submit"
                                variant="filled"
                                label={pending() ? "Saving…" : "Set password"}
                                disabled={pending()}
                            />
                        </form>
                    </Show>
                    <Link to="/login" search={{ next: "/" }}>
                        Back to sign in
                    </Link>
                </div>
            </Card>
        </main>
    );
}
