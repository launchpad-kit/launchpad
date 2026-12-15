import { createHash, randomBytes } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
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

function weakEtag(size: number, mtimeMs: number): string {
    return `W/"${size.toString(16)}-${Math.trunc(mtimeMs).toString(16)}"`;
}

function isEnoent(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR";
}

function isSymlinkLoop(error: unknown): boolean {
    return (error as NodeJS.ErrnoException | undefined)?.code === "ELOOP";
}

async function assertNoSymlinks(root: string, segments: string[]): Promise<void> {
    let current = root;
    for (const segment of segments) {
        current = path.join(current, segment);
        try {
            const stat = await fs.lstat(current);
            if (stat.isSymbolicLink()) {
                throw new BlobStoreError("unavailable", "Symbolic links are not allowed.");
            }
        } catch (error) {
            if (isEnoent(error)) return;
            throw error;
        }
    }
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

export function createFsBlobStore(rootDir: string): BlobStore {
    const resolvedRoot = path.resolve(rootDir);

    function resolveKey(rawKey: string): { key: string; target: string; segments: string[] } {
        const key = normalizeBlobKey(rawKey);
        const segments = key.split("/");
        const target = path.resolve(resolvedRoot, ...segments);
        if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${path.sep}`)) {
            throw new BlobStoreError("invalid-key", "Blob key escapes root directory.");
        }
        return { key, target, segments };
    }

    function resolvePrefix(rawPrefix: string): {
        prefix: string;
        target: string;
        segments: string[];
    } {
        const prefix = normalizeBlobPrefix(rawPrefix);
        const segments = prefix.slice(0, -1).split("/");
        const target = path.resolve(resolvedRoot, ...segments);
        if (target === resolvedRoot || !target.startsWith(`${resolvedRoot}${path.sep}`)) {
            throw new BlobStoreError("invalid-key", "Blob prefix escapes root directory.");
        }
        return { prefix, target, segments };
    }

    async function readHead(
        rawKey: string,
        signal?: AbortSignal,
    ): Promise<{
        head: BlobHead;
        target: string;
    } | null> {
        signal?.throwIfAborted();
        const { key, target, segments } = resolveKey(rawKey);
        await assertNoSymlinks(resolvedRoot, segments);
        let handle: fs.FileHandle | undefined;
        try {
            handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
            const stat = await handle.stat();
            if (!stat.isFile()) return null;
            return {
                target,
                head: {
                    size: stat.size,
                    contentType: contentTypeForPath(key),
                    etag: weakEtag(stat.size, stat.mtimeMs),
                },
            };
        } catch (error) {
            if (isEnoent(error)) return null;
            if (isSymlinkLoop(error)) {
                throw new BlobStoreError("unavailable", "Symbolic links are not allowed.", {
                    cause: error,
                });
            }
            throw new BlobStoreError("unavailable", "Failed to read blob metadata.", {
                cause: error,
            });
        } finally {
            await handle?.close();
        }
    }

    return {
        async put(
            rawKey: string,
            body: Uint8Array | ReadableStream<Uint8Array>,
            options?: BlobPutOptions,
        ): Promise<BlobPutResult> {
            options?.signal?.throwIfAborted();
            const { target, segments } = resolveKey(rawKey);
            const parent = path.dirname(target);
            await fs.mkdir(parent, { recursive: true, mode: 0o750 });
            await assertNoSymlinks(resolvedRoot, segments.slice(0, -1));
            const bytes = await collectBytes(body);
            options?.signal?.throwIfAborted();
            const hash = createHash("sha256").update(bytes).digest("hex");
            const temp = path.join(parent, `.tmp-${randomBytes(8).toString("hex")}`);
            try {
                await fs.writeFile(temp, bytes, { mode: 0o640 });
                await fs.rename(temp, target);
            } catch (error) {
                await fs.rm(temp, { force: true }).catch(() => undefined);
                throw new BlobStoreError("unavailable", "Failed to write blob.", { cause: error });
            }
            return { size: bytes.byteLength, etag: `"${hash}"` };
        },

        async head(rawKey: string, signal?: AbortSignal): Promise<BlobHead | null> {
            const result = await readHead(rawKey, signal);
            return result?.head ?? null;
        },

        async get(rawKey: string, signal?: AbortSignal): Promise<BlobObject | null> {
            signal?.throwIfAborted();
            const { key, target, segments } = resolveKey(rawKey);
            await assertNoSymlinks(resolvedRoot, segments);
            let handle: fs.FileHandle | undefined;
            try {
                handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
                const stat = await handle.stat();
                if (!stat.isFile()) {
                    await handle.close();
                    return null;
                }
                const opened = handle;
                handle = undefined;
                const CHUNK_SIZE = 64 * 1024;
                let offset = 0;
                const body = new ReadableStream<Uint8Array>({
                    async pull(controller) {
                        try {
                            if (signal?.aborted) {
                                controller.error(signal.reason ?? new Error("Aborted"));
                                await opened.close().catch(() => undefined);
                                return;
                            }
                            const buf = new Uint8Array(Math.min(CHUNK_SIZE, stat.size - offset));
                            if (buf.byteLength === 0) {
                                controller.close();
                                await opened.close().catch(() => undefined);
                                return;
                            }
                            const { bytesRead } = await opened.read(buf, 0, buf.byteLength, offset);
                            if (bytesRead === 0) {
                                controller.close();
                                await opened.close().catch(() => undefined);
                                return;
                            }
                            offset += bytesRead;
                            controller.enqueue(
                                bytesRead === buf.byteLength ? buf : buf.subarray(0, bytesRead),
                            );
                            if (offset >= stat.size) {
                                controller.close();
                                await opened.close().catch(() => undefined);
                            }
                        } catch (error) {
                            await opened.close().catch(() => undefined);
                            controller.error(error);
                        }
                    },
                    async cancel() {
                        await opened.close().catch(() => undefined);
                    },
                });
                return {
                    size: stat.size,
                    contentType: contentTypeForPath(key),
                    etag: weakEtag(stat.size, stat.mtimeMs),
                    body,
                };
            } catch (error) {
                await handle?.close().catch(() => undefined);
                if (isEnoent(error)) return null;
                if (isSymlinkLoop(error)) {
                    throw new BlobStoreError("unavailable", "Symbolic links are not allowed.", {
                        cause: error,
                    });
                }
                throw new BlobStoreError("unavailable", "Failed to read blob.", { cause: error });
            }
        },

        async delete(rawKey: string, signal?: AbortSignal): Promise<void> {
            signal?.throwIfAborted();
            const { target, segments } = resolveKey(rawKey);
            await assertNoSymlinks(resolvedRoot, segments);
            try {
                await fs.rm(target, { force: true });
            } catch (error) {
                throw new BlobStoreError("unavailable", "Failed to delete blob.", { cause: error });
            }
        },

        async deletePrefix(rawPrefix: string, signal?: AbortSignal): Promise<void> {
            signal?.throwIfAborted();
            const { target, segments } = resolvePrefix(rawPrefix);
            await assertNoSymlinks(resolvedRoot, segments);
            try {
                await fs.rm(target, { recursive: true, force: true });
            } catch (error) {
                throw new BlobStoreError("unavailable", "Failed to delete blob prefix.", {
                    cause: error,
                });
            }
        },

        async hasPrefix(rawPrefix: string, signal?: AbortSignal): Promise<boolean> {
            signal?.throwIfAborted();
            const { target, segments } = resolvePrefix(rawPrefix);
            await assertNoSymlinks(resolvedRoot, segments);
            try {
                const stat = await fs.lstat(target);
                if (!stat.isDirectory()) return false;
                const entries = await fs.readdir(target);
                return entries.length > 0;
            } catch (error) {
                if (isEnoent(error)) return false;
                throw new BlobStoreError("unavailable", "Failed to inspect blob prefix.", {
                    cause: error,
                });
            }
        },
    };
}
