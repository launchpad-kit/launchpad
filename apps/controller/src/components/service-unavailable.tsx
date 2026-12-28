import { Button } from "@pureform/solid-web/button";
import { Card } from "@pureform/solid-web/card";
import { Text } from "@pureform/solid-web/text";
import { useRouter } from "@tanstack/solid-router";
import { css } from "../../styled-system/css";
import { vstack } from "../../styled-system/patterns";
import { describeProblem } from "../lib/problem";
import { mutedTextClass } from "./ui";

// What a page shows when loading it failed: a plain statement of what is wrong and a retry,
// never the error's own text (it can carry addresses or other internals).
export function ErrorPage(props: { error: unknown }) {
    const router = useRouter();
    const problem = () => describeProblem(props.error);

    if (import.meta.env.DEV && props.error) {
        console.error("[ErrorPage]", props.error);
    }

    return (
        <main
            class={css({
                marginInline: "auto",
                maxWidth: "40rem",
                paddingBlock: "3rem",
                paddingInline: "1.5rem",
            })}
        >
            <Card variant="outlined">
                <div role="alert" class={vstack({ gap: "3", alignItems: "flex-start" })}>
                    <Text as="h1" textStyle="headlineSmall">
                        {problem()?.title ?? "Something went wrong"}
                    </Text>
                    <Text as="p" textStyle="bodyMedium" class={mutedTextClass}>
                        {problem()?.text ??
                            "Launchpad could not load this page. Try again, and if it keeps happening, tell the instance operator."}
                    </Text>
                    <Button
                        type="button"
                        variant="tonal"
                        label="Retry"
                        onClick={() => void router.invalidate()}
                    />
                </div>
            </Card>
        </main>
    );
}
