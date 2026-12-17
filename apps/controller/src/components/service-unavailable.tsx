import { Button } from "@pureform/solid/button";
import { Card } from "@pureform/solid/card";
import { Text } from "@pureform/solid/text";
import { useRouter } from "@tanstack/solid-router";
import { describeProblem } from "../lib/problem";

// What a page shows when loading it failed: a plain statement of what is wrong and a retry,
// never the error's own text (it can carry addresses or other internals).
export function ErrorPage(props: { error: unknown }) {
    const router = useRouter();
    const problem = () => describeProblem(props.error);

    return (
        <main style={{ margin: "0 auto", "max-width": "40rem", padding: "3rem 1.5rem" }}>
            <Card variant="outlined">
                <div
                    role="alert"
                    style={{
                        display: "flex",
                        "flex-direction": "column",
                        gap: "1rem",
                        padding: "1.5rem",
                    }}
                >
                    <Text as="h1" textStyle="headlineSmall">
                        {problem()?.title ?? "Something went wrong"}
                    </Text>
                    <Text as="p" textStyle="bodyMedium">
                        {problem()?.text ??
                            "Launchpad could not load this page. Try again, and if it keeps happening, tell the instance operator."}
                    </Text>
                    <div>
                        <Button
                            type="button"
                            variant="tonal"
                            label="Retry"
                            onClick={() => void router.invalidate()}
                        />
                    </div>
                </div>
            </Card>
        </main>
    );
}
