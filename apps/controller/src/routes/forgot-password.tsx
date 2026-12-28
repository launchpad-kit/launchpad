import { Button } from "@pureform/solid-web/button";
import { Card } from "@pureform/solid-web/card";
import { Text } from "@pureform/solid-web/text";
import { TextField } from "@pureform/solid-web/text-field";
import { createFileRoute, Link, redirect } from "@tanstack/solid-router";
import { createSignal, Show } from "solid-js";
import { flex, vstack } from "../../styled-system/patterns";
import { AlertBanner, linkClass } from "../components/ui";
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
                        Reset your password
                    </Text>
                    <Show
                        when={!sent()}
                        fallback={
                            <AlertBanner tone="info" role="status">
                                <Text as="p" textStyle="bodyMedium">
                                    If that address can receive a reset email, one is on its way.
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
                    <Link to="/login" search={{ next: "/" }} class={linkClass}>
                        Back to sign in
                    </Link>
                </div>
            </Card>
        </main>
    );
}
