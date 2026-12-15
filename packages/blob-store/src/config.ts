import { readFileSync } from "node:fs";
import path from "node:path";
import { createFsBlobStore } from "./fs";
import { createS3BlobStore, type S3BlobStoreOptions } from "./s3";
import type { BlobStore } from "./types";

type Env = Record<string, string | undefined>;

export type BlobStoreConfig =
    | { kind: "fs"; rootDir: string }
    | ({ kind: "s3" } & Omit<S3BlobStoreOptions, "fetch" | "now">);

function readSecret(env: Env, valueKey: string, fileKey: string): string {
    const file = env[fileKey]?.trim();
    if (file) {
        const value = readFileSync(file, "utf8").trim();
        if (!value) throw new Error(`${fileKey} is empty.`);
        return value;
    }
    const direct = env[valueKey]?.trim();
    if (!direct) throw new Error(`${valueKey} (or ${fileKey}) is required for S3 blob storage.`);
    return direct;
}

export function parseBlobStoreConfig(env: Env, defaultDataDir?: string): BlobStoreConfig {
    const kind = (env.LAUNCHPAD_BLOB_STORE?.trim() || "fs").toLowerCase();
    if (kind === "fs") {
        const explicit = env.LAUNCHPAD_BLOB_DIR?.trim();
        const dataDir = env.LAUNCHPAD_DATA_DIR?.trim() || defaultDataDir;
        const rootDir = explicit || (dataDir ? path.join(path.resolve(dataDir), "blobs") : "");
        if (!rootDir) {
            throw new Error(
                "LAUNCHPAD_BLOB_DIR or LAUNCHPAD_DATA_DIR is required for filesystem blob storage.",
            );
        }
        return { kind: "fs", rootDir: path.resolve(rootDir) };
    }
    if (kind === "s3") {
        const endpoint = env.LAUNCHPAD_S3_ENDPOINT?.trim();
        const bucket = env.LAUNCHPAD_S3_BUCKET?.trim();
        if (!endpoint)
            throw new Error("LAUNCHPAD_S3_ENDPOINT is required when LAUNCHPAD_BLOB_STORE=s3.");
        if (!bucket)
            throw new Error("LAUNCHPAD_S3_BUCKET is required when LAUNCHPAD_BLOB_STORE=s3.");
        const region = env.LAUNCHPAD_S3_REGION?.trim() || "us-east-1";
        const forcePathStyle = (env.LAUNCHPAD_S3_FORCE_PATH_STYLE?.trim() || "true") !== "false";
        const accessKeyId = readSecret(
            env,
            "LAUNCHPAD_S3_ACCESS_KEY_ID",
            "LAUNCHPAD_S3_ACCESS_KEY_ID_FILE",
        );
        const secretAccessKey = readSecret(
            env,
            "LAUNCHPAD_S3_SECRET_ACCESS_KEY",
            "LAUNCHPAD_S3_SECRET_ACCESS_KEY_FILE",
        );
        return {
            kind: "s3",
            endpoint,
            bucket,
            region,
            accessKeyId,
            secretAccessKey,
            forcePathStyle,
        };
    }
    throw new Error('LAUNCHPAD_BLOB_STORE must be "fs" or "s3".');
}

export function createBlobStore(config: BlobStoreConfig): BlobStore {
    if (config.kind === "fs") return createFsBlobStore(config.rootDir);
    return createS3BlobStore(config);
}
