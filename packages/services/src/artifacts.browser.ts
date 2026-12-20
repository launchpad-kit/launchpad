import type { Database } from "@launchpad-kit/database";
import { type Kysely, sql } from "kysely";
import type { Principal } from "./authorization";
import { sha256Hex } from "./crypto";
import { assertModelMutationsReady, withModelMutation } from "./deployment-recovery.browser";
import { ServiceError } from "./errors";
import { recordAudit, requireMembership } from "./organizations";

type Db = Kysely<Database>;

export interface ArtifactLimits {
    maxUploadBytes: number;
    maxExpandedBytes: number;
    maxEntries: number;
    maxDepth: number;
    uploadTimeoutMs: number;
    maxArtifacts: number;
    maxConcurrentUploads: number;
}

export const DEFAULT_ARTIFACT_LIMITS: ArtifactLimits = {
    maxUploadBytes: 50 * 1024 * 1024,
    maxExpandedBytes: 200 * 1024 * 1024,
    maxEntries: 5000,
    maxDepth: 16,
    uploadTimeoutMs: 5 * 60 * 1000,
    maxArtifacts: 20,
    maxConcurrentUploads: 2,
};

export interface ArtifactDeps {
    dataDir: string;
    limits?: Partial<ArtifactLimits>;
}

export interface UploadedArtifact {
    id: string;
    digest: string;
    sizeBytes: number;
    expandedBytes: number;
    entryCount: number;
    createdAt: Date;
    reused: boolean;
}

export function resolveLimits(overrides: Partial<ArtifactLimits> = {}): ArtifactLimits {
    const limits = { ...DEFAULT_ARTIFACT_LIMITS, ...overrides };
    for (const [name, value] of Object.entries(limits)) {
        if (!Number.isSafeInteger(value) || value < 1) {
            throw new Error(`Artifact limit ${name} must be a positive integer.`);
        }
    }
    return limits;
}

const STORAGE_KEY = /^artifacts\/[0-9a-f]{32}\/[0-9a-f]{64}\.tar\.gz$/;

export function isArtifactStorageKey(storageKey: string): boolean {
    return STORAGE_KEY.test(storageKey);
}

const MAX_PATH_CHARS = 1024;
const MAX_SEGMENT_CHARS = 255;
const SECRET_DIRECTORIES = new Set([".git", ".svn", ".hg", ".ssh", ".aws", ".gnupg"]);
const SECRET_FILES = new Set([".npmrc", ".netrc", ".htpasswd", ".pgpass", ".dockercfg"]);
const SECRET_FILE_PATTERNS = [/^\.env(\..*)?$/, /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/];
const SECRET_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"]);
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

function showPath(name: string): string {
    const safe = [...name]
        .slice(0, 80)
        .map((c) => (/[\p{Cc}\p{Cf}]/u.test(c) ? "?" : c))
        .join("");
    return JSON.stringify(safe);
}

function checkBrowserEntryPath(raw: string, maxDepth: number): string {
    if (raw.length === 0 || raw.length > MAX_PATH_CHARS) {
        throw new ServiceError("invalid", "An entry has an empty or too long name.");
    }
    if (/[\p{Cc}\p{Cf}\\]/u.test(raw)) {
        throw new ServiceError(
            "invalid",
            `${showPath(raw)} contains control characters or a backslash.`,
        );
    }
    if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
        throw new ServiceError("invalid", `${showPath(raw)} is an absolute path.`);
    }
    const segments = raw.split("/");
    while (segments[0] === ".") segments.shift();
    if (segments.at(-1) === "") segments.pop();
    if (segments.length === 0) return "";
    for (const segment of segments) {
        if (segment === "" || segment === "." || segment === "..") {
            throw new ServiceError("invalid", `${showPath(raw)} is not a plain relative path.`);
        }
        if (segment.length > MAX_SEGMENT_CHARS) {
            throw new ServiceError("invalid", `${showPath(raw)} has a name that is too long.`);
        }
    }
    if (segments.length > maxDepth) {
        throw new ServiceError(
            "invalid",
            `${showPath(raw)} is nested deeper than ${maxDepth} levels.`,
        );
    }
    return segments.join("/");
}

function checkBrowserNotSecret(entryPath: string): void {
    const segments = entryPath.split("/");
    const base = segments.at(-1)!;
    const extension = base.includes(".") ? base.slice(base.lastIndexOf(".")).toLowerCase() : "";
    const looksSecret =
        segments.some((segment) => SECRET_DIRECTORIES.has(segment)) ||
        SECRET_FILES.has(base) ||
        SECRET_FILE_PATTERNS.some((pattern) => pattern.test(base)) ||
        SECRET_EXTENSIONS.has(extension);
    if (looksSecret) {
        throw new ServiceError(
            "invalid",
            `${showPath(entryPath)} looks like a secret and cannot be deployed.`,
        );
    }
}

function readTarString(block: Uint8Array, start: number, length: number): string {
    let end = start;
    const limit = start + length;
    while (end < limit && block[end] !== 0) end++;
    return utf8Decoder.decode(block.subarray(start, end));
}

function readTarNumber(block: Uint8Array, start: number, length: number): number {
    const first = block[start]!;
    if ((first & 0x80) !== 0) {
        let value = first & 0x7f;
        for (let i = 1; i < length; i++) {
            value = value * 256 + block[start + i]!;
        }
        return value;
    }
    const text = readTarString(block, start, length).trim();
    if (text === "") return 0;
    if (!/^[0-7]+$/.test(text)) {
        throw new ServiceError("invalid", "The archive contains an invalid tar header.");
    }
    return Number.parseInt(text, 8);
}

function isZeroBlock(block: Uint8Array): boolean {
    for (let i = 0; i < 512; i++) {
        if (block[i] !== 0) return false;
    }
    return true;
}

function verifyTarChecksum(block: Uint8Array): boolean {
    const expected = readTarNumber(block, 148, 8);
    let unsignedSum = 0;
    for (let i = 0; i < 512; i++) {
        unsignedSum += i >= 148 && i < 156 ? 32 : block[i]!;
    }
    return unsignedSum === expected;
}

function parsePaxPath(data: Uint8Array): string | null {
    const text = utf8Decoder.decode(data);
    let cursor = 0;
    while (cursor < text.length) {
        const space = text.indexOf(" ", cursor);
        if (space === -1) break;
        const len = Number.parseInt(text.slice(cursor, space), 10);
        if (!Number.isFinite(len) || len <= 0) break;
        const record = text.slice(space + 1, cursor + len).replace(/\n$/, "");
        const eq = record.indexOf("=");
        if (eq !== -1 && record.slice(0, eq) === "path") {
            return record.slice(eq + 1);
        }
        cursor += len;
    }
    return null;
}

async function gunzipBounded(bytes: Uint8Array, maxBytes: number): Promise<Uint8Array> {
    if (bytes.byteLength < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
        throw new ServiceError("invalid", "The archive could not be read as a gzip tar file.");
    }
    const stream = new Blob([bytes.buffer as ArrayBuffer])
        .stream()
        .pipeThrough(new DecompressionStream("gzip"));
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const result = await reader.read();
            if (result.done) break;
            total += result.value.byteLength;
            if (total > maxBytes) {
                void reader.cancel().catch(() => {});
                throw new ServiceError(
                    "invalid",
                    "The archive expands larger than the allowed size.",
                );
            }
            chunks.push(result.value);
        }
    } catch (error) {
        void reader.cancel().catch(() => {});
        if (error instanceof ServiceError) throw error;
        throw new ServiceError("invalid", "The archive could not be read as a gzip tar file.");
    } finally {
        reader.releaseLock();
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out;
}

async function validateBrowserArchive(
    bytes: Uint8Array,
    limits: ArtifactLimits,
): Promise<{ entryCount: number; expandedBytes: number }> {
    const tarOverheadAllowance = 512 * (limits.maxEntries * 2 + 4);
    const tar = await gunzipBounded(bytes, limits.maxExpandedBytes + tarOverheadAllowance);
    if (tar.byteLength < 512) {
        throw new ServiceError("invalid", "The archive is not a valid tar file.");
    }

    const explicit = new Set<string>();
    const files = new Set<string>();
    const directories = new Set<string>();
    let entryCount = 0;
    let fileCount = 0;
    let expandedBytes = 0;
    let paxPath: string | null = null;
    let gnuLongName: string | null = null;
    let offset = 0;
    let consecutiveZeroBlocks = 0;

    while (offset + 512 <= tar.byteLength) {
        const block = tar.subarray(offset, offset + 512);
        offset += 512;
        if (isZeroBlock(block)) {
            consecutiveZeroBlocks++;
            if (consecutiveZeroBlocks >= 2) break;
            continue;
        }
        consecutiveZeroBlocks = 0;
        if (!verifyTarChecksum(block)) {
            throw new ServiceError("invalid", "The archive contains an invalid tar header.");
        }

        const size = readTarNumber(block, 124, 12);
        const paddedSize = Math.ceil(size / 512) * 512;
        if (offset + size > tar.byteLength) {
            throw new ServiceError("invalid", "The archive is truncated.");
        }
        const typeFlag = String.fromCharCode(block[156]!);
        const data = tar.subarray(offset, offset + size);
        offset = Math.min(offset + paddedSize, tar.byteLength);

        if (typeFlag === "x") {
            paxPath = parsePaxPath(data);
            continue;
        }
        if (typeFlag === "g") {
            continue;
        }
        if (typeFlag === "L") {
            gnuLongName = utf8Decoder.decode(data).replace(/\0+$/, "");
            continue;
        }

        const rawName = readTarString(block, 0, 100);
        const prefix = readTarString(block, 345, 155);
        const resolvedRaw = paxPath ?? gnuLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
        paxPath = null;
        gnuLongName = null;

        const isFile = typeFlag === "0" || typeFlag === "\0";
        const isDir = typeFlag === "5";
        if (!isFile && !isDir) {
            throw new ServiceError(
                "invalid",
                `${showPath(resolvedRaw)} has an unsupported entry type.`,
            );
        }

        entryCount++;
        if (entryCount > limits.maxEntries) {
            throw new ServiceError("invalid", "The archive contains too many entries.");
        }

        const normalized = checkBrowserEntryPath(resolvedRaw, limits.maxDepth);
        if (normalized !== "") {
            checkBrowserNotSecret(normalized);
            const key = normalized.toLowerCase();
            if (explicit.has(key)) {
                throw new ServiceError(
                    "invalid",
                    `${showPath(normalized)} appears more than once.`,
                );
            }
            explicit.add(key);
            const parts = key.split("/");
            for (let i = 1; i < parts.length; i++) {
                const parent = parts.slice(0, i).join("/");
                if (files.has(parent)) {
                    throw new ServiceError("invalid", `${showPath(normalized)} is inside a file.`);
                }
                directories.add(parent);
            }
            if (isFile) {
                if (directories.has(key)) {
                    throw new ServiceError(
                        "invalid",
                        `${showPath(normalized)} is both a file and a directory.`,
                    );
                }
                files.add(key);
            } else {
                if (files.has(key)) {
                    throw new ServiceError(
                        "invalid",
                        `${showPath(normalized)} is both a file and a directory.`,
                    );
                }
                directories.add(key);
            }
        }

        if (isFile) {
            fileCount++;
            expandedBytes += size;
            if (expandedBytes > limits.maxExpandedBytes) {
                throw new ServiceError(
                    "invalid",
                    "The archive expands larger than the allowed size.",
                );
            }
        }
    }

    if (fileCount === 0) {
        throw new ServiceError("invalid", "The archive contains no files.");
    }
    return { entryCount, expandedBytes };
}

function readNextWithSignal(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    signal: AbortSignal,
): ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> {
    if (signal.aborted) {
        return Promise.reject(
            signal.reason ?? new DOMException("The upload was aborted.", "AbortError"),
        );
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            reject(signal.reason ?? new DOMException("The upload was aborted.", "AbortError"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        reader.read().then(
            (result) => {
                signal.removeEventListener("abort", onAbort);
                resolve(result);
            },
            (error) => {
                signal.removeEventListener("abort", onAbort);
                reject(error);
            },
        );
    });
}

async function readStream(
    body: ReadableStream<Uint8Array>,
    limits: ArtifactLimits,
    declared: number | null,
    outerSignal?: AbortSignal,
): Promise<Uint8Array> {
    const timeout = AbortSignal.timeout(limits.uploadTimeoutMs);
    const signal = outerSignal ? AbortSignal.any([outerSignal, timeout]) : timeout;
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const result = await readNextWithSignal(reader, signal);
            if (result.done) break;
            total += result.value.byteLength;
            if (total > limits.maxUploadBytes) {
                void reader.cancel().catch(() => {});
                throw new ServiceError("too-large", "The upload is larger than the allowed size.");
            }
            chunks.push(result.value);
        }
    } catch (error) {
        void reader.cancel().catch(() => {});
        if (error instanceof ServiceError) throw error;
        if (timeout.aborted && !outerSignal?.aborted) {
            throw new ServiceError("timeout", "The upload timed out.");
        }
        throw new ServiceError("invalid", "The upload was interrupted.");
    } finally {
        reader.releaseLock();
    }
    if (total === 0) throw new ServiceError("invalid", "The upload is empty.");
    if (declared !== null && total !== declared) {
        throw new ServiceError("invalid", "The upload ended before its declared length.");
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return merged;
}

export async function uploadArtifact(
    db: Db,
    principal: Principal,
    organizationId: string,
    body: ReadableStream<Uint8Array> | null,
    meta: { contentLength: number | null; projectId: string; restrictTo?: string[] | null },
    deps: ArtifactDeps,
    signal?: AbortSignal,
): Promise<UploadedArtifact> {
    await requireMembership(db, principal, organizationId, "app:deploy");
    if (meta.restrictTo && !meta.restrictTo.includes(meta.projectId)) {
        throw new ServiceError("not-found", "Project not found.");
    }
    const project = await db
        .selectFrom("project")
        .select("id")
        .where("organization_id", "=", organizationId)
        .where("id", "=", meta.projectId)
        .executeTakeFirst();
    if (!project) throw new ServiceError("not-found", "Project not found.");
    await assertModelMutationsReady(db, deps.dataDir);
    const limits = resolveLimits(deps.limits);
    if (!body) throw new ServiceError("invalid", "The request has no body.");
    if (meta.contentLength !== null && meta.contentLength > limits.maxUploadBytes) {
        void body.cancel().catch(() => {});
        throw new ServiceError("too-large", "The upload is larger than the allowed size.");
    }

    const bytes = await readStream(body, limits, meta.contentLength, signal);
    const summary = await validateBrowserArchive(bytes, limits);
    const digest = await sha256Hex(bytes);
    const owner = (await sha256Hex(organizationId)).slice(0, 32);
    const storageKey = `artifacts/${owner}/${digest}.tar.gz`;

    return withModelMutation(db, deps.dataDir, async (trx) => {
        await sql`select pg_advisory_xact_lock(hashtextextended(${`artifacts:${owner}`}, 0))`.execute(
            trx,
        );
        await requireMembership(trx, principal, organizationId, "app:deploy");
        const existing = await trx
            .selectFrom("artifact")
            .select([
                "id",
                "created_at",
                "size_bytes",
                "expanded_bytes",
                "entry_count",
                "collected_at",
            ])
            .where("organization_id", "=", organizationId)
            .where("digest", "=", digest)
            .forUpdate()
            .executeTakeFirst();
        if (existing && existing.collected_at === null) {
            const touched = await trx
                .updateTable("artifact")
                .set({ created_at: sql<Date>`now()` })
                .where("id", "=", existing.id)
                .returning(["id", "created_at", "size_bytes", "expanded_bytes", "entry_count"])
                .executeTakeFirstOrThrow();
            await trx
                .insertInto("artifact_project")
                .values({
                    artifact_id: touched.id,
                    organization_id: organizationId,
                    project_id: meta.projectId,
                })
                .onConflict((oc) => oc.doNothing())
                .execute();
            return {
                id: touched.id,
                digest,
                sizeBytes: Number(touched.size_bytes),
                expandedBytes: Number(touched.expanded_bytes),
                entryCount: touched.entry_count,
                createdAt: touched.created_at,
                reused: true,
            };
        }

        const countRow = await trx
            .selectFrom("artifact")
            .select((eb) => eb.fn.countAll<string>().as("n"))
            .where("organization_id", "=", organizationId)
            .where("collected_at", "is", null)
            .executeTakeFirstOrThrow();
        if (Number(countRow.n) >= limits.maxArtifacts) {
            throw new ServiceError("conflict", "This organization has too many stored artifacts.");
        }

        if (existing) {
            const restored = await trx
                .updateTable("artifact")
                .set({ collected_at: null, created_at: sql<Date>`now()` })
                .where("id", "=", existing.id)
                .returning(["id", "created_at", "size_bytes", "expanded_bytes", "entry_count"])
                .executeTakeFirstOrThrow();
            await trx
                .insertInto("artifact_project")
                .values({
                    artifact_id: restored.id,
                    organization_id: organizationId,
                    project_id: meta.projectId,
                })
                .onConflict((oc) => oc.doNothing())
                .execute();
            return {
                id: restored.id,
                digest,
                sizeBytes: Number(restored.size_bytes),
                expandedBytes: Number(restored.expanded_bytes),
                entryCount: restored.entry_count,
                createdAt: restored.created_at,
                reused: false,
            };
        }

        const inserted = await trx
            .insertInto("artifact")
            .values({
                organization_id: organizationId,
                digest,
                size_bytes: bytes.byteLength,
                expanded_bytes: summary.expandedBytes,
                entry_count: summary.entryCount,
                storage_key: storageKey,
                created_by: principal.userId,
                collected_at: null,
            })
            .returning(["id", "created_at", "size_bytes", "expanded_bytes", "entry_count"])
            .executeTakeFirstOrThrow();
        await trx
            .insertInto("artifact_project")
            .values({
                artifact_id: inserted.id,
                organization_id: organizationId,
                project_id: meta.projectId,
            })
            .onConflict((oc) => oc.doNothing())
            .execute();
        await recordAudit(trx, {
            actor: principal,
            action: "artifact.uploaded",
            targetType: "artifact",
            targetId: inserted.id,
            organizationId,
            detail: JSON.stringify({ digest, sizeBytes: bytes.byteLength }),
        });
        return {
            id: inserted.id,
            digest,
            sizeBytes: Number(inserted.size_bytes),
            expandedBytes: Number(inserted.expanded_bytes),
            entryCount: inserted.entry_count,
            createdAt: inserted.created_at,
            reused: false,
        };
    });
}
