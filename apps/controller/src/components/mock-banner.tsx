import { MaterialSymbol } from "@pureform/icons-material-symbols/solid";
import { Button } from "@pureform/solid/button";
import { CopyButton } from "@pureform/solid/copy-button";
import { Dialog } from "@pureform/solid/dialog";
import { Fab } from "@pureform/solid/fab";
import { List } from "@pureform/solid/list";
import { Text } from "@pureform/solid/text";
import { createSignal } from "solid-js";
import { css } from "../../styled-system/css";
import { hstack, vstack } from "../../styled-system/patterns";
import { MOCK_ACCOUNTS } from "../lib/mock-accounts";
import { toaster } from "../lib/toaster";
import { mutedTextClass } from "./ui";

declare const __MOCK_MODE__: boolean | undefined;

export function isMockMode(): boolean {
    return typeof __MOCK_MODE__ === "boolean" && __MOCK_MODE__;
}

export function MockBanner() {
    if (!isMockMode()) {
        return null;
    }

    const [open, setOpen] = createSignal(false);

    return (
        <>
            <div
                class={css({
                    position: "fixed",
                    bottom: { base: "5.5rem", md: "1.5rem" },
                    left: "1.5rem",
                    zIndex: "raised",
                })}
            >
                <Fab
                    type="button"
                    size="small"
                    variant="tonal"
                    color="tertiary"
                    icon={<MaterialSymbol name="science" />}
                    label="Mock Mode"
                    aria-label="Open mock mode details and demo credentials"
                    onClick={() => setOpen(true)}
                />
            </div>

            <Dialog.Root
                open={open()}
                onOpenChange={(details) => setOpen(details.open)}
                icon={true}
            >
                <Dialog.Backdrop />
                <Dialog.Positioner>
                    <Dialog.Content>
                        <Dialog.Icon>
                            <MaterialSymbol name="science" />
                        </Dialog.Icon>
                        <Dialog.Headline>Mock Mode</Dialog.Headline>
                        <Dialog.Body>
                            <div class={vstack({ gap: "4", alignItems: "stretch" })}>
                                <Text as="p" textStyle="bodyMedium" class={mutedTextClass}>
                                    Running as a static SPA with in-browser PGlite PostgreSQL and
                                    real services. All state resets on page reload.
                                </Text>
                                <div class={vstack({ gap: "2", alignItems: "stretch" })}>
                                    <Text as="span" textStyle="labelLarge">
                                        Demo accounts
                                    </Text>
                                    <List
                                        variant="segmented"
                                        density="-1"
                                        items={MOCK_ACCOUNTS.map((account) => ({
                                            value: account.email,
                                            overline: `${account.name} · ${account.instanceRole === "operator" ? "Operator" : "User"}`,
                                            headline: <code>{account.email}</code>,
                                            supportingText: (
                                                <span>
                                                    Password: <code>{account.password}</code>
                                                </span>
                                            ),
                                            trailingControl: true,
                                            trailing: (
                                                <div class={hstack({ gap: "1" })}>
                                                    <CopyButton
                                                        value={account.email}
                                                        onCopy={() =>
                                                            toaster.success({
                                                                title: "Email copied",
                                                                description: account.email,
                                                            })
                                                        }
                                                    />
                                                    <CopyButton
                                                        value={account.password}
                                                        onCopy={() =>
                                                            toaster.success({
                                                                title: "Password copied",
                                                            })
                                                        }
                                                    />
                                                </div>
                                            ),
                                        }))}
                                    />
                                </div>
                            </div>
                        </Dialog.Body>
                        <Dialog.Actions>
                            <Dialog.CloseTrigger
                                as={Button}
                                type="button"
                                variant="tonal"
                                label="Close"
                            />
                        </Dialog.Actions>
                    </Dialog.Content>
                </Dialog.Positioner>
            </Dialog.Root>
        </>
    );
}
