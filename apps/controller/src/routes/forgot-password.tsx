import { Button } from "@pureform/solid/button";
import { Card } from "@pureform/solid/card";
import { Text } from "@pureform/solid/text";
import { TextField } from "@pureform/solid/text-field";
import { createFileRoute, Link, redirect } from "@tanstack/solid-router";
import { createSignal, Show } from "solid-js";
import { authClient } from "../lib/auth-client";
import { getFeaturesFn } from "../server/data";

export const Route = createFileRoute("/forgot-password")({
    beforeLoad: async () => {
        if (!(await getFeaturesFn()).emailRecovery) {
            throw redirect({ to: "/login", search: { next: "/" } });
        }
    },
    component: ForgotPassword,
});

function ForgotPassword() {
    const [email, setEmail] = createSignal("");
    const [sent, setSent] = createSignal(false);
    const [pending, setPending] = createSignal(false);

    async function onSubmit(event: SubmitEvent) {
        event.preventDefault();
        setPending(true);
        try {
            await authClient.requestPasswordReset({ email: email() });
        } catch {
            // Identical outcome whether or not the address exists or can receive mail.
        } finally {
            setPending(false);
        }
        setSent(true);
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
                        Reset your password
                    </Text>
                    <Show
                        when={!sent()}
                        fallback={
                            <Text as="p" role="status" textStyle="bodyMedium">
                                If that address can receive a reset email, one is on its way.
                            </Text>
                        }
                    >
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
                            <Button
                                type="submit"
                                variant="filled"
                                label={pending() ? "Sending…" : "Send reset link"}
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
