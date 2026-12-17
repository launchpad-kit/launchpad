// Parses a relative `Link: <path?limit=...&cursor=...>; rel="next"` header
// emitted by paginated controller API routes. Returns the relative path under
// `/api/v1` (or null when no next link is present).
export function parseNextLink(header: string | null): string | null {
    if (!header) return null;
    for (const part of header.split(",")) {
        const match = /^\s*<([^>]+)>\s*;\s*rel="next"\s*$/i.exec(part);
        if (!match) continue;
        const href = match[1]!;
        if (href.startsWith("/api/v1/")) {
            return href.slice("/api/v1".length);
        }
        return href;
    }
    return null;
}

export function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"] as const;
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
