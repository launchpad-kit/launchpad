import { createSignal } from "solid-js";

export type ThemePreference = "system" | "light" | "dark";

const STORAGE_KEY = "lp-color-scheme";

function readStoredPreference(): ThemePreference {
    if (typeof window === "undefined") return "system";
    try {
        const saved = window.localStorage.getItem(STORAGE_KEY);
        if (saved === "light" || saved === "dark") return saved;
    } catch {
        // Ignore storage errors in private browsing.
    }
    return "system";
}

function readSystemDark(): boolean {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
        return false;
    }
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function applyThemePreference(pref: ThemePreference): void {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    root.classList.toggle("dark", pref === "dark");
    root.classList.toggle("light", pref === "light");
}

const [preference, setPreferenceSignal] = createSignal<ThemePreference>(readStoredPreference());
const [systemDark, setSystemDark] = createSignal<boolean>(readSystemDark());

let initialized = false;

export function initTheme(): void {
    if (typeof window === "undefined") return;
    const stored = readStoredPreference();
    setPreferenceSignal(stored);
    setSystemDark(readSystemDark());
    applyThemePreference(stored);

    if (initialized) return;
    initialized = true;

    if (typeof window.matchMedia === "function") {
        const media = window.matchMedia("(prefers-color-scheme: dark)");
        const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
        media.addEventListener("change", onChange);
    }
}

export function setThemePreference(next: ThemePreference): void {
    setPreferenceSignal(next);
    applyThemePreference(next);
    if (typeof window === "undefined") return;
    try {
        if (next === "system") {
            window.localStorage.removeItem(STORAGE_KEY);
        } else {
            window.localStorage.setItem(STORAGE_KEY, next);
        }
    } catch {
        // Ignore storage errors in private browsing.
    }
}

export function cycleThemePreference(): void {
    const current = preference();
    const next: ThemePreference =
        current === "system" ? "light" : current === "light" ? "dark" : "system";
    setThemePreference(next);
}

export function themePreference(): ThemePreference {
    return preference();
}

export function resolvedTheme(): "light" | "dark" {
    const pref = preference();
    if (pref === "light" || pref === "dark") return pref;
    return systemDark() ? "dark" : "light";
}

if (typeof window !== "undefined") {
    initTheme();
}
