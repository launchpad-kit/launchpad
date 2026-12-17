import type { OrganizationRoleName } from "@launchpad-kit/contracts";
import { MaterialSymbol } from "@pureform/icons-material-symbols/solid";
import { AppBar } from "@pureform/solid/app-bar";
import { Button } from "@pureform/solid/button";
import { IconButton } from "@pureform/solid/icon-button";
import { Menu } from "@pureform/solid/menu";
import { NavigationBar } from "@pureform/solid/navigation-bar";
import { NavigationRail } from "@pureform/solid/navigation-rail";
import { Separator } from "@pureform/solid/separator";
import { SideSheet } from "@pureform/solid/side-sheet";
import { Text } from "@pureform/solid/text";
import { useLocation, useNavigate } from "@tanstack/solid-router";
import type { JSX } from "@solidjs/web";
import { createSignal, onSettled, Show } from "solid-js";
import { css } from "../../styled-system/css";
import { flex, hstack, vstack } from "../../styled-system/patterns";
import { authClient } from "../lib/auth-client";
import { initTheme, setThemePreference, themePreference } from "../lib/theme";
import type { CurrentUser } from "../server/session";
import { linkClass, mutedTextClass, StatusChip } from "./ui";

export type WindowSizeClass = "compact" | "medium" | "expanded" | "large";

export function classifyWidth(width: number): WindowSizeClass {
    if (width < 600) return "compact";
    if (width < 840) return "medium";
    if (width < 1200) return "expanded";
    return "large";
}

export function useWindowSizeClass() {
    const [size, setSize] = createSignal<WindowSizeClass>("large");

    onSettled(() => {
        if (typeof window === "undefined") return;
        const update = () => setSize(classifyWidth(window.innerWidth));
        update();
        window.addEventListener("resize", update, { passive: true });
        return () => window.removeEventListener("resize", update);
    });

    return size;
}

export interface NavItem {
    value: string;
    label: string;
    icon: string;
    to: string;
    external?: boolean;
}

export interface OrgSummary {
    id: string;
    name: string;
    slug: string;
    role: OrganizationRoleName;
}

const [railExpanded, setRailExpanded] = createSignal(true);

const mainDesktopClass = css({
    flex: "1 1 auto",
    minWidth: 0,
    padding: "1rem",
    maxWidth: "90rem",
    width: "100%",
    marginInline: "auto",
});

const mainCompactClass = css({
    flex: "1 1 auto",
    minWidth: 0,
    padding: "0.75rem 0.75rem 5rem",
    maxWidth: "90rem",
    width: "100%",
    marginInline: "auto",
});

function themeIconName() {
    const pref = themePreference();
    if (pref === "dark") return "dark_mode" as const;
    if (pref === "light") return "light_mode" as const;
    return "brightness_auto" as const;
}

function themeLabel() {
    const pref = themePreference();
    if (pref === "dark") return "Theme: Dark";
    if (pref === "light") return "Theme: Light";
    return "Theme: System";
}

function ThemeMenu() {
    return (
        <Menu.Root
            onSelect={(details) => {
                const value = details.value;
                if (value === "system" || value === "light" || value === "dark") {
                    setThemePreference(value);
                }
            }}
        >
            <Menu.Trigger
                as={IconButton}
                type="button"
                variant="standard"
                aria-label={themeLabel()}
                title={themeLabel()}
                tokens={{ accent: "var(--pf-colors-on-surface-variant)" }}
                icon={<MaterialSymbol name={themeIconName()} />}
            />
            <Menu.Positioner>
                <Menu.Content>
                    <Menu.Items
                        items={[
                            {
                                value: "system",
                                label: "System",
                                leadingIcon: <MaterialSymbol name="brightness_auto" />,
                                trailingIcon:
                                    themePreference() === "system" ? (
                                        <MaterialSymbol name="check" />
                                    ) : undefined,
                            },
                            {
                                value: "light",
                                label: "Light",
                                leadingIcon: <MaterialSymbol name="light_mode" />,
                                trailingIcon:
                                    themePreference() === "light" ? (
                                        <MaterialSymbol name="check" />
                                    ) : undefined,
                            },
                            {
                                value: "dark",
                                label: "Dark",
                                leadingIcon: <MaterialSymbol name="dark_mode" />,
                                trailingIcon:
                                    themePreference() === "dark" ? (
                                        <MaterialSymbol name="check" />
                                    ) : undefined,
                            },
                        ]}
                    />
                </Menu.Content>
            </Menu.Positioner>
        </Menu.Root>
    );
}

export function AppShell(props: {
    user: CurrentUser;
    navItems: NavItem[];
    activeNav: string;
    org?: OrgSummary;
    organizations?: OrgSummary[];
    showDocsLink?: boolean;
    children: JSX.Element;
}) {
    const navigate = useNavigate();
    const location = useLocation();
    const sizeClass = useWindowSizeClass();
    const [mobileMenuOpen, setMobileMenuOpen] = createSignal(false);

    onSettled(() => {
        initTheme();
    });

    const canToggleRail = () => sizeClass() === "expanded" || sizeClass() === "large";
    const isExpandedRail = () => canToggleRail() && railExpanded();

    async function signOut() {
        await authClient.signOut();
        await navigate({ to: "/login" });
    }

    function isOrdinaryClick(event: MouseEvent): boolean {
        return (
            !event.defaultPrevented &&
            event.button === 0 &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.shiftKey &&
            !event.altKey
        );
    }

    function onNavClick(event: MouseEvent, value: string) {
        if (!isOrdinaryClick(event)) return;
        const item = props.navItems.find((entry) => entry.value === value);
        if (!item || item.external) return;
        event.preventDefault();
        void navigate({ to: item.to });
    }

    const navigationEntries = () =>
        props.navItems.map((item) => ({
            value: item.value,
            label: item.label,
            href: item.to,
            icon: <MaterialSymbol name={item.icon as "home"} />,
        }));

    const navItemSlotProps = {
        item: ({ item }: { item: { value: string } }) => {
            const entry = props.navItems.find((candidate) => candidate.value === item.value);
            return {
                onClick: (event: MouseEvent) => onNavClick(event, item.value),
                ...(entry?.external ? { target: "_blank", rel: "noopener noreferrer" } : {}),
            };
        },
    };

    return (
        <div
            data-size={sizeClass()}
            class={flex({
                direction: "column",
                minHeight: "100dvh",
                backgroundColor: "surface",
            })}
        >
            <AppBar.Root
                class={css({
                    position: "sticky",
                    top: 0,
                    zIndex: "raised",
                    borderBottomWidth: "1px",
                    borderBottomStyle: "solid",
                    borderBottomColor: "outlineVariant",
                    backgroundColor: "surfaceContainer",
                })}
            >
                <AppBar.Leading>
                    <Show when={canToggleRail()}>
                        <IconButton
                            aria-label={
                                isExpandedRail() ? "Collapse navigation" : "Expand navigation"
                            }
                            icon={<MaterialSymbol name={isExpandedRail() ? "menu_open" : "menu"} />}
                            onClick={() => setRailExpanded((open) => !open)}
                        />
                    </Show>
                </AppBar.Leading>
                <AppBar.Content>
                    <div class={hstack({ gap: "2", flexWrap: "nowrap", alignItems: "center" })}>
                        <Show
                            when={props.org}
                            fallback={
                                <a
                                    href="/"
                                    class={hstack({
                                        gap: "2",
                                        alignItems: "center",
                                        color: "onSurface",
                                        textDecoration: "none",
                                    })}
                                    onClick={(event) => {
                                        if (!isOrdinaryClick(event)) return;
                                        event.preventDefault();
                                        void navigate({ to: "/" });
                                    }}
                                >
                                    <MaterialSymbol name="rocket_launch" />
                                    <Text as="span" textStyle="titleLarge">
                                        Launchpad
                                    </Text>
                                </a>
                            }
                        >
                            {(org) => (
                                <>
                                    <a
                                        href="/"
                                        aria-label="All organizations"
                                        title="All organizations"
                                        class={hstack({
                                            alignItems: "center",
                                            color: "onSurface",
                                            textDecoration: "none",
                                        })}
                                        onClick={(event) => {
                                            if (!isOrdinaryClick(event)) return;
                                            event.preventDefault();
                                            void navigate({ to: "/" });
                                        }}
                                    >
                                        <MaterialSymbol name="rocket_launch" />
                                    </a>
                                    <Show
                                        when={props.organizations && props.organizations.length > 0}
                                        fallback={
                                            <Text as="span" textStyle="titleLarge">
                                                {org().name}
                                            </Text>
                                        }
                                    >
                                        <Menu.Root
                                            onSelect={(details) => {
                                                const nextOrgId = details.value;
                                                if (!nextOrgId) return;
                                                if (nextOrgId === "__all_orgs__") {
                                                    void navigate({ to: "/" });
                                                    return;
                                                }
                                                if (nextOrgId === org().id) return;
                                                const sub = location().pathname.replace(
                                                    /^\/orgs\/[^/]+/,
                                                    "",
                                                );
                                                void navigate({ to: `/orgs/${nextOrgId}${sub}` });
                                            }}
                                        >
                                            <Menu.Trigger
                                                type="button"
                                                aria-label="Switch organization"
                                                class={css({
                                                    display: "inline-flex",
                                                    alignItems: "center",
                                                    gap: "1",
                                                    background: "transparent",
                                                    border: "none",
                                                    paddingBlock: "1",
                                                    paddingInline: "1",
                                                    borderRadius: "small",
                                                    color: "onSurface",
                                                    cursor: "pointer",
                                                    _hover: {
                                                        backgroundColor: "surfaceContainerHigh",
                                                    },
                                                })}
                                            >
                                                <Text as="span" textStyle="titleLarge">
                                                    {org().name}
                                                </Text>
                                                <MaterialSymbol name="expand_more" />
                                            </Menu.Trigger>
                                            <Menu.Positioner>
                                                <Menu.Content>
                                                    <Menu.Items
                                                        items={[
                                                            ...(props.organizations ?? []).map(
                                                                (o) => ({
                                                                    value: o.id,
                                                                    label: o.name,
                                                                    supportingText: o.role,
                                                                    trailingIcon:
                                                                        o.id === org().id ? (
                                                                            <MaterialSymbol name="check" />
                                                                        ) : undefined,
                                                                }),
                                                            ),
                                                            {
                                                                value: "__all_orgs__",
                                                                label: "All organizations",
                                                                leadingIcon: (
                                                                    <MaterialSymbol name="domain" />
                                                                ),
                                                            },
                                                        ]}
                                                    />
                                                </Menu.Content>
                                            </Menu.Positioner>
                                        </Menu.Root>
                                    </Show>
                                </>
                            )}
                        </Show>
                        <Show when={sizeClass() !== "compact" && props.org}>
                            {(org) => <StatusChip label={org().role} color="secondary" />}
                        </Show>
                        <Show
                            when={
                                sizeClass() !== "compact" &&
                                !props.org &&
                                props.user.role === "operator"
                            }
                        >
                            <StatusChip label="operator" color="primary" />
                        </Show>
                    </div>
                </AppBar.Content>
                <AppBar.Trailing>
                    <Show
                        when={sizeClass() !== "compact"}
                        fallback={
                            <IconButton
                                aria-label="Open menu"
                                icon={<MaterialSymbol name="menu" />}
                                onClick={() => setMobileMenuOpen(true)}
                            />
                        }
                    >
                        <div class={hstack({ gap: "2", alignItems: "center" })}>
                            <Show when={props.showDocsLink}>
                                <a
                                    href="/api/openapi"
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    class={linkClass}
                                >
                                    API Docs
                                </a>
                            </Show>
                            <ThemeMenu />
                            <Text
                                as="span"
                                textStyle="bodySmall"
                                class={css({
                                    color: "onSurfaceVariant",
                                    maxWidth: "14rem",
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                })}
                            >
                                {props.user.email}
                            </Text>
                            <Button
                                type="button"
                                size="small"
                                variant="tonal"
                                label="Sign out"
                                onClick={() => void signOut()}
                            />
                        </div>
                    </Show>
                </AppBar.Trailing>
            </AppBar.Root>

            <Show when={sizeClass() === "compact"}>
                <SideSheet
                    open={mobileMenuOpen()}
                    onOpenChange={(details) => setMobileMenuOpen(details.open)}
                    headline="Menu"
                    closeLabel="Close menu"
                    body={
                        <div class={vstack({ gap: "4", alignItems: "stretch" })}>
                            <div class={vstack({ gap: "1", alignItems: "flex-start" })}>
                                <Text as="span" textStyle="labelMedium" class={mutedTextClass}>
                                    Signed in as
                                </Text>
                                <Text as="span" textStyle="bodyMedium">
                                    {props.user.email}
                                </Text>
                                <Show when={props.org}>
                                    {(org) => <StatusChip label={org().role} color="secondary" />}
                                </Show>
                                <Show when={!props.org && props.user.role === "operator"}>
                                    <StatusChip label="operator" color="primary" />
                                </Show>
                            </div>

                            <Show when={props.showDocsLink}>
                                <Separator />
                                <a
                                    href="/api/openapi"
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    class={linkClass}
                                    onClick={() => setMobileMenuOpen(false)}
                                >
                                    API Docs
                                </a>
                            </Show>
                        </div>
                    }
                    actions={
                        <div
                            class={flex({
                                justify: "space-between",
                                align: "center",
                                width: "100%",
                            })}
                        >
                            <Button
                                type="button"
                                variant="filled"
                                label="Sign out"
                                onClick={() => {
                                    setMobileMenuOpen(false);
                                    void signOut();
                                }}
                            />
                            <ThemeMenu />
                        </div>
                    }
                />
            </Show>

            <div class={flex({ flex: "1 1 auto", minHeight: 0 })}>
                <Show when={sizeClass() !== "compact"}>
                    <aside
                        data-expanded={isExpandedRail() ? "" : undefined}
                        class={css({
                            display: "flex",
                            flexDirection: "column",
                            alignSelf: "stretch",
                            flex: "0 0 auto",
                            borderRightWidth: "1px",
                            borderRightStyle: "solid",
                            borderRightColor: "outlineVariant",
                            backgroundColor: "surfaceContainerLow",
                        })}
                    >
                        <NavigationRail
                            aria-label="Primary navigation"
                            expanded={isExpandedRail()}
                            value={props.activeNav}
                            slotProps={navItemSlotProps}
                            class={{ root: css({ flex: "1 1 auto", minHeight: "100%" }) }}
                            items={navigationEntries()}
                        />
                    </aside>
                </Show>

                <main class={sizeClass() === "compact" ? mainCompactClass : mainDesktopClass}>
                    {props.children}
                </main>
            </div>

            <Show when={sizeClass() === "compact"}>
                <div
                    class={css({
                        position: "fixed",
                        bottom: 0,
                        left: 0,
                        right: 0,
                        zIndex: "raised",
                        borderTopWidth: "1px",
                        borderTopStyle: "solid",
                        borderTopColor: "outlineVariant",
                        backgroundColor: "surfaceContainer",
                    })}
                >
                    <NavigationBar
                        aria-label="Primary navigation"
                        value={props.activeNav}
                        slotProps={navItemSlotProps}
                        items={navigationEntries().slice(0, 5)}
                    />
                </div>
            </Show>
        </div>
    );
}
