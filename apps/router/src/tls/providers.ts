import { createHash, createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parseCertExpiry } from "./cert-store";
import type { CertificateBundle, CertificateProvider, ChallengeRegistry } from "./types";

export function createNoneCertificateProvider(): CertificateProvider {
    return {
        name: "none",
        async ensureCertificate(hostname: string): Promise<CertificateBundle> {
            throw new Error(`No automatic certificate provider is configured for ${hostname}.`);
        },
    };
}

export interface WebhookCertificateProviderOptions {
    url: URL;
    token?: string | null;
    caFile?: string | null;
    timeoutMs?: number;
    fetch?: typeof globalThis.fetch;
}

export function createWebhookCertificateProvider(
    options: WebhookCertificateProviderOptions,
): CertificateProvider {
    const send = options.fetch ?? globalThis.fetch;
    const timeoutMs = options.timeoutMs ?? 30_000;
    const ca = options.caFile ? readFileSync(options.caFile, "utf8") : undefined;

    return {
        name: "webhook",
        async ensureCertificate(hostname, { signal, forceRenew }): Promise<CertificateBundle> {
            const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
            const response = await send(options.url, {
                ...(ca ? { tls: { ca, rejectUnauthorized: true as const } } : {}),
                method: "POST",
                redirect: "error",
                headers: {
                    "content-type": "application/json",
                    ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
                },
                body: JSON.stringify({
                    action: "ensure",
                    hostname,
                    forceRenew: forceRenew ?? false,
                }),
                signal: requestSignal,
            });
            if (!response.ok) {
                throw new Error(`Certificate webhook failed with HTTP ${response.status}.`);
            }
            const data = (await response.json()) as {
                certPem?: unknown;
                keyPem?: unknown;
                issuer?: unknown;
            };
            if (typeof data.certPem !== "string" || typeof data.keyPem !== "string") {
                throw new Error("Certificate webhook response must include certPem and keyPem.");
            }
            const expiresAt = parseCertExpiry(data.certPem);
            return {
                certPem: data.certPem,
                keyPem: data.keyPem,
                expiresAt,
                issuer: typeof data.issuer === "string" ? data.issuer : "webhook",
            };
        },
        async revokeCertificate(hostname, signal): Promise<void> {
            const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
            await send(options.url, {
                ...(ca ? { tls: { ca, rejectUnauthorized: true as const } } : {}),
                method: "POST",
                redirect: "error",
                headers: {
                    "content-type": "application/json",
                    ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
                },
                body: JSON.stringify({ action: "revoke", hostname }),
                signal: requestSignal,
            }).catch(() => undefined);
        },
    };
}

// --- Minimal RFC 8555 ACME HTTP-01 client (ES256 account + RSA/ECDSA CSR) ---

function derLength(length: number): Buffer {
    if (length < 0x80) return Buffer.from([length]);
    const bytes: number[] = [];
    let remaining = length;
    while (remaining > 0) {
        bytes.unshift(remaining & 0xff);
        remaining >>= 8;
    }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
    return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSequence(items: Buffer[]): Buffer {
    return derTag(0x30, Buffer.concat(items));
}

function derSet(items: Buffer[]): Buffer {
    return derTag(0x31, Buffer.concat(items));
}

function derOid(bytes: number[]): Buffer {
    return derTag(0x06, Buffer.from(bytes));
}

function derBitString(bytes: Buffer): Buffer {
    return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
}

/** Build a DER-encoded PKCS#10 CSR for a single DNS hostname using an ECDSA P-256 keypair. */
export function buildCsrDer(hostname: string, privateKey: KeyObject, publicKey: KeyObject): Buffer {
    const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer;
    // CN = hostname
    const cnOid = derOid([0x55, 0x04, 0x03]);
    const cnValue = derTag(0x0c, Buffer.from(hostname, "utf8"));
    const subject = derSequence([derSet([derSequence([cnOid, cnValue])])]);
    // extensionRequest (1.2.840.113549.1.9.14) with subjectAltName (2.5.29.17) dNSName
    const extReqOid = derOid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x0e]);
    const sanOid = derOid([0x55, 0x1d, 0x11]);
    const dnsName = derTag(0x82, Buffer.from(hostname, "ascii"));
    const sanValue = derTag(0x04, derSequence([dnsName]));
    const extensions = derSequence([derSequence([sanOid, sanValue])]);
    const attributes = derTag(0xa0, derSequence([extReqOid, derSet([extensions])]));
    // version INTEGER 0
    const version = derTag(0x02, Buffer.from([0x00]));
    const certReqInfo = derSequence([version, subject, spki, attributes]);

    // ecdsa-with-SHA256 (1.2.840.10045.4.3.2)
    const sigAlg = derSequence([derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])]);
    const signer = createSign("sha256");
    signer.update(certReqInfo);
    const signature = signer.sign(privateKey);
    return derSequence([certReqInfo, sigAlg, derBitString(signature)]);
}

function b64url(input: Buffer | string): string {
    return Buffer.from(input).toString("base64url");
}

interface AcmeDirectory {
    newNonce: string;
    newAccount: string;
    newOrder: string;
}

export interface AcmeCertificateProviderOptions {
    directoryUrl: URL;
    email: string;
    caFile?: string | null;
    challenges: ChallengeRegistry;
    pollIntervalMs?: number;
    maxPollAttempts?: number;
    timeoutMs?: number;
    fetch?: typeof globalThis.fetch;
}

export function createAcmeCertificateProvider(
    options: AcmeCertificateProviderOptions,
): CertificateProvider {
    const send = options.fetch ?? globalThis.fetch;
    const ca = options.caFile ? readFileSync(options.caFile, "utf8") : undefined;
    const pollIntervalMs = options.pollIntervalMs ?? 2000;
    const maxPollAttempts = options.maxPollAttempts ?? 30;
    const timeoutMs = options.timeoutMs ?? 120_000;

    // Ephemeral P-256 account keypair for ACME JWS requests.
    const accountKeys = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const accountJwk = accountKeys.publicKey.export({ format: "jwk" }) as {
        kty: string;
        crv: string;
        x: string;
        y: string;
    };
    const canonicalJwk = JSON.stringify({
        crv: accountJwk.crv,
        kty: accountJwk.kty,
        x: accountJwk.x,
        y: accountJwk.y,
    });
    const thumbprint = createHash("sha256").update(canonicalJwk).digest("base64url");

    let directoryCache: AcmeDirectory | null = null;
    let accountUrlCache: string | null = null;
    let cachedNonce: string | null = null;

    const tlsOpts = ca ? { tls: { ca, rejectUnauthorized: true as const } } : {};

    async function getDirectory(signal: AbortSignal): Promise<AcmeDirectory> {
        if (directoryCache) return directoryCache;
        const res = await send(options.directoryUrl, { ...tlsOpts, signal });
        if (!res.ok) throw new Error(`ACME directory fetch failed (${res.status}).`);
        const dir = (await res.json()) as Partial<AcmeDirectory>;
        if (!dir.newNonce || !dir.newAccount || !dir.newOrder) {
            throw new Error("ACME directory response is missing required endpoints.");
        }
        directoryCache = {
            newNonce: dir.newNonce,
            newAccount: dir.newAccount,
            newOrder: dir.newOrder,
        };
        return directoryCache;
    }

    async function getNonce(dir: AcmeDirectory, signal: AbortSignal): Promise<string> {
        if (cachedNonce) {
            const nonce = cachedNonce;
            cachedNonce = null;
            return nonce;
        }
        const res = await send(dir.newNonce, { ...tlsOpts, method: "HEAD", signal });
        const nonce = res.headers.get("replay-nonce");
        if (!nonce) throw new Error("ACME server did not return a replay-nonce.");
        return nonce;
    }

    async function signedPost(
        url: string,
        payload: unknown | null,
        dir: AcmeDirectory,
        signal: AbortSignal,
        useJwk = false,
    ): Promise<Response> {
        const nonce = await getNonce(dir, signal);
        const protectedHeader = useJwk
            ? {
                  alg: "ES256",
                  jwk: {
                      kty: accountJwk.kty,
                      crv: accountJwk.crv,
                      x: accountJwk.x,
                      y: accountJwk.y,
                  },
                  nonce,
                  url,
              }
            : { alg: "ES256", kid: accountUrlCache!, nonce, url };
        const protectedB64 = b64url(JSON.stringify(protectedHeader));
        const payloadB64 = payload === null ? "" : b64url(JSON.stringify(payload));
        const signingInput = `${protectedB64}.${payloadB64}`;
        const signer = createSign("sha256");
        signer.update(signingInput);
        const sig = signer.sign({ key: accountKeys.privateKey, dsaEncoding: "ieee-p1363" });
        const body = JSON.stringify({
            protected: protectedB64,
            payload: payloadB64,
            signature: b64url(sig),
        });
        const res = await send(url, {
            ...tlsOpts,
            method: "POST",
            headers: { "content-type": "application/jose+json" },
            body,
            signal,
        });
        const nextNonce = res.headers.get("replay-nonce");
        if (nextNonce) cachedNonce = nextNonce;
        return res;
    }

    async function ensureAccount(dir: AcmeDirectory, signal: AbortSignal): Promise<string> {
        if (accountUrlCache) return accountUrlCache;
        const res = await signedPost(
            dir.newAccount,
            { termsOfServiceAgreed: true, contact: [`mailto:${options.email}`] },
            dir,
            signal,
            true,
        );
        if (!res.ok) throw new Error(`ACME account registration failed (${res.status}).`);
        const location = res.headers.get("location");
        if (!location) throw new Error("ACME newAccount did not return a Location header.");
        accountUrlCache = location;
        return location;
    }

    return {
        name: "acme",
        async ensureCertificate(hostname, { signal: callerSignal }): Promise<CertificateBundle> {
            const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)]);
            const dir = await getDirectory(signal);
            await ensureAccount(dir, signal);

            const orderRes = await signedPost(
                dir.newOrder,
                { identifiers: [{ type: "dns", value: hostname }] },
                dir,
                signal,
            );
            if (!orderRes.ok) throw new Error(`ACME newOrder failed (${orderRes.status}).`);
            const orderUrl = orderRes.headers.get("location");
            const order = (await orderRes.json()) as {
                authorizations: string[];
                finalize: string;
                status?: string;
                certificate?: string;
            };

            const registeredTokens: string[] = [];
            try {
                for (const authzUrl of order.authorizations) {
                    const authzRes = await signedPost(authzUrl, null, dir, signal);
                    if (!authzRes.ok)
                        throw new Error(`ACME authorization fetch failed (${authzRes.status}).`);
                    const authz = (await authzRes.json()) as {
                        status: string;
                        challenges: Array<{
                            type: string;
                            url: string;
                            token: string;
                            status: string;
                        }>;
                    };
                    if (authz.status === "valid") continue;
                    const http01 = authz.challenges.find((c) => c.type === "http-01");
                    if (!http01) throw new Error("ACME server did not offer an http-01 challenge.");
                    options.challenges.set(hostname, http01.token, `${http01.token}.${thumbprint}`);
                    registeredTokens.push(http01.token);

                    const triggerRes = await signedPost(http01.url, {}, dir, signal);
                    if (!triggerRes.ok) {
                        throw new Error(`ACME challenge trigger failed (${triggerRes.status}).`);
                    }

                    // Poll authorization until valid or invalid.
                    let valid = false;
                    for (let i = 0; i < maxPollAttempts; i++) {
                        await delay(pollIntervalMs, undefined, { signal });
                        const pollRes = await signedPost(authzUrl, null, dir, signal);
                        if (!pollRes.ok)
                            throw new Error(`ACME authz poll failed (${pollRes.status}).`);
                        const polled = (await pollRes.json()) as { status: string };
                        if (polled.status === "valid") {
                            valid = true;
                            break;
                        }
                        if (polled.status === "invalid") {
                            throw new Error(`ACME HTTP-01 challenge failed for ${hostname}.`);
                        }
                    }
                    if (!valid)
                        throw new Error(`ACME HTTP-01 challenge timed out for ${hostname}.`);
                }

                // Generate leaf keypair + PKCS#10 CSR and finalize order.
                const leafKeys = generateKeyPairSync("ec", { namedCurve: "P-256" });
                const csrDer = buildCsrDer(hostname, leafKeys.privateKey, leafKeys.publicKey);
                const finRes = await signedPost(
                    order.finalize,
                    { csr: b64url(csrDer) },
                    dir,
                    signal,
                );
                if (!finRes.ok) throw new Error(`ACME finalize failed (${finRes.status}).`);
                let finalized = (await finRes.json()) as { status: string; certificate?: string };
                if (!finalized.certificate && orderUrl) {
                    for (let i = 0; i < maxPollAttempts; i++) {
                        if (finalized.status === "valid" && finalized.certificate) break;
                        if (finalized.status === "invalid") {
                            throw new Error(`ACME order failed for ${hostname}.`);
                        }
                        await delay(pollIntervalMs, undefined, { signal });
                        const pollRes = await signedPost(orderUrl, null, dir, signal);
                        if (!pollRes.ok)
                            throw new Error(`ACME order poll failed (${pollRes.status}).`);
                        finalized = (await pollRes.json()) as {
                            status: string;
                            certificate?: string;
                        };
                    }
                }
                if (!finalized.certificate) {
                    throw new Error(`ACME order did not yield a certificate URL for ${hostname}.`);
                }

                const certRes = await signedPost(finalized.certificate, null, dir, signal);
                if (!certRes.ok)
                    throw new Error(`ACME certificate download failed (${certRes.status}).`);
                const certPem = await certRes.text();
                const keyPem = leafKeys.privateKey.export({
                    format: "pem",
                    type: "pkcs8",
                }) as string;
                const expiresAt = parseCertExpiry(certPem);
                return { certPem, keyPem, expiresAt, issuer: "acme" };
            } finally {
                for (const token of registeredTokens) {
                    options.challenges.delete(hostname, token);
                }
            }
        },
    };
}
