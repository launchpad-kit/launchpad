export interface BlobHead {
    size: number;
    contentType: string;
    etag: string;
}

export interface BlobObject extends BlobHead {
    body: ReadableStream<Uint8Array>;
}

export interface BlobPutOptions {
    contentType?: string;
    signal?: AbortSignal;
}

export interface BlobPutResult {
    size: number;
    etag: string;
}

export type BlobStoreErrorCode = "invalid-key" | "unavailable";

export class BlobStoreError extends Error {
    constructor(
        readonly code: BlobStoreErrorCode,
        message: string,
        options?: { cause?: unknown },
    ) {
        super(message, options);
        this.name = "BlobStoreError";
    }
}

export interface BlobStore {
    put(
        key: string,
        body: Uint8Array | ReadableStream<Uint8Array>,
        options?: BlobPutOptions,
    ): Promise<BlobPutResult>;
    get(key: string, signal?: AbortSignal): Promise<BlobObject | null>;
    head(key: string, signal?: AbortSignal): Promise<BlobHead | null>;
    delete(key: string, signal?: AbortSignal): Promise<void>;
    deletePrefix(prefix: string, signal?: AbortSignal): Promise<void>;
    hasPrefix(prefix: string, signal?: AbortSignal): Promise<boolean>;
}

const MAX_KEY_LENGTH = 512;

export function normalizeBlobKey(key: string): string {
    if (
        !key ||
        key.length > MAX_KEY_LENGTH ||
        key.startsWith("/") ||
        key.endsWith("/") ||
        key.includes("\0") ||
        key.includes("\\")
    ) {
        throw new BlobStoreError("invalid-key", "Invalid blob key.");
    }
    const segments = key.split("/");
    for (const segment of segments) {
        if (!segment || segment === "." || segment === "..") {
            throw new BlobStoreError("invalid-key", "Invalid blob key segment.");
        }
    }
    return segments.join("/");
}

export function normalizeBlobPrefix(prefix: string): string {
    if (
        !prefix ||
        prefix.length > MAX_KEY_LENGTH ||
        prefix.startsWith("/") ||
        !prefix.endsWith("/") ||
        prefix.includes("\0") ||
        prefix.includes("\\")
    ) {
        throw new BlobStoreError("invalid-key", "Invalid blob prefix.");
    }
    const trimmed = prefix.slice(0, -1);
    const segments = trimmed.split("/");
    for (const segment of segments) {
        if (!segment || segment === "." || segment === "..") {
            throw new BlobStoreError("invalid-key", "Invalid blob prefix segment.");
        }
    }
    return `${segments.join("/")}/`;
}
