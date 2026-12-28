import { MaterialSymbol } from "@pureform/icons-material-symbols/solid";
import { Button } from "@pureform/solid-web/button";
import { Card } from "@pureform/solid-web/card";
import { Chip } from "@pureform/solid-web/chip";
import { Dialog } from "@pureform/solid-web/dialog";
import { IconButton } from "@pureform/solid-web/icon-button";
import { Menu } from "@pureform/solid-web/menu";
import { Text } from "@pureform/solid-web/text";
import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { css } from "../../styled-system/css";
import { flex, hstack, vstack } from "../../styled-system/patterns";

export type SemanticTone =
    | "primary"
    | "secondary"
    | "tertiary"
    | "success"
    | "warning"
    | "error"
    | "info";

export function toneForStatus(status: string): SemanticTone {
    if (status === "succeeded" || status === "active" || status === "bound" || status === "ok") {
        return "success";
    }
    if (
        status === "failed" ||
        status === "reconciliation-needed" ||
        status === "binding-uncertain" ||
        status === "withdrawal-uncertain" ||
        status === "error"
    ) {
        return "error";
    }
    if (status === "shutting-down" || status === "deleting" || status === "warn") {
        return "warning";
    }
    return "secondary";
}

export const cardBodyClass = vstack({
    gap: "3",
    alignItems: "stretch",
});

export const mutedTextClass = css({
    color: "onSurfaceVariant",
});

export const tableWrapClass = css({
    overflowX: "auto",
    width: "100%",
});

export const tableRootClass = css({
    width: "100%",
    minWidth: "34rem",
});

export const tableCellClass = css({
    paddingBlock: "2",
    overflowWrap: "anywhere",
    wordBreak: "break-word",
});

export const tableCellStackClass = vstack({
    gap: "1",
    alignItems: "flex-start",
    minWidth: 0,
    width: "100%",
});

export const tableActionCellClass = css({
    flex: "0 0 4rem",
    justifyContent: "flex-end",
    paddingBlock: "1",
    paddingInline: "2",
});

export const fieldsetResetClass = css({
    border: "none",
    padding: 0,
    margin: 0,
    minWidth: 0,
});

export const linkClass = css({
    color: "primary",
    textDecoration: "none",
    fontWeight: "500",
    _hover: {
        textDecoration: "underline",
    },
});

export const checkboxRowClass = hstack({
    gap: "2",
    alignItems: "center",
    cursor: "pointer",
});

export function StatusChip(props: { label: string; color?: SemanticTone }) {
    return (
        <Chip.Root
            as="span"
            variant="outlined"
            corner="round"
            density="-2"
            selectedColor={props.color ?? "secondary"}
            class={css({
                pointerEvents: "none",
                userSelect: "none",
                flexShrink: 0,
                whiteSpace: "nowrap",
            })}
        >
            <Chip.Label class={css({ whiteSpace: "nowrap" })}>{props.label}</Chip.Label>
        </Chip.Root>
    );
}

export function AlertBanner(props: {
    tone?: "error" | "warning" | "info";
    title?: string;
    role?: "alert" | "status";
    children: JSX.Element;
}) {
    const tone = () => props.tone ?? "info";
    const iconName = () => {
        if (tone() === "error") return "error" as const;
        if (tone() === "warning") return "warning" as const;
        return "info" as const;
    };
    const containerClass = () =>
        css({
            borderRadius: "medium",
            padding: "3",
            backgroundColor:
                tone() === "error"
                    ? "errorContainer"
                    : tone() === "warning"
                      ? "warningContainer"
                      : "surfaceContainerHigh",
            color:
                tone() === "error"
                    ? "onErrorContainer"
                    : tone() === "warning"
                      ? "onWarningContainer"
                      : "onSurface",
        });

    return (
        <Card.Root
            variant="filled"
            padded={false}
            role={props.role ?? (tone() === "info" ? "status" : "alert")}
            class={containerClass()}
        >
            <div class={hstack({ gap: "2", alignItems: "flex-start" })}>
                <MaterialSymbol name={iconName()} />
                <div class={vstack({ gap: "1", alignItems: "stretch", flex: "1" })}>
                    <Show when={props.title}>
                        {(title) => (
                            <Text as="strong" textStyle="titleSmall">
                                {title()}
                            </Text>
                        )}
                    </Show>
                    {props.children}
                </div>
            </div>
        </Card.Root>
    );
}

export function ConfirmDialog(props: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    headline: string;
    body: JSX.Element;
    confirmLabel: string;
    cancelLabel?: string;
    confirmColor?: SemanticTone;
    icon?: string;
    pending?: boolean;
    onConfirm: () => void | Promise<void>;
}) {
    return (
        <Dialog.Root
            open={props.open}
            onOpenChange={(details) => props.onOpenChange(details.open)}
            icon={Boolean(props.icon)}
        >
            <Dialog.Backdrop />
            <Dialog.Positioner>
                <Dialog.Content>
                    <Show when={props.icon}>
                        {(name) => (
                            <Dialog.Icon>
                                <MaterialSymbol name={name() as "warning"} />
                            </Dialog.Icon>
                        )}
                    </Show>
                    <Dialog.Headline>{props.headline}</Dialog.Headline>
                    <Dialog.Body>{props.body}</Dialog.Body>
                    <Dialog.Actions>
                        <Dialog.CloseTrigger
                            as={Button}
                            type="button"
                            variant="text"
                            label={props.cancelLabel ?? "Cancel"}
                            disabled={props.pending}
                        />
                        <Button
                            type="button"
                            variant="filled"
                            color={props.confirmColor ?? "error"}
                            label={props.confirmLabel}
                            disabled={props.pending}
                            onClick={() => void props.onConfirm()}
                        />
                    </Dialog.Actions>
                </Dialog.Content>
            </Dialog.Positioner>
        </Dialog.Root>
    );
}

export interface ActionMenuItem {
    value: string;
    label: string;
    icon?: string;
    tone?: SemanticTone;
    disabled?: boolean;
    onSelect: () => void;
}

const toneIconClass: Record<SemanticTone, string> = {
    primary: css({ color: "primary", display: "inline-flex" }),
    secondary: css({ color: "secondary", display: "inline-flex" }),
    tertiary: css({ color: "tertiary", display: "inline-flex" }),
    success: css({ color: "success", display: "inline-flex" }),
    warning: css({ color: "warning", display: "inline-flex" }),
    error: css({ color: "error", display: "inline-flex" }),
    info: css({ color: "info", display: "inline-flex" }),
};

const neutralIconClass = css({ display: "inline-flex" });

export function ActionMenu(props: {
    ariaLabel?: string;
    items: ActionMenuItem[];
    disabled?: boolean;
}) {
    return (
        <Show when={props.items.length > 0}>
            <Menu.Root
                onSelect={(details) => {
                    const entry = props.items.find((item) => item.value === details.value);
                    entry?.onSelect();
                }}
            >
                <Menu.Trigger
                    as={IconButton}
                    type="button"
                    variant="standard"
                    size="small"
                    aria-label={props.ariaLabel ?? "Actions"}
                    tokens={{ accent: "var(--pf-colors-on-surface-variant)" }}
                    icon={<MaterialSymbol name="more_vert" />}
                    disabled={props.disabled}
                />
                <Menu.Positioner>
                    <Menu.Content>
                        <Menu.Items
                            items={props.items.map((item) => ({
                                value: item.value,
                                label: item.label,
                                disabled: item.disabled,
                                leadingIcon: item.icon ? (
                                    <span
                                        class={
                                            item.tone ? toneIconClass[item.tone] : neutralIconClass
                                        }
                                    >
                                        <MaterialSymbol name={item.icon as "edit"} />
                                    </span>
                                ) : undefined,
                            }))}
                        />
                    </Menu.Content>
                </Menu.Positioner>
            </Menu.Root>
        </Show>
    );
}

export function PageHeader(props: {
    title: string;
    titleId?: string;
    description?: JSX.Element;
    actions?: JSX.Element;
}) {
    return (
        <div
            class={flex({
                justify: "space-between",
                align: "flex-start",
                gap: "4",
                flexWrap: "wrap",
            })}
        >
            <div class={vstack({ gap: "1", alignItems: "flex-start" })}>
                <Text as="h1" id={props.titleId} textStyle="headlineMedium">
                    {props.title}
                </Text>
                <Show when={props.description}>
                    {(desc) => (
                        <Text as="p" textStyle="bodySmall" class={mutedTextClass}>
                            {desc()}
                        </Text>
                    )}
                </Show>
            </div>
            <Show when={props.actions}>
                {(actions) => <div class={hstack({ gap: "2", flexWrap: "wrap" })}>{actions()}</div>}
            </Show>
        </div>
    );
}
