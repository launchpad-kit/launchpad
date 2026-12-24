import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import {
    createDataHandler,
    initializeRouterState,
    openRouterState,
} from "@launchpad-kit/alias-router";
import { createTlsAskHandler } from "./tls/ask-handler";
import { CertificateStore, parseCertExpiry, parseEncryptionKey } from "./tls/cert-store";
import { startTlsDataServer } from "./tls/https-server";
import { TlsManager } from "./tls/manager";
import { buildCsrDer, createWebhookCertificateProvider } from "./tls/providers";
import { createChallengeRegistry } from "./tls/types";
import { generateKeyPairSync } from "node:crypto";

const temps: string[] = [];

function makeTempDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "launchpad-tls-spec-"));
    temps.push(dir);
    return dir;
}

function generateSelfSignedCert(dir: string, cn: string): { certPem: string; keyPem: string } {
    const keyPath = path.join(dir, `${cn}.key`);
    const certPath = path.join(dir, `${cn}.crt`);
    execFileSync(
        "openssl",
        [
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-keyout",
            keyPath,
            "-out",
            certPath,
            "-days",
            "90",
            "-nodes",
            "-subj",
            `/CN=${cn}`,
            "-addext",
            `subjectAltName=DNS:${cn}`,
        ],
        { stdio: "ignore" },
    );
    return {
        certPem: readFileSync(certPath, "utf8"),
        keyPem: readFileSync(keyPath, "utf8"),
    };
}

function makeRouterStore(dir: string) {
    const stateFile = path.join(dir, "router.sqlite");
    const instanceId = randomUUID();
    const appsDomain = "sites.example.net";
    const epoch = randomUUID();
    const token = randomBytes(32).toString("hex");
    initializeRouterState(stateFile, { instanceId, appsDomain }, { epoch, token });
    const store = openRouterState(stateFile, { instanceId, appsDomain });
    const writer = store.authenticate({ instanceId, epoch, token });
    const dep = store.registerDeployment(writer, {
        deploymentId: randomUUID(),
        hostname: "dep-1.sites.example.net",
    });
    return { store, writer, dep, appsDomain };
}

afterEach(() => {
    while (temps.length > 0) {
        const dir = temps.pop()!;
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("CertificateStore", () => {
    it("encrypts private keys at rest and reloads valid SecureContexts", () => {
        const dir = makeTempDir();
        const certDir = path.join(dir, "certs");
        const keyHex = randomBytes(32).toString("hex");
        const key = parseEncryptionKey(Buffer.from(keyHex, "utf8"));
        const { certPem, keyPem } = generateSelfSignedCert(dir, "app.customer.org");

        const store = new CertificateStore({ dir: certDir, encryptionKey: key });
        store.put("app.customer.org", {
            certPem,
            keyPem,
            expiresAt: parseCertExpiry(certPem),
            issuer: "test",
        });
        expect(store.getSecureContext("app.customer.org")).not.toBeNull();
        expect(store.needsRenewal("app.customer.org")).toBe(false);

        // Reload in a fresh store instance.
        const reloaded = new CertificateStore({ dir: certDir, encryptionKey: key });
        expect(reloaded.getSecureContext("app.customer.org")).not.toBeNull();
        expect(reloaded.getBundle("app.customer.org")?.keyPem).toBe(keyPem);

        // Delete removes both cache and disk entries.
        reloaded.delete("app.customer.org");
        expect(reloaded.getSecureContext("app.customer.org")).toBeNull();
    });
});

describe("createTlsAskHandler", () => {
    it("returns 200 for active custom domains and appsDomain hosts, and 404 otherwise", () => {
        const dir = makeTempDir();
        const { store, writer, dep, appsDomain } = makeRouterStore(dir);
        try {
            const aliasId = randomUUID();
            store.replaceRoute(writer, {
                aliasId,
                hostname: "shop.customer.org",
                operationId: randomUUID(),
                generation: "1",
                targetDeploymentId: dep.deploymentId,
                kind: "custom_domain",
            });
            const ask = createTlsAskHandler(store, appsDomain);

            expect(
                ask(new Request("http://127.0.0.1/_tls/ask?domain=shop.customer.org")).status,
            ).toBe(200);
            expect(
                ask(new Request("http://127.0.0.1/_tls/ask?domain=demo.sites.example.net")).status,
            ).toBe(200);
            expect(
                ask(new Request("http://127.0.0.1/_tls/ask?domain=unknown.customer.org")).status,
            ).toBe(404);
            expect(ask(new Request("http://127.0.0.1/_tls/ask?domain=invalid..host")).status).toBe(
                404,
            );
            expect(
                ask(
                    new Request("http://127.0.0.1/_tls/ask?domain=shop.customer.org", {
                        method: "POST",
                    }),
                ).status,
            ).toBe(405);

            // After withdrawal, /_tls/ask rejects the domain.
            store.replaceRoute(writer, {
                aliasId,
                hostname: "shop.customer.org",
                operationId: randomUUID(),
                generation: "2",
                targetDeploymentId: null,
                kind: "custom_domain",
            });
            expect(
                ask(new Request("http://127.0.0.1/_tls/ask?domain=shop.customer.org")).status,
            ).toBe(404);
        } finally {
            store.close();
        }
    });
});

describe("ACME HTTP-01 challenge and CSR/Webhook providers", () => {
    it("serves active HTTP-01 challenge tokens from the data handler", async () => {
        const dir = makeTempDir();
        const { store } = makeRouterStore(dir);
        try {
            const challenges = createChallengeRegistry();
            const token = "AbCdEfGhIjKlMnOpQrStUvWx";
            challenges.set("customer.org", token, `${token}.thumbprint123`);
            const handler = createDataHandler(store, {
                acmeChallengeToken: (h, t) => challenges.get(h, t),
            });

            const res = await handler(
                new Request(`http://customer.org/.well-known/acme-challenge/${token}`, {
                    headers: { host: "customer.org" },
                }),
            );
            expect(res.status).toBe(200);
            expect(await res.text()).toBe(`${token}.thumbprint123`);

            // Same token requested on a different hostname must not match.
            const wrongHost = await handler(
                new Request(`http://other.org/.well-known/acme-challenge/${token}`, {
                    headers: { host: "other.org" },
                }),
            );
            expect(wrongHost.status).toBe(404);

            const miss = await handler(
                new Request("http://customer.org/.well-known/acme-challenge/UnknownToken12345678", {
                    headers: { host: "customer.org" },
                }),
            );
            expect(miss.status).toBe(404);
        } finally {
            store.close();
        }
    });

    it("builds a valid DER PKCS#10 CSR and fetches certificates via webhook provider", async () => {
        const dir = makeTempDir();
        const { certPem, keyPem } = generateSelfSignedCert(dir, "api.customer.org");
        const leaf = generateKeyPairSync("ec", { namedCurve: "P-256" });
        const csr = buildCsrDer("api.customer.org", leaf.privateKey, leaf.publicKey);
        expect(csr[0]).toBe(0x30); // ASN.1 SEQUENCE
        expect(csr.toString("ascii")).toContain("api.customer.org");

        const webhook = createWebhookCertificateProvider({
            url: new URL("https://issuer.internal/cert"),
            token: "secret-token",
            fetch: (async (_url, init) => {
                const headers = init?.headers as Record<string, string> | undefined;
                expect(headers?.authorization).toBe("Bearer secret-token");
                return new Response(JSON.stringify({ certPem, keyPem, issuer: "custom-ca" }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                });
            }) as typeof globalThis.fetch,
        });
        const bundle = await webhook.ensureCertificate("api.customer.org", {
            signal: AbortSignal.timeout(5000),
        });
        expect(bundle.issuer).toBe("custom-ca");
        expect(bundle.certPem).toBe(certPem);
    });
});

describe("Internal TLS termination with dynamic SNICallback", () => {
    it("selects per-domain leaf certificates via SNI over loopback TLS", async () => {
        const dir = makeTempDir();
        const { store, writer, dep, appsDomain } = makeRouterStore(dir);
        const defaultCert = generateSelfSignedCert(dir, "default.local");
        const alphaCert = generateSelfSignedCert(dir, "alpha.customer.org");
        const betaCert = generateSelfSignedCert(dir, "beta.customer.org");

        store.replaceRoute(writer, {
            aliasId: randomUUID(),
            hostname: "alpha.customer.org",
            operationId: randomUUID(),
            generation: "1",
            targetDeploymentId: dep.deploymentId,
            kind: "custom_domain",
        });
        store.replaceRoute(writer, {
            aliasId: randomUUID(),
            hostname: "beta.customer.org",
            operationId: randomUUID(),
            generation: "1",
            targetDeploymentId: dep.deploymentId,
            kind: "custom_domain",
        });

        const certStore = new CertificateStore();
        certStore.put("alpha.customer.org", {
            ...alphaCert,
            expiresAt: parseCertExpiry(alphaCert.certPem),
        });
        certStore.put("beta.customer.org", {
            ...betaCert,
            expiresAt: parseCertExpiry(betaCert.certPem),
        });
        const manager = new TlsManager({
            store,
            appsDomain,
            certStore,
            provider: {
                name: "none",
                ensureCertificate: async () => {
                    throw new Error("unused");
                },
            },
            defaultContext: tls.createSecureContext({
                cert: defaultCert.certPem,
                key: defaultCert.keyPem,
            }),
        });

        const server = await startTlsDataServer({
            host: "127.0.0.1",
            port: 0,
            cert: defaultCert.certPem,
            key: defaultCert.keyPem,
            sniCallback: manager.sniCallback,
            handler: async (req) => new Response(`hello ${new URL(req.url).hostname}`),
        });

        const probeSni = (servername: string) =>
            new Promise<string>((resolve, reject) => {
                const socket = tls.connect(
                    {
                        host: "127.0.0.1",
                        port: server.port,
                        servername,
                        rejectUnauthorized: false,
                    },
                    () => {
                        const peer = socket.getPeerCertificate();
                        socket.end();
                        const cn = peer.subject?.CN;
                        resolve(Array.isArray(cn) ? (cn[0] ?? "") : (cn ?? ""));
                    },
                );
                socket.once("error", reject);
            });

        try {
            expect(await probeSni("alpha.customer.org")).toBe("alpha.customer.org");
            expect(await probeSni("beta.customer.org")).toBe("beta.customer.org");
            expect(await probeSni("unknown.customer.org")).toBe("default.local");
        } finally {
            manager.stop();
            await server.close();
            store.close();
        }
    });
});
