// Runtime-agnostic Web Crypto helpers shared across Node, Bun, and browser builds.

const encoder = new TextEncoder();

export async function sha256Hex(value: string | Uint8Array): Promise<string> {
    const bytes = typeof value === "string" ? encoder.encode(value) : value;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await crypto.subtle.digest("SHA-256", copy);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
        "",
    );
}

export function randomBytes(length: number): Uint8Array {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return bytes;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
    let binary = "";
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function randomBase64Url(byteLength: number): string {
    return bytesToBase64Url(randomBytes(byteLength));
}

export function randomHex(byteLength: number): string {
    return Array.from(randomBytes(byteLength), (byte) => byte.toString(16).padStart(2, "0")).join(
        "",
    );
}

export function randomUuid(): string {
    return crypto.randomUUID();
}

// Unbiased integer in [0, max) using rejection sampling over 32-bit Web Crypto values.
export function randomInt(max: number): number {
    if (!Number.isSafeInteger(max) || max < 1 || max > 0x1_0000_0000) {
        throw new RangeError(`randomInt max must be a positive uint32, got ${max}`);
    }
    const limit = Math.floor(0x1_0000_0000 / max) * max;
    const buf = new Uint32Array(1);
    for (;;) {
        crypto.getRandomValues(buf);
        const value = buf[0]!;
        if (value < limit) {
            return value % max;
        }
    }
}
