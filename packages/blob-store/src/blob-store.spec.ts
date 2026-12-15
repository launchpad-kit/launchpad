import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
    BlobStoreError,
    contentTypeForPath,
    createFsBlobStore,
    createS3BlobStore,
    normalizeBlobKey,
    normalizeBlobPrefix,
    parseBlobStoreConfig,
} from "./index";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lp-blob-store-"));
    tempDirs.push(dir);
    return dir;
}

afterEach(async () => {
    while (tempDirs.length > 0) {
        await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
});

describe("blob key and prefix validation", () => {
    it("accepts clean keys and prefixes and rejects traversal", () => {
        expect(normalizeBlobKey("sites/abc123/index.html")).toBe("sites/abc123/index.html");
        expect(normalizeBlobPrefix("sites/abc123/")).toBe("sites/abc123/");
        for (const bad of [
            "",
            "/leading",
            "trailing/",
            "a//b",
            "a/../b",
            "a/./b",
            "a\\b",
            "a\0b",
        ]) {
            expect(() => normalizeBlobKey(bad), bad).toThrow(BlobStoreError);
        }
        for (const bad of ["", "no-slash", "/leading/", "a/../", "a\\b/"]) {
            expect(() => normalizeBlobPrefix(bad), bad).toThrow(BlobStoreError);
        }
    });

    it("resolves common web MIME types", () => {
        expect(contentTypeForPath("index.html")).toBe("text/html; charset=utf-8");
        expect(contentTypeForPath("assets/app.JS")).toBe("text/javascript; charset=utf-8");
        expect(contentTypeForPath("logo.svg")).toBe("image/svg+xml");
        expect(contentTypeForPath("README")).toBe("application/octet-stream");
    });
});

describe("createFsBlobStore", () => {
    it("puts, heads, streams, checks prefix, and deletes prefixes", async () => {
        const root = await makeTempDir();
        const store = createFsBlobStore(root);

        const put = await store.put(
            "sites/dep1/index.html",
            new TextEncoder().encode("<h1>Hi</h1>"),
        );
        expect(put.size).toBe(11);
        expect(put.etag).toMatch(/^"[0-9a-f]{64}"$/);

        const head = await store.head("sites/dep1/index.html");
        expect(head?.size).toBe(11);
        expect(head?.contentType).toBe("text/html; charset=utf-8");

        const obj = await store.get("sites/dep1/index.html");
        expect(obj).not.toBeNull();
        expect(await new Response(obj!.body).text()).toBe("<h1>Hi</h1>");

        expect(await store.hasPrefix("sites/dep1/")).toBe(true);
        expect(await store.hasPrefix("sites/dep2/")).toBe(false);

        await store.deletePrefix("sites/dep1/");
        expect(await store.head("sites/dep1/index.html")).toBeNull();
        expect(await store.hasPrefix("sites/dep1/")).toBe(false);
    });

    it("refuses symlinks inside the blob root", async () => {
        const root = await makeTempDir();
        const outside = path.join(root, "..", `outside-${Date.now()}.txt`);
        await fs.writeFile(outside, "secret");
        await fs.mkdir(path.join(root, "sites", "dep1"), { recursive: true });
        await fs.symlink(outside, path.join(root, "sites", "dep1", "leak.txt"));
        const store = createFsBlobStore(root);
        try {
            await expect(store.get("sites/dep1/leak.txt")).rejects.toThrow(BlobStoreError);
            await expect(store.head("sites/dep1/leak.txt")).rejects.toThrow(BlobStoreError);
        } finally {
            await fs.rm(outside, { force: true });
        }
    });
});

describe("createS3BlobStore (SigV4 + RustFS compatible)", () => {
    it("signs requests and supports put, head, get, hasPrefix, and deletePrefix", async () => {
        const objects = new Map<string, { body: Uint8Array; contentType: string; etag: string }>();
        const authHeaders: string[] = [];

        const fakeFetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
            const url = new URL(input.toString());
            const method = init?.method ?? "GET";
            const headers = new Headers(init?.headers);
            const auth = headers.get("authorization") ?? "";
            authHeaders.push(auth);
            expect(auth).toContain(
                "AWS4-HMAC-SHA256 Credential=rustfsadmin/20261215/us-east-1/s3/aws4_request",
            );

            const parts = url.pathname.replace(/^\/+/, "").split("/");
            expect(parts[0]).toBe("launchpad");
            const key = parts.slice(1).map(decodeURIComponent).join("/");

            if (method === "PUT") {
                const body = new Uint8Array(await new Response(init?.body).arrayBuffer());
                const etag = `"etag-${body.byteLength}"`;
                objects.set(key, {
                    body,
                    contentType: headers.get("content-type") ?? "application/octet-stream",
                    etag,
                });
                return new Response(null, { status: 200, headers: { etag } });
            }
            if (method === "HEAD") {
                const found = objects.get(key);
                if (!found) return new Response(null, { status: 404 });
                return new Response(null, {
                    status: 200,
                    headers: {
                        "content-length": String(found.body.byteLength),
                        "content-type": found.contentType,
                        etag: found.etag,
                    },
                });
            }
            if (method === "GET" && url.searchParams.get("list-type") === "2") {
                const prefix = url.searchParams.get("prefix") ?? "";
                const maxKeys = Number(url.searchParams.get("max-keys") ?? "1000");
                const matching = [...objects.keys()]
                    .filter((k) => k.startsWith(prefix))
                    .slice(0, maxKeys);
                const xml = `<ListBucketResult>${matching.map((k) => `<Contents><Key>${k}</Key></Contents>`).join("")}</ListBucketResult>`;
                return new Response(xml, {
                    status: 200,
                    headers: { "content-type": "application/xml" },
                });
            }
            if (method === "GET") {
                const found = objects.get(key);
                if (!found) return new Response(null, { status: 404 });
                return new Response(new Uint8Array(found.body), {
                    status: 200,
                    headers: {
                        "content-length": String(found.body.byteLength),
                        "content-type": found.contentType,
                        etag: found.etag,
                    },
                });
            }
            if (method === "DELETE") {
                objects.delete(key);
                return new Response(null, { status: 204 });
            }
            return new Response(null, { status: 405 });
        }) as typeof globalThis.fetch;

        const store = createS3BlobStore({
            endpoint: "http://rustfs:9000",
            bucket: "launchpad",
            region: "us-east-1",
            accessKeyId: "rustfsadmin",
            secretAccessKey: "rustfsadmin",
            forcePathStyle: true,
            fetch: fakeFetch,
            now: () => new Date("2026-12-15T12:00:00.000Z"),
        });

        await store.put("sites/dep1/index.html", new TextEncoder().encode("<p>ok</p>"));
        expect(await store.hasPrefix("sites/dep1/")).toBe(true);
        const head = await store.head("sites/dep1/index.html");
        expect(head?.size).toBe(9);
        const got = await store.get("sites/dep1/index.html");
        expect(await new Response(got!.body).text()).toBe("<p>ok</p>");
        await store.deletePrefix("sites/dep1/");
        expect(await store.hasPrefix("sites/dep1/")).toBe(false);
        expect(authHeaders.length).toBeGreaterThanOrEqual(6);
    });
});

describe("parseBlobStoreConfig", () => {
    it("defaults to fs under LAUNCHPAD_DATA_DIR/blobs", () => {
        const cfg = parseBlobStoreConfig({ LAUNCHPAD_DATA_DIR: "/data" });
        expect(cfg).toEqual({ kind: "fs", rootDir: "/data/blobs" });
    });

    it("parses s3 settings", () => {
        const cfg = parseBlobStoreConfig({
            LAUNCHPAD_BLOB_STORE: "s3",
            LAUNCHPAD_S3_ENDPOINT: "http://rustfs:9000",
            LAUNCHPAD_S3_BUCKET: "launchpad",
            LAUNCHPAD_S3_ACCESS_KEY_ID: "key",
            LAUNCHPAD_S3_SECRET_ACCESS_KEY: "secret",
        });
        expect(cfg).toEqual({
            kind: "s3",
            endpoint: "http://rustfs:9000",
            bucket: "launchpad",
            region: "us-east-1",
            accessKeyId: "key",
            secretAccessKey: "secret",
            forcePathStyle: true,
        });
    });
});
