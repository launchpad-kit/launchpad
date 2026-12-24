import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
    createDataHandler,
    initializeRouterState,
    openRouterState,
} from "@launchpad-kit/alias-router";
import { createTlsAskHandler } from "./tls/ask-handler";
import { CertificateStore, parseEncryptionKey } from "./tls/cert-store";
import { TlsManager } from "./tls/manager";
import { buildCsrDer } from "./tls/providers";
import { createChallengeRegistry } from "./tls/types";

const temps: string[] = [];

function makeTempDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "launchpad-tls-spec-"));
    temps.push(dir);
    return dir;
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

describe("parseEncryptionKey", () => {
    it("accepts 64-char hex and 32-byte base64 keys and rejects invalid lengths", () => {
        const hex = randomBytes(32).toString("hex");
        expect(parseEncryptionKey(Buffer.from(hex, "utf8")).length).toBe(32);
        const b64 = randomBytes(32).toString("base64");
        expect(parseEncryptionKey(Buffer.from(b64, "utf8")).length).toBe(32);
        expect(() => parseEncryptionKey(Buffer.from("short", "utf8"))).toThrow(/32 bytes/);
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

describe("ACME HTTP-01 challenge and CSR", () => {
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

    it("builds a valid DER PKCS#10 CSR", () => {
        const leaf = generateKeyPairSync("ec", { namedCurve: "P-256" });
        const csr = buildCsrDer("api.customer.org", leaf.privateKey, leaf.publicKey);
        expect(csr[0]).toBe(0x30); // ASN.1 SEQUENCE
        expect(csr.toString("ascii")).toContain("api.customer.org");
    });
});

describe("TlsManager failure backoff", () => {
    it("backs off per hostname after failed issuance attempts", async () => {
        const dir = makeTempDir();
        const { store, writer, dep, appsDomain } = makeRouterStore(dir);
        try {
            store.replaceRoute(writer, {
                aliasId: randomUUID(),
                hostname: "retry.customer.org",
                operationId: randomUUID(),
                generation: "1",
                targetDeploymentId: dep.deploymentId,
                kind: "custom_domain",
            });
            let nowMs = 1_000_000;
            let attempts = 0;
            const manager = new TlsManager({
                store,
                appsDomain,
                certStore: new CertificateStore(),
                backoffBaseMs: 30_000,
                now: () => nowMs,
                provider: {
                    name: "webhook",
                    ensureCertificate: async () => {
                        attempts += 1;
                        throw new Error("issuer unavailable");
                    },
                },
            });

            // First reconcile attempts issuance and fails -> backed off for 30s.
            await manager.reconcile();
            expect(attempts).toBe(1);

            // Within the backoff window, neither reconcile nor SNI retries.
            await manager.reconcile();
            manager.sniCallback("retry.customer.org", () => undefined);
            expect(attempts).toBe(1);

            // Once the backoff window elapses, reconcile retries.
            nowMs += 30_000;
            await manager.reconcile();
            expect(attempts).toBe(2);
            manager.stop();
        } finally {
            store.close();
        }
    });
});
