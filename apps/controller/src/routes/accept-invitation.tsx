import { Button } from "@pureform/solid-web/button";
import { Card } from "@pureform/solid-web/card";
import { Text } from "@pureform/solid-web/text";
import { TextField } from "@pureform/solid-web/text-field";
import { createFileRoute, Link, useNavigate } from "@tanstack/solid-router";
import { createSignal, Show } from "solid-js";
import { flex, vstack } from "../../styled-system/patterns";
import { AlertBanner, linkClass } from "../components/ui";
import { apiRequest } from "../lib/api";
import { authClient } from "../lib/auth-client";
import { getInvitationPreviewFn } from "../server/data";

export const Route = createFileRoute("/accept-invitation")({
    validateSearch: (search: Record<string, unknown>) => ({
        token: typeof search.token === "string" ? search.token : "",
    }),
    loaderDeps: ({ search }) => ({ token: search.token }),
    loader: ({ deps }) => getInvitationPreviewFn(deps.token),
    component: AcceptInvitation,
});

function AcceptInvitation() {
    const search = Route.useSearch();
    const invitation = Route.useLoaderData();
    const navigate = useNavigate();
    const [name, setName] = createSignal("");
    const [password, setPassword] = createSignal("");
    const [error, setError] = createSignal<string | null>(null);
    const [pending, setPending] = createSignal(false);
    const [done, setDone] = createSignal<"joined" | "created" | null>(null);

    async function accept(extra: Record<string, string> = {}) {
        setPending(true);
        setError(null);
        const result = await apiRequest("POST", "/invitations/accept", {
            token: search().token,
            ...extra,
        });
        setPending(false);
        if (!result.ok) {
            setError(result.message);
            return;
        }
        setDone(invitation()?.accountExists ? "joined" : "created");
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
                    <Show
                        when={invitation()}
                        fallback={
                            <AlertBanner tone="error">
                                <Text as="p" textStyle="bodyMedium">
                                    This invitation is not valid. It may have expired or been
                                    revoked.
                                </Text>
                            </AlertBanner>
                        }
                    >
                        {(inv) => (
                            <>
                                <Text as="h1" textStyle="headlineSmall">
                                    Join {inv().organizationName}
                                </Text>
                                <Text as="p" textStyle="bodyMedium">
                                    You were invited as <strong>{inv().role}</strong> ({inv().email}
                                    ).
                                </Text>
                                <Show
                                    when={!done()}
                                    fallback={
                                        <AlertBanner tone="info" role="status">
                                            <Text as="p" textStyle="bodyMedium">
                                                {done() === "joined"
                                                    ? "You joined the organization."
                                                    : "Your account is ready."}{" "}
                                                <Link
                                                    to="/login"
                                                    search={{ next: "/" }}
                                                    class={linkClass}
                                                >
                                                    Continue to Launchpad
                                                </Link>
                                            </Text>
                                        </AlertBanner>
                                    }
                                >
                                    <Show
                                        when={inv().accountExists}
                                        fallback={
                                            <form
                                                onSubmit={(event) => {
                                                    event.preventDefault();
                                                    void accept({
                                                        name: name(),
                                                        password: password(),
                                                    });
                                                }}
                                                class={vstack({ gap: "4", alignItems: "stretch" })}
                                            >
                                                <TextField
                                                    variant="outlined"
                                                    label="Your name"
                                                    name="name"
                                                    value={name()}
                                                    onValueChange={(details) =>
                                                        setName(details.value)
                                                    }
                                                    required
                                                />
                                                <TextField
                                                    variant="outlined"
                                                    label="Password (12-128 characters)"
                                                    name="password"
                                                    type="password"
                                                    value={password()}
                                                    onValueChange={(details) =>
                                                        setPassword(details.value)
                                                    }
                                                    required
                                                />
                                                <Button
                                                    type="submit"
                                                    variant="filled"
                                                    label={
                                                        pending()
                                                            ? "Creating account…"
                                                            : "Create account and join"
                                                    }
                                                    disabled={pending()}
                                                />
                                            </form>
                                        }
                                    >
                                        <Show
                                            when={inv().signedInAsInvitee}
                                            fallback={
                                                <Show
                                                    when={inv().signedIn}
                                                    fallback={
                                                        <Text as="p" textStyle="bodyMedium">
                                                            Sign in as {inv().email} to accept.{" "}
                                                            <Link
                                                                to="/login"
                                                                search={{
                                                                    next: `/accept-invitation?token=${encodeURIComponent(search().token)}`,
                                                                }}
                                                                class={linkClass}
                                                            >
                                                                Sign in
                                                            </Link>
                                                        </Text>
                                                    }
                                                >
                                                    <div
                                                        class={vstack({
                                                            gap: "3",
                                                            alignItems: "stretch",
                                                        })}
                                                    >
                                                        <Text as="p" textStyle="bodyMedium">
                                                            You are signed in as a different user.
                                                        </Text>
                                                        <Button
                                                            type="button"
                                                            variant="tonal"
                                                            label={`Sign out and continue as ${inv().email}`}
                                                            onClick={async () => {
                                                                setError(null);
                                                                try {
                                                                    const result =
                                                                        await authClient.signOut();
                                                                    if (result.error) {
                                                                        setError(
                                                                            "Could not sign out. Try again.",
                                                                        );
                                                                        return;
                                                                    }
                                                                } catch {
                                                                    setError(
                                                                        "Could not reach the server. Check your connection and retry.",
                                                                    );
                                                                    return;
                                                                }
                                                                await navigate({
                                                                    to: "/login",
                                                                    search: {
                                                                        next: `/accept-invitation?token=${encodeURIComponent(search().token)}`,
                                                                    },
                                                                });
                                                            }}
                                                        />
                                                    </div>
                                                </Show>
                                            }
                                        >
                                            <Button
                                                type="button"
                                                variant="filled"
                                                label={pending() ? "Joining…" : "Accept invitation"}
                                                disabled={pending()}
                                                onClick={() => void accept()}
                                            />
                                        </Show>
                                    </Show>
                                </Show>
                                <Show when={error()}>
                                    {(msg) => (
                                        <AlertBanner tone="error">
                                            <Text as="p" textStyle="bodySmall">
                                                {msg()}
                                            </Text>
                                        </AlertBanner>
                                    )}
                                </Show>
                            </>
                        )}
                    </Show>
                </div>
            </Card>
        </main>
    );
}
