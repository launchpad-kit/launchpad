// Only same-site paths are honoured after sign-in. The value is resolved the way a
// browser would (backslashes and stripped tabs included) and must stay on this
// origin, so `/\evil.com`, `/%09/evil.com` or `//evil.com` cannot leave the site.
export function safeNext(value: unknown): string | undefined {
    if (typeof value !== "string" || !value.startsWith("/")) {
        return undefined;
    }
    try {
        const resolved = new URL(value, "http://launchpad.invalid");
        if (resolved.origin !== "http://launchpad.invalid") {
            return undefined;
        }
        // `/a/..//evil.com` normalizes to `//evil.com`, a protocol-relative reference.
        if (resolved.pathname.startsWith("//")) {
            return undefined;
        }
        return resolved.pathname + resolved.search + resolved.hash;
    } catch {
        return undefined;
    }
}

export function nextDestination(next?: string): {
    to: string;
    search?: Record<string, string | string[]>;
    hash?: string;
} {
    if (!next) return { to: "/" };
    const parsed = new URL(next, "http://launchpad.invalid");
    const search: Record<string, string | string[]> = {};
    for (const [key, value] of parsed.searchParams.entries()) {
        const existing = search[key];
        if (existing === undefined) {
            search[key] = value;
        } else if (Array.isArray(existing)) {
            existing.push(value);
        } else {
            search[key] = [existing, value];
        }
    }
    return {
        to: parsed.pathname,
        ...(parsed.searchParams.size > 0 ? { search } : {}),
        ...(parsed.hash ? { hash: parsed.hash.slice(1) } : {}),
    };
}
