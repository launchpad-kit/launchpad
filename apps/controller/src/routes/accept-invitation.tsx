import { Button } from "@pureform/solid/button";
import { Card } from "@pureform/solid/card";
import { Text } from "@pureform/solid/text";
import { TextField } from "@pureform/solid/text-field";
import { createFileRoute, Link, useNavigate } from "@tanstack/solid-router";
import { createSignal, Show } from "solid-js";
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
                        gap: "1rem",
                        padding: "1.75rem",
                    }}
                >
                    <Show
                        when={invitation()}
                        fallback={
                            <Text as="p" role="alert" textStyle="bodyMedium">
                                This invitation is not valid. It may have expired or been revoked.
                            </Text>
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
                                        <Text as="p" role="status" textStyle="bodyMedium">
                                            {done() === "joined"
                                                ? "You joined the organization."
                                                : "Your account is ready."}{" "}
                                            <Link to="/login" search={{ next: "/" }}>
                                                Continue to Launchpad
                                            </Link>
                                        </Text>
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
                                                style={{
                                                    display: "flex",
                                                    "flex-direction": "column",
                                                    gap: "1rem",
                                                }}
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
                                                            >
                                                                Sign in
                                                            </Link>
                                                        </Text>
                                                    }
                                                >
                                                    <div
                                                        style={{
                                                            display: "flex",
                                                            "flex-direction": "column",
                                                            gap: "0.75rem",
                                                        }}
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
                            </>
                        )}
                    </Show>
                </div>
            </Card>
        </main>
    );
}
