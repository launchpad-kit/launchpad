import { For } from "solid-js";
import { PRIMARY_MOCK_ACCOUNTS } from "../lib/mock-accounts";

declare const __MOCK_MODE__: boolean | undefined;

export function isMockMode(): boolean {
    return typeof __MOCK_MODE__ === "boolean" && __MOCK_MODE__;
}

export function MockBanner() {
    if (!isMockMode()) {
        return null;
    }

    return (
        <aside class="lp-mock-banner" aria-label="Mock mode notice">
            <div class="lp-mock-banner-inner">
                <div class="lp-mock-banner-head">
                    <span class="lp-mock-badge">MOCK MODE</span>
                    <span>
                        Running as a static SPA with in-browser PGlite PostgreSQL and real services
                        (resets on page reload).
                    </span>
                </div>
                <div class="lp-mock-creds">
                    <For each={PRIMARY_MOCK_ACCOUNTS}>
                        {(account) => (
                            <span class="lp-mock-cred">
                                <strong>
                                    {account.instanceRole === "operator" ? "Operator" : "User"}:
                                </strong>{" "}
                                <code>{account.email}</code> / <code>{account.password}</code>
                            </span>
                        )}
                    </For>
                </div>
            </div>
        </aside>
    );
}
