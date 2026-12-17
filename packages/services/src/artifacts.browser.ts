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

const memoryBlobs = new Map<string, Uint8Array>();

async function readStream(
    body: ReadableStream<Uint8Array>,
    limits: ArtifactLimits,
    declared: number | null,
): Promise<Uint8Array> {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const result = await reader.read();
        if (result.done) break;
        total += result.value.byteLength;
        if (total > limits.maxUploadBytes) {
            await reader.cancel().catch(() => {});
            throw new ServiceError("too-large", "The upload is larger than the allowed size.");
        }
        chunks.push(result.value);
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
    _signal?: AbortSignal,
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
        await body.cancel().catch(() => {});
        throw new ServiceError("too-large", "The upload is larger than the allowed size.");
    }

    const bytes = await readStream(body, limits, meta.contentLength);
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
            memoryBlobs.set(storageKey, bytes);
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

        memoryBlobs.set(storageKey, bytes);
        const inserted = await trx
            .insertInto("artifact")
            .values({
                organization_id: organizationId,
                digest,
                size_bytes: bytes.byteLength,
                expanded_bytes: bytes.byteLength,
                entry_count: 1,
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
