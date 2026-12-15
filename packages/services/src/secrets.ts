import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const KEY_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const HEX_32_BYTES = /^[0-9a-f]{64}$/i;
const VERSION = "v1";

export interface SecretsKeyring {
    readonly activeKeyId: string;
    readonly keys: ReadonlyMap<string, Buffer>;
}

export class SecretsError extends Error {
    constructor(message: string, options?: { cause?: unknown }) {
        super(message, options);
        this.name = "SecretsError";
    }
}

/**
 * Parses a keyring specification: one or more lines/entries of `<keyId>:<64-hex-chars>`.
 * The first entry is the active encryption key; all entries remain valid for decryption
 * to support zero-downtime key rotation.
 */
export function parseSecretsKeyring(raw: string): SecretsKeyring {
    const lines = raw
        .split(/[\r\n,]+/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"));
    if (lines.length === 0) {
        throw new SecretsError("Secrets keyring is empty.");
    }
    const keys = new Map<string, Buffer>();
    let activeKeyId = "";
    for (const line of lines) {
        const sep = line.indexOf(":");
        if (sep < 1) {
            throw new SecretsError("Secrets key entry must have the form <keyId>:<64-hex>.");
        }
        const keyId = line.slice(0, sep).trim();
        const hex = line.slice(sep + 1).trim();
        if (!KEY_ID_PATTERN.test(keyId) || !HEX_32_BYTES.test(hex)) {
            throw new SecretsError("Invalid secrets key identifier or 256-bit hex key.");
        }
        if (keys.has(keyId)) {
            throw new SecretsError(`Duplicate secrets key identifier: ${keyId}.`);
        }
        keys.set(keyId, Buffer.from(hex, "hex"));
        if (!activeKeyId) activeKeyId = keyId;
    }
    return { activeKeyId, keys };
}

export function loadSecretsKeyring(env: Record<string, string | undefined>): SecretsKeyring | null {
    const file = env.LAUNCHPAD_SECRETS_KEY_FILE?.trim();
    if (file) {
        let content: string;
        try {
            content = readFileSync(file, "utf8");
        } catch (cause) {
            throw new SecretsError("Failed to read LAUNCHPAD_SECRETS_KEY_FILE.", { cause });
        }
        return parseSecretsKeyring(content);
    }
    const inline = env.LAUNCHPAD_SECRETS_KEY?.trim();
    if (inline) return parseSecretsKeyring(inline);
    return null;
}

export function encryptSecret(
    keyring: SecretsKeyring,
    plaintext: string,
    aad: string,
): { keyId: string; ciphertext: string } {
    const key = keyring.keys.get(keyring.activeKeyId);
    if (!key) throw new SecretsError("Active encryption key is missing from keyring.");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
        keyId: keyring.activeKeyId,
        ciphertext: `${VERSION}:${iv.toString("base64url")}:${tag.toString("base64url")}:${encrypted.toString("base64url")}`,
    };
}

export function decryptSecret(
    keyring: SecretsKeyring,
    keyId: string,
    ciphertext: string,
    aad: string,
): string {
    const key = keyring.keys.get(keyId);
    if (!key) throw new SecretsError(`Unknown secrets key id: ${keyId}.`);
    const parts = ciphertext.split(":");
    if (parts.length !== 4 || parts[0] !== VERSION) {
        throw new SecretsError("Malformed secret ciphertext envelope.");
    }
    try {
        const iv = Buffer.from(parts[1]!, "base64url");
        const tag = Buffer.from(parts[2]!, "base64url");
        const data = Buffer.from(parts[3]!, "base64url");
        if (iv.byteLength !== 12 || tag.byteLength !== 16) {
            throw new SecretsError("Invalid IV or authentication tag length.");
        }
        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAAD(Buffer.from(aad, "utf8"));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    } catch (cause) {
        if (cause instanceof SecretsError) throw cause;
        throw new SecretsError("Failed to authenticate or decrypt secret.", { cause });
    }
}
