import { upsertEnvVarSchema, type EnvVarSummary } from "@launchpad-kit/contracts";
import type { Database } from "@launchpad-kit/database";
import { type Kysely, sql } from "kysely";
import type { Principal } from "./authorization";
import { ServiceError } from "./errors";
import { recordAudit, requireMembership } from "./organizations";
import { decryptSecret, encryptSecret, type SecretsKeyring } from "./secrets";

type Db = Kysely<Database>;

function projectEnvAad(organizationId: string, projectId: string, unitName: string, key: string) {
    return `project-env:${organizationId}:${projectId.toLowerCase()}:${unitName}:${key}`;
}

function deploymentEnvAad(
    organizationId: string,
    deploymentId: string,
    unitName: string,
    key: string,
) {
    return `deployment-env:${organizationId}:${deploymentId.toLowerCase()}:${unitName}:${key}`;
}

export async function setProjectEnvVar(
    db: Db,
    principal: Principal,
    organizationId: string,
    projectId: string,
    rawInput: unknown,
    keyring: SecretsKeyring,
): Promise<EnvVarSummary> {
    await requireMembership(db, principal, organizationId, "app:deploy");
    const parsed = upsertEnvVarSchema.safeParse(rawInput);
    if (!parsed.success) {
        throw new ServiceError("invalid", "Invalid environment variable input.");
    }
    const { key, value, secret } = parsed.data;
    const unitName = parsed.data.unitName ?? "";

    const project = await db
        .selectFrom("project")
        .select("id")
        .where("id", "=", projectId)
        .where("organization_id", "=", organizationId)
        .executeTakeFirst();
    if (!project) throw new ServiceError("not-found", "Project not found.");

    const { keyId, ciphertext } = encryptSecret(
        keyring,
        value,
        projectEnvAad(organizationId, projectId, unitName, key),
    );
    const now = sql<Date>`clock_timestamp()`;
    const row = await db
        .insertInto("project_env_var")
        .values({
            organization_id: organizationId,
            project_id: projectId,
            unit_name: unitName,
            key,
            secret,
            key_id: keyId,
            ciphertext,
            created_by: principal.userId,
        })
        .onConflict((oc) =>
            oc.columns(["project_id", "unit_name", "key"]).doUpdateSet({
                secret,
                key_id: keyId,
                ciphertext,
                updated_at: now,
            }),
        )
        .returningAll()
        .executeTakeFirstOrThrow();

    await recordAudit(db, {
        actor: principal,
        action: "project.env-var.set",
        targetType: "project",
        targetId: projectId,
        organizationId,
        detail: `${unitName || "*"}:${key} (${secret ? "secret" : "plain"})`,
    });

    return {
        id: row.id,
        key: row.key,
        unitName: row.unit_name,
        secret: row.secret,
        value: row.secret ? null : value,
        updatedAt: row.updated_at.toISOString(),
    };
}

export async function listProjectEnvVars(
    db: Db,
    principal: Principal,
    organizationId: string,
    projectId: string,
    keyring: SecretsKeyring,
): Promise<EnvVarSummary[]> {
    await requireMembership(db, principal, organizationId, "project:read");
    const rows = await db
        .selectFrom("project_env_var")
        .selectAll()
        .where("organization_id", "=", organizationId)
        .where("project_id", "=", projectId)
        .orderBy("unit_name")
        .orderBy("key")
        .execute();

    return rows.map((row) => ({
        id: row.id,
        key: row.key,
        unitName: row.unit_name,
        secret: row.secret,
        value: row.secret
            ? null
            : decryptSecret(
                  keyring,
                  row.key_id,
                  row.ciphertext,
                  projectEnvAad(organizationId, projectId, row.unit_name, row.key),
              ),
        updatedAt: row.updated_at.toISOString(),
    }));
}

export async function deleteProjectEnvVar(
    db: Db,
    principal: Principal,
    organizationId: string,
    projectId: string,
    key: string,
    unitName = "",
): Promise<void> {
    await requireMembership(db, principal, organizationId, "app:deploy");
    const deleted = await db
        .deleteFrom("project_env_var")
        .where("organization_id", "=", organizationId)
        .where("project_id", "=", projectId)
        .where("unit_name", "=", unitName)
        .where("key", "=", key)
        .returning("id")
        .executeTakeFirst();
    if (!deleted) throw new ServiceError("not-found", "Environment variable not found.");
    await recordAudit(db, {
        actor: principal,
        action: "project.env-var.deleted",
        targetType: "project",
        targetId: projectId,
        organizationId,
        detail: `${unitName || "*"}:${key}`,
    });
}

/**
 * Snapshots project/unit environment variables into `deployment_unit_env`, re-encrypted under
 * deployment-scoped AAD so promotions and rollbacks always see the exact env from deploy time.
 */
export async function snapshotProjectEnvForDeployment(
    db: Db,
    organizationId: string,
    projectId: string,
    deploymentId: string,
    unitNames: readonly string[],
    keyring: SecretsKeyring,
): Promise<void> {
    if (unitNames.length === 0) return;

    const run = async (trx: Db) => {
        // Lock the deployment row so concurrent or repeated snapshot calls serialize cleanly.
        await trx
            .selectFrom("deployment")
            .select("id")
            .where("id", "=", deploymentId)
            .where("organization_id", "=", organizationId)
            .forUpdate()
            .executeTakeFirstOrThrow();

        // Immutable once written: if snapshot rows already exist for this deployment, do not add or modify keys.
        const existing = await trx
            .selectFrom("deployment_unit_env")
            .select("id")
            .where("deployment_id", "=", deploymentId)
            .limit(1)
            .executeTakeFirst();
        if (existing) return;

        const rows = await trx
            .selectFrom("project_env_var")
            .selectAll()
            .where("organization_id", "=", organizationId)
            .where("project_id", "=", projectId)
            .execute();
        if (rows.length === 0) return;

        for (const unitName of unitNames) {
            // Project-wide defaults (`unit_name === ""`) overridden by unit-specific entries.
            const merged = new Map<string, (typeof rows)[number]>();
            for (const row of rows) {
                if (row.unit_name === "") merged.set(row.key, row);
            }
            for (const row of rows) {
                if (row.unit_name === unitName) merged.set(row.key, row);
            }
            for (const row of merged.values()) {
                const plaintext = decryptSecret(
                    keyring,
                    row.key_id,
                    row.ciphertext,
                    projectEnvAad(organizationId, projectId, row.unit_name, row.key),
                );
                const reencrypted = encryptSecret(
                    keyring,
                    plaintext,
                    deploymentEnvAad(organizationId, deploymentId, unitName, row.key),
                );
                await trx
                    .insertInto("deployment_unit_env")
                    .values({
                        organization_id: organizationId,
                        deployment_id: deploymentId,
                        unit_name: unitName,
                        key: row.key,
                        secret: row.secret,
                        key_id: reencrypted.keyId,
                        ciphertext: reencrypted.ciphertext,
                    })
                    .execute();
            }
        }
    };

    if (db.isTransaction) {
        await run(db);
    } else {
        await db.transaction().execute(run);
    }
}

/**
 * Worker-only helper: reads and decrypts the immutable env snapshot for one deployment unit.
 */
export async function readDecryptedUnitEnv(
    db: Db,
    deploymentId: string,
    unitName: string,
    keyring: SecretsKeyring,
): Promise<Record<string, string>> {
    const rows = await db
        .selectFrom("deployment_unit_env")
        .selectAll()
        .where("deployment_id", "=", deploymentId)
        .where("unit_name", "=", unitName)
        .orderBy("key")
        .execute();
    const env: Record<string, string> = {};
    for (const row of rows) {
        env[row.key] = decryptSecret(
            keyring,
            row.key_id,
            row.ciphertext,
            deploymentEnvAad(row.organization_id, deploymentId, unitName, row.key),
        );
    }
    return env;
}
