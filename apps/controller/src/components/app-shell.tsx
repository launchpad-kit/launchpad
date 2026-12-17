import type { OrganizationRoleName } from "@launchpad-kit/contracts";
import { MaterialSymbol } from "@pureform/icons-material-symbols/solid";
import { AppBar } from "@pureform/solid/app-bar";
import { Button } from "@pureform/solid/button";
import { IconButton } from "@pureform/solid/icon-button";
import { NativeSelect } from "@pureform/solid/native-select";
import { NavigationBar } from "@pureform/solid/navigation-bar";
import { NavigationRail } from "@pureform/solid/navigation-rail";
import { Text } from "@pureform/solid/text";
import { useLocation, useNavigate } from "@tanstack/solid-router";
import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, onSettled, Show } from "solid-js";
import { authClient } from "../lib/auth-client";
import type { CurrentUser } from "../server/session";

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
    const [scheme, setScheme] = createSignal<"light" | "dark">("light");
    const [railExpanded, setRailExpanded] = createSignal(true);

    onSettled(() => {
        if (typeof window === "undefined") return;
        const saved = window.localStorage.getItem("lp-color-scheme");
        if (saved === "dark" || saved === "light") {
            setScheme(saved);
        } else if (window.matchMedia("(prefers-color-scheme: dark)").matches) {
            setScheme("dark");
        }
    });

    createEffect(
        () => scheme(),
        (s) => {
            if (typeof document === "undefined") return;
            document.documentElement.classList.toggle("dark", s === "dark");
            document.documentElement.classList.toggle("light", s === "light");
            try {
                window.localStorage.setItem("lp-color-scheme", s);
            } catch {
                // Ignore storage errors in private browsing.
            }
        },
    );

    const isExpandedRail = () =>
        sizeClass() === "large" ? railExpanded() : sizeClass() === "expanded" && railExpanded();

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
        <div class="lp-shell" data-size={sizeClass()}>
            <AppBar.Root class="lp-topbar">
                <AppBar.Leading>
                    <Show when={sizeClass() !== "compact"}>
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
                    <div class="lp-topbar-title">
                        <a
                            href="/"
                            class="lp-brand-link"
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
                        <Show
                            when={
                                props.org && props.organizations && props.organizations.length > 0
                            }
                        >
                            <div class="lp-org-switcher">
                                <NativeSelect
                                    aria-label="Switch organization"
                                    value={props.org!.id}
                                    onValueChange={(details) => {
                                        const nextOrgId = details.value;
                                        if (!nextOrgId || nextOrgId === props.org?.id) return;
                                        const sub = location().pathname.replace(
                                            /^\/orgs\/[^/]+/,
                                            "",
                                        );
                                        void navigate({ to: `/orgs/${nextOrgId}${sub}` });
                                    }}
                                    items={(props.organizations ?? []).map((o) => ({
                                        value: o.id,
                                        label: `${o.name} (${o.role})`,
                                    }))}
                                />
                            </div>
                        </Show>
                        <Show when={props.org}>
                            {(org) => <span class="lp-pill lp-pill-tonal">{org().role}</span>}
                        </Show>
                        <Show when={!props.org && props.user.role === "operator"}>
                            <span class="lp-pill lp-pill-primary">operator</span>
                        </Show>
                    </div>
                </AppBar.Content>
                <AppBar.Trailing>
                    <div class="lp-topbar-actions">
                        <Show when={props.showDocsLink && sizeClass() !== "compact"}>
                            <a
                                href="/api/openapi"
                                target="_blank"
                                rel="noopener noreferrer"
                                class="lp-docs-link"
                            >
                                API Docs
                            </a>
                        </Show>
                        <IconButton
                            aria-label={
                                scheme() === "light"
                                    ? "Switch to dark mode"
                                    : "Switch to light mode"
                            }
                            icon={
                                <MaterialSymbol
                                    name={scheme() === "light" ? "dark_mode" : "light_mode"}
                                />
                            }
                            onClick={() =>
                                setScheme((current) => (current === "light" ? "dark" : "light"))
                            }
                        />
                        <Show when={sizeClass() !== "compact"}>
                            <Text as="span" textStyle="bodySmall" class="lp-user-email">
                                {props.user.email}
                            </Text>
                        </Show>
                        <Button
                            type="button"
                            size="small"
                            variant="tonal"
                            label="Sign out"
                            onClick={() => void signOut()}
                        />
                    </div>
                </AppBar.Trailing>
            </AppBar.Root>

            <div class="lp-body">
                <Show when={sizeClass() !== "compact"}>
                    <aside class="lp-rail" data-expanded={isExpandedRail() ? "" : undefined}>
                        <NavigationRail
                            aria-label="Primary navigation"
                            expanded={isExpandedRail()}
                            value={props.activeNav}
                            slotProps={navItemSlotProps}
                            items={navigationEntries()}
                        />
                    </aside>
                </Show>

                <main class="lp-main">{props.children}</main>
            </div>

            <Show when={sizeClass() === "compact"}>
                <div class="lp-bottom-nav">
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
