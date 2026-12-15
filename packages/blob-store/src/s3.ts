import { createHash, createHmac } from "node:crypto";
import { contentTypeForPath } from "./mime";
import {
    BlobStoreError,
    normalizeBlobKey,
    normalizeBlobPrefix,
    type BlobHead,
    type BlobObject,
    type BlobPutOptions,
    type BlobPutResult,
    type BlobStore,
} from "./types";

export interface S3BlobStoreOptions {
    endpoint: string;
    bucket: string;
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
    forcePathStyle?: boolean;
    fetch?: typeof globalThis.fetch;
    now?: () => Date;
}

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function sha256Hex(data: Uint8Array | string): string {
    return createHash("sha256").update(data).digest("hex");
}

function hmac(key: Uint8Array | string, data: string): Buffer {
    return createHmac("sha256", key).update(data).digest();
}

function encodeRfc3986(value: string): string {
    return encodeURIComponent(value).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
}

function encodeS3Path(segments: string[]): string {
    return `/${segments.map(encodeRfc3986).join("/")}`;
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
    const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
    return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function signingKey(secretAccessKey: string, dateStamp: string, region: string): Buffer {
    const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, "s3");
    return hmac(kService, "aws4_request");
}

async function collectBytes(body: Uint8Array | ReadableStream<Uint8Array>): Promise<Uint8Array> {
    if (body instanceof Uint8Array) return body;
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const next = await reader.read();
            if (next.done) break;
            chunks.push(next.value);
            total += next.value.byteLength;
        }
    } finally {
        reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return merged;
}

function decodeXmlEntities(text: string): string {
    return text
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'");
}

function parseListObjectsXml(xml: string): {
    keys: string[];
    nextContinuationToken: string | null;
} {
    const keys: string[] = [];
    for (const match of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) {
        if (match[1]) keys.push(decodeXmlEntities(match[1]));
    }
    const tokenMatch = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml);
    return {
        keys,
        nextContinuationToken: tokenMatch?.[1] ? decodeXmlEntities(tokenMatch[1]) : null,
    };
}

/**
 * Minimal S3-compatible BlobStore using AWS Signature Version 4 over fetch.
 * Compatible with RustFS (recommended self-hosted default), SeaweedFS, Garage, R2, and AWS S3.
 */
export function createS3BlobStore(options: S3BlobStoreOptions): BlobStore {
    const endpoint = new URL(options.endpoint);
    if (!["http:", "https:"].includes(endpoint.protocol)) {
        throw new Error("S3 endpoint must be an http or https URL.");
    }
    const forcePathStyle = options.forcePathStyle ?? true;
    const send = options.fetch ?? globalThis.fetch;
    const clock = options.now ?? (() => new Date());

    function buildUrl(
        key?: string,
        query?: Record<string, string>,
    ): {
        url: URL;
        canonicalUri: string;
        canonicalQuery: string;
        host: string;
    } {
        const base = new URL(endpoint.toString());
        const keySegments = key ? key.split("/") : [];
        let canonicalUri: string;
        if (forcePathStyle) {
            canonicalUri = encodeS3Path([options.bucket, ...keySegments]);
        } else {
            base.hostname = `${options.bucket}.${base.hostname}`;
            canonicalUri = keySegments.length > 0 ? encodeS3Path(keySegments) : "/";
        }
        base.pathname = canonicalUri;
        const sortedEntries = Object.entries(query ?? {}).sort(([a], [b]) => a.localeCompare(b));
        const canonicalQuery = sortedEntries
            .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
            .join("&");
        base.search = canonicalQuery ? `?${canonicalQuery}` : "";
        return { url: base, canonicalUri, canonicalQuery, host: base.host };
    }

    async function signedFetch(
        method: "GET" | "HEAD" | "PUT" | "DELETE",
        target: { key?: string; query?: Record<string, string> },
        opts: {
            body?: Uint8Array;
            contentType?: string;
            signal?: AbortSignal;
        } = {},
    ): Promise<Response> {
        const { url, canonicalUri, canonicalQuery, host } = buildUrl(target.key, target.query);
        const { amzDate, dateStamp } = formatAmzDate(clock());
        const payloadHash = opts.body ? sha256Hex(opts.body) : EMPTY_SHA256;
        const headers: Record<string, string> = {
            host,
            "x-amz-content-sha256": payloadHash,
            "x-amz-date": amzDate,
        };
        if (opts.contentType) headers["content-type"] = opts.contentType;
        const signedHeaderNames = Object.keys(headers).sort();
        const canonicalHeaders = signedHeaderNames.map((k) => `${k}:${headers[k]}\n`).join("");
        const signedHeaders = signedHeaderNames.join(";");
        const canonicalRequest = [
            method,
            canonicalUri,
            canonicalQuery,
            canonicalHeaders,
            signedHeaders,
            payloadHash,
        ].join("\n");
        const credentialScope = `${dateStamp}/${options.region}/s3/aws4_request`;
        const stringToSign = [
            "AWS4-HMAC-SHA256",
            amzDate,
            credentialScope,
            sha256Hex(canonicalRequest),
        ].join("\n");
        const signature = createHmac(
            "sha256",
            signingKey(options.secretAccessKey, dateStamp, options.region),
        )
            .update(stringToSign)
            .digest("hex");
        const authorization =
            `AWS4-HMAC-SHA256 Credential=${options.accessKeyId}/${credentialScope}, ` +
            `SignedHeaders=${signedHeaders}, Signature=${signature}`;

        const requestHeaders = new Headers({
            "x-amz-content-sha256": payloadHash,
            "x-amz-date": amzDate,
            authorization,
        });
        if (opts.contentType) requestHeaders.set("content-type", opts.contentType);

        try {
            return await send(url, {
                method,
                headers: requestHeaders,
                body: opts.body ? new Uint8Array(opts.body) : undefined,
                signal: opts.signal,
            });
        } catch (error) {
            throw new BlobStoreError("unavailable", "S3 request failed.", { cause: error });
        }
    }

    async function listOnce(
        prefix: string,
        continuationToken: string | null,
        maxKeys: number,
        signal?: AbortSignal,
    ): Promise<{ keys: string[]; nextContinuationToken: string | null }> {
        const query: Record<string, string> = {
            "list-type": "2",
            "max-keys": String(maxKeys),
            prefix,
        };
        if (continuationToken) query["continuation-token"] = continuationToken;
        const response = await signedFetch("GET", { query }, { signal });
        if (!response.ok) {
            throw new BlobStoreError("unavailable", `S3 list failed (${response.status}).`);
        }
        return parseListObjectsXml(await response.text());
    }

    return {
        async put(
            rawKey: string,
            body: Uint8Array | ReadableStream<Uint8Array>,
            opts?: BlobPutOptions,
        ): Promise<BlobPutResult> {
            const key = normalizeBlobKey(rawKey);
            const bytes = await collectBytes(body);
            const contentType = opts?.contentType ?? contentTypeForPath(key);
            const response = await signedFetch(
                "PUT",
                { key },
                { body: bytes, contentType, signal: opts?.signal },
            );
            if (!response.ok) {
                throw new BlobStoreError("unavailable", `S3 put failed (${response.status}).`);
            }
            const etag = response.headers.get("etag") ?? `"${sha256Hex(bytes)}"`;
            return { size: bytes.byteLength, etag };
        },

        async head(rawKey: string, signal?: AbortSignal): Promise<BlobHead | null> {
            const key = normalizeBlobKey(rawKey);
            const response = await signedFetch("HEAD", { key }, { signal });
            if (response.status === 404) return null;
            if (!response.ok) {
                throw new BlobStoreError("unavailable", `S3 head failed (${response.status}).`);
            }
            const size = Number(response.headers.get("content-length") ?? "0");
            return {
                size: Number.isFinite(size) ? size : 0,
                contentType: response.headers.get("content-type") ?? contentTypeForPath(key),
                etag: response.headers.get("etag") ?? `W/"${size.toString(16)}"`,
            };
        },

        async get(rawKey: string, signal?: AbortSignal): Promise<BlobObject | null> {
            const key = normalizeBlobKey(rawKey);
            const response = await signedFetch("GET", { key }, { signal });
            if (response.status === 404) return null;
            if (!response.ok || !response.body) {
                throw new BlobStoreError("unavailable", `S3 get failed (${response.status}).`);
            }
            const size = Number(response.headers.get("content-length") ?? "0");
            return {
                size: Number.isFinite(size) ? size : 0,
                contentType: response.headers.get("content-type") ?? contentTypeForPath(key),
                etag: response.headers.get("etag") ?? `W/"${size.toString(16)}"`,
                body: response.body,
            };
        },

        async delete(rawKey: string, signal?: AbortSignal): Promise<void> {
            const key = normalizeBlobKey(rawKey);
            const response = await signedFetch("DELETE", { key }, { signal });
            if (response.status === 404 || response.ok) return;
            throw new BlobStoreError("unavailable", `S3 delete failed (${response.status}).`);
        },

        async deletePrefix(rawPrefix: string, signal?: AbortSignal): Promise<void> {
            const prefix = normalizeBlobPrefix(rawPrefix);
            let token: string | null = null;
            for (;;) {
                const page = await listOnce(prefix, token, 1000, signal);
                for (const key of page.keys) {
                    const response = await signedFetch("DELETE", { key }, { signal });
                    if (!response.ok && response.status !== 404) {
                        throw new BlobStoreError(
                            "unavailable",
                            `S3 delete failed (${response.status}).`,
                        );
                    }
                }
                if (!page.nextContinuationToken) break;
                token = page.nextContinuationToken;
            }
        },

        async hasPrefix(rawPrefix: string, signal?: AbortSignal): Promise<boolean> {
            const prefix = normalizeBlobPrefix(rawPrefix);
            const page = await listOnce(prefix, null, 1, signal);
            return page.keys.length > 0;
        },
    };
}
