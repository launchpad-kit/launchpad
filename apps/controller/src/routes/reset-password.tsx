import { Button } from "@pureform/solid-web/button";
import { Card } from "@pureform/solid-web/card";
import { Text } from "@pureform/solid-web/text";
import { TextField } from "@pureform/solid-web/text-field";
import { createFileRoute, Link, useNavigate } from "@tanstack/solid-router";
import { createSignal, Show } from "solid-js";
import { flex, vstack } from "../../styled-system/patterns";
import { AlertBanner, linkClass } from "../components/ui";
import { authClient } from "../lib/auth-client";
import { toaster } from "../lib/toaster";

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
        toaster.success({ title: "Password updated", description: "You can now sign in." });
        await navigate({ to: "/login", search: { next: "/" } });
    }

    return (
        <main
            class={flex({
                direction: "column",
                justify: "center",
                minHeight: "100dvh",
                maxWidth: "26rem",
                marginInline: "auto",
                padding: "6",
            })}
        >
            <Card variant="outlined">
                <div class={vstack({ gap: "4", alignItems: "stretch" })}>
                    <Text as="h1" textStyle="headlineSmall">
                        Choose a new password
                    </Text>
                    <Show
                        when={search().token}
                        fallback={
                            <AlertBanner tone="error">
                                <Text as="p" textStyle="bodyMedium">
                                    This reset link is incomplete.
                                </Text>
                            </AlertBanner>
                        }
                    >
                        <form
                            onSubmit={onSubmit}
                            class={vstack({ gap: "4", alignItems: "stretch" })}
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
                                    <AlertBanner tone="error">
                                        <Text as="p" textStyle="bodySmall">
                                            {msg()}
                                        </Text>
                                    </AlertBanner>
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
                    <Link to="/login" search={{ next: "/" }} class={linkClass}>
                        Back to sign in
                    </Link>
                </div>
            </Card>
        </main>
    );
}
