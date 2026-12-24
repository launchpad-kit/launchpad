import {
    createCipheriv,
    createDecipheriv,
    createHash,
    randomBytes,
    X509Certificate,
} from "node:crypto";
import {
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    renameSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import path from "node:path";
import tls from "node:tls";
import type { CertificateBundle } from "./types";

const DEFAULT_RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000;
const ENCRYPTED_MAGIC = Buffer.from("LPTLS1", "ascii");

export function parseCertExpiry(certPem: string): Date {
    const x509 = new X509Certificate(certPem);
    const expiresAt = new Date(x509.validTo);
    if (Number.isNaN(expiresAt.getTime())) {
        throw new Error("Certificate validity date is invalid.");
    }
    return expiresAt;
}

export function assertCertMatchesHostname(certPem: string, hostname: string): void {
    const x509 = new X509Certificate(certPem);
    if (!x509.checkHost(hostname)) {
        throw new Error(`Certificate does not cover hostname ${hostname}.`);
    }
}

export function parseEncryptionKey(raw: Buffer): Buffer {
    const text = raw.toString("utf8").trim();
    if (/^[0-9a-f]{64}$/i.test(text)) {
        return Buffer.from(text, "hex");
    }
    const decoded = Buffer.from(text, "base64");
    if (decoded.length === 32) {
        return decoded;
    }
    if (raw.length === 32) {
        return Buffer.from(raw);
    }
    throw new Error("TLS encryption key must be 32 bytes (64 hex chars or base64).");
}

function encryptKeyPem(keyPem: string, key: Buffer): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update(keyPem, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([ENCRYPTED_MAGIC, iv, tag, ciphertext]);
}

function decryptKeyPem(payload: Buffer, key: Buffer): string {
    const minLength = ENCRYPTED_MAGIC.length + 12 + 16 + 1;
    if (
        payload.length < minLength ||
        !payload.subarray(0, ENCRYPTED_MAGIC.length).equals(ENCRYPTED_MAGIC)
    ) {
        throw new Error("Encrypted TLS key file is malformed.");
    }
    const offset = ENCRYPTED_MAGIC.length;
    const iv = payload.subarray(offset, offset + 12);
    const tag = payload.subarray(offset + 12, offset + 28);
    const ciphertext = payload.subarray(offset + 28);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

interface CachedEntry {
    bundle: CertificateBundle;
    context: tls.SecureContext;
}

export interface CertificateStoreOptions {
    dir?: string | null;
    encryptionKey?: Buffer | null;
    renewBeforeMs?: number;
}

export class CertificateStore {
    #dir: string | null;
    #encryptionKey: Buffer | null;
    #renewBeforeMs: number;
    #cache = new Map<string, CachedEntry>();

    constructor(options: CertificateStoreOptions = {}) {
        this.#dir = options.dir ?? null;
        this.#encryptionKey = options.encryptionKey ?? null;
        this.#renewBeforeMs = options.renewBeforeMs ?? DEFAULT_RENEW_BEFORE_MS;
        if (this.#dir && this.#encryptionKey) {
            mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
            this.#loadExisting();
        }
    }

    #filePrefix(hostname: string): string {
        const hash = createHash("sha256").update(hostname).digest("hex").slice(0, 16);
        const safe = hostname.replace(/[^a-z0-9.-]/g, "_").slice(0, 64);
        return `${safe}-${hash}`;
    }

    #loadExisting(): void {
        if (!this.#dir || !this.#encryptionKey || !existsSync(this.#dir)) return;
        for (const entry of readdirSync(this.#dir)) {
            if (!entry.endsWith(".bundle.json")) continue;
            try {
                const record = JSON.parse(readFileSync(path.join(this.#dir, entry), "utf8")) as {
                    version?: number;
                    hostname?: string;
                    issuer?: string;
                    certPem?: string;
                    encryptedKeyBase64?: string;
                };
                if (
                    record.version !== 1 ||
                    typeof record.hostname !== "string" ||
                    typeof record.certPem !== "string" ||
                    typeof record.encryptedKeyBase64 !== "string"
                ) {
                    continue;
                }
                assertCertMatchesHostname(record.certPem, record.hostname);
                const keyPem = decryptKeyPem(
                    Buffer.from(record.encryptedKeyBase64, "base64"),
                    this.#encryptionKey,
                );
                const expiresAt = parseCertExpiry(record.certPem);
                const context = tls.createSecureContext({ cert: record.certPem, key: keyPem });
                this.#cache.set(record.hostname, {
                    bundle: {
                        certPem: record.certPem,
                        keyPem,
                        expiresAt,
                        ...(record.issuer ? { issuer: record.issuer } : {}),
                    },
                    context,
                });
            } catch {
                // Skip unreadable/corrupt entries so one bad cert never blocks router startup.
            }
        }
    }

    put(hostname: string, bundle: CertificateBundle): tls.SecureContext {
        assertCertMatchesHostname(bundle.certPem, hostname);
        const expiresAt = parseCertExpiry(bundle.certPem);
        const normalized: CertificateBundle = { ...bundle, expiresAt };
        const context = tls.createSecureContext({
            cert: normalized.certPem,
            key: normalized.keyPem,
        });
        this.#cache.set(hostname, { bundle: normalized, context });

        if (this.#dir && this.#encryptionKey) {
            mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
            const prefix = this.#filePrefix(hostname);
            const target = path.join(this.#dir, `${prefix}.bundle.json`);
            const tmp = `${target}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
            const payload = JSON.stringify({
                version: 1,
                hostname,
                expiresAt: normalized.expiresAt.toISOString(),
                ...(normalized.issuer ? { issuer: normalized.issuer } : {}),
                certPem: normalized.certPem,
                encryptedKeyBase64: encryptKeyPem(normalized.keyPem, this.#encryptionKey).toString(
                    "base64",
                ),
            });
            writeFileSync(tmp, payload, { mode: 0o600 });
            renameSync(tmp, target);
        }
        return context;
    }

    delete(hostname: string): void {
        this.#cache.delete(hostname);
        if (this.#dir) {
            const prefix = this.#filePrefix(hostname);
            const file = path.join(this.#dir, `${prefix}.bundle.json`);
            try {
                unlinkSync(file);
            } catch {
                // Ignore missing files.
            }
        }
    }

    getSecureContext(hostname: string): tls.SecureContext | null {
        return this.#cache.get(hostname)?.context ?? null;
    }

    getBundle(hostname: string): CertificateBundle | null {
        return this.#cache.get(hostname)?.bundle ?? null;
    }

    needsRenewal(hostname: string, now = Date.now()): boolean {
        const entry = this.#cache.get(hostname);
        if (!entry) return true;
        return entry.bundle.expiresAt.getTime() - now <= this.#renewBeforeMs;
    }
}
