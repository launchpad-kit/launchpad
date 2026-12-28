import { Button } from "@pureform/solid-web/button";
import { Card } from "@pureform/solid-web/card";
import { Text } from "@pureform/solid-web/text";
import { createFileRoute, useNavigate } from "@tanstack/solid-router";
import { createEffect, createSignal, Match, Switch } from "solid-js";
import { css } from "../../styled-system/css";
import { vstack } from "../../styled-system/patterns";
import { cardBodyClass, mutedTextClass } from "../components/ui";

export const Route = createFileRoute("/verify-email")({
    validateSearch: (search: Record<string, unknown>) => ({
        token:
            typeof search.token === "string" && search.token.length > 0 ? search.token : undefined,
    }),
    component: VerifyEmailPage,
});

function VerifyEmailPage() {
    const navigate = useNavigate();
    const search = Route.useSearch();
    const [status, setStatus] = createSignal<"verifying" | "verified" | "error">("verifying");
    const [errorMessage, setErrorMessage] = createSignal(
        "The verification link is invalid or has expired.",
    );

    createEffect(
        () => search().token,
        (token) => {
            if (!token) {
                setErrorMessage("Missing verification token. Open the link from your email again.");
                setStatus("error");
                return;
            }
            setStatus("verifying");
            const controller = new AbortController();
            void (async () => {
                try {
                    const res = await fetch(
                        `/api/auth/verify-email?token=${encodeURIComponent(token)}`,
                        { credentials: "same-origin", signal: controller.signal },
                    );
                    if (controller.signal.aborted) return;
                    if (!res.ok) {
                        const body = (await res.json().catch(() => null)) as {
                            message?: string;
                        } | null;
                        setErrorMessage(
                            body?.message ?? "The verification link is invalid or has expired.",
                        );
                        setStatus("error");
                        return;
                    }
                    setStatus("verified");
                } catch {
                    if (controller.signal.aborted) return;
                    setErrorMessage("Could not verify your email address. Please try again.");
                    setStatus("error");
                }
            })();
            return () => controller.abort();
        },
    );

    return (
        <main
            class={css({
                minHeight: "100vh",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: "4",
                backgroundColor: "surface",
            })}
        >
            <div class={css({ width: "100%", maxWidth: "28rem" })}>
                <Card variant="outlined">
                    <div class={cardBodyClass}>
                        <Switch>
                            <Match when={status() === "verifying"}>
                                <div class={vstack({ gap: "2", alignItems: "flex-start" })}>
                                    <Text as="h1" textStyle="headlineSmall">
                                        Verifying email…
                                    </Text>
                                    <Text as="p" textStyle="bodyMedium" class={mutedTextClass}>
                                        Confirming your email address with Launchpad.
                                    </Text>
                                </div>
                            </Match>
                            <Match when={status() === "verified"}>
                                <div class={vstack({ gap: "2", alignItems: "flex-start" })}>
                                    <Text as="h1" textStyle="headlineSmall">
                                        Email verified
                                    </Text>
                                    <Text as="p" textStyle="bodyMedium" class={mutedTextClass}>
                                        Your email address has been confirmed. You can now continue
                                        to your Launchpad workspace.
                                    </Text>
                                </div>
                                <div>
                                    <Button
                                        type="button"
                                        variant="filled"
                                        label="Continue to Launchpad"
                                        onClick={() => void navigate({ to: "/" })}
                                    />
                                </div>
                            </Match>
                            <Match when={status() === "error"}>
                                <div class={vstack({ gap: "2", alignItems: "flex-start" })}>
                                    <Text as="h1" textStyle="headlineSmall">
                                        Verification failed
                                    </Text>
                                    <Text as="p" textStyle="bodyMedium" class={mutedTextClass}>
                                        {errorMessage()}
                                    </Text>
                                </div>
                                <div>
                                    <Button
                                        type="button"
                                        variant="outlined"
                                        label="Back to Launchpad"
                                        onClick={() => void navigate({ to: "/" })}
                                    />
                                </div>
                            </Match>
                        </Switch>
                    </div>
                </Card>
            </div>
        </main>
    );
}
