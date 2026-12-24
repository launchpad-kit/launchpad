import { createAuth, createMailer, loadAuthConfig } from "@launchpad-kit/auth";
import { assertSchemaCurrent, createDatabase } from "@launchpad-kit/database";
import {
    parseAliasConfig,
    parseCustomDomainConfig,
    parseDeploymentConfig,
    parseGcDefaults,
    parseGovernanceConfig,
    parseHeartbeatConfig,
    parseSchemaCheckConfig,
    pickRuntimeSettingsEnv,
    DeploymentRecoveryError,
    requireModelDataDirectory,
    sweepStaleUploads,
    type InvitationDeps,
} from "@launchpad-kit/services";
import path from "node:path";
import { createApi } from "./api";
import { artifactLimitsFromEnv } from "./artifact-config";
import { createSchemaGate, GateRejectedError, type SchemaGate } from "./schema-gate";

function requireEnv(name: string): string {
    const value = process.env[name];
    if (!value) {
        throw new Error(`${name} is required`);
    }
    return value;
}

// Composed on first use so importing the module (build, tests, route
// generation) never reads configuration or opens a connection.
function compose() {
    const config = loadAuthConfig(process.env);
    // A request never waits more than a few seconds for a connection to an unreachable database.
    const db = createDatabase(requireEnv("DATABASE_URL"), { connectionTimeout: 5 });
    const mailer = createMailer(config);
    const auth = createAuth({ db, config, mailer });
    // Email settings never enable invitations on their own: enrollment must also
    // be "invitation".
    const invitations: InvitationDeps = {
        enabled: config.enrollment === "invitation" && mailer !== null,
        mailer,
        baseUrl: config.baseUrl,
        publicSignup: config.publicSignup,
        hashPassword: async (password) => (await auth.$context).password.hash(password),
    };
    // Uploaded archives live in the shared data directory, which must already exist: the
    // controller never creates a missing mount (see requireModelDataDirectory).
    const dataDir = path.resolve(process.env.LAUNCHPAD_DATA_DIR ?? ".data/controller");
    const artifacts = { dataDir, limits: artifactLimitsFromEnv(process.env) };
    // `LAUNCHPAD_DEPLOYMENTS` is off unless set; invalid settings stop the process at startup
    // (see startup-settings.ts), so a parse failure here only repeats that for a bare import.
    const runtimeSettingsEnv = pickRuntimeSettingsEnv(process.env);
    const deployments = {
        dataDir,
        settings: parseDeploymentConfig(process.env),
        runtimeSettingsEnv,
    };
    const aliases = parseAliasConfig(process.env);
    const customDomains = parseCustomDomainConfig(process.env);
    // A crash mid-upload leaves a staged file behind; clear the old ones at startup.
    void sweepStaleUploads(dataDir).catch((error) =>
        console.error("Could not sweep stale uploads", error),
    );
    const docs = process.env.LAUNCHPAD_API_DOCS !== "false";
    const governance = parseGovernanceConfig(process.env);
    const features = {
        emailRecovery: mailer !== null,
        email: mailer !== null,
        invitations: invitations.enabled,
        docs,
        selfServiceOrgs: governance.selfServiceOrgs,
    };
    const api = createApi({
        auth,
        db,
        origin: config.origin,
        invitations,
        artifacts,
        deployments,
        aliases,
        customDomains,
        governance,
        // Serves the OpenAPI document and Scalar reference; set to "false" to remove them.
        docs,
        readiness: () => getSchemaGate().check({ includeDataDirectory: true }),
        onSchemaError: () => getSchemaGate().invalidate(),
        heartbeat: parseHeartbeatConfig(process.env, "controller"),
        gc: parseGcDefaults(process.env),
        runtimeSettingsEnv,
    });
    return {
        config,
        db,
        auth,
        api,
        invitations,
        features,
        governance,
        artifacts,
        deployments,
        aliases,
    };
}

let runtime: ReturnType<typeof compose> | undefined;

export function getRuntime() {
    runtime ??= compose();
    return runtime;
}

const RECHECK_AFTER_MS = 3000;

function dataDirectory() {
    return path.resolve(process.env.LAUNCHPAD_DATA_DIR ?? ".data/controller");
}

// The one check behind every request, readiness and the dashboard. A pass is trusted for
// LAUNCHPAD_SCHEMA_CHECK_INTERVAL (10 s by default) and then checked again, so a database
// replaced or dropped under a running controller is noticed without a restart; a failed re-check
// answers 503 until a check passes. A failure is repeated at most every few seconds, shared by
// concurrent callers, so a database that was briefly unreachable, or one the operator has since
// migrated, recovers by itself. `off` makes a pass final. A replaced database with the same
// schema is not detected: restore stops the controller first (docs/restore.md).
let gate: SchemaGate | undefined;
export function getSchemaGate(): SchemaGate {
    if (gate) {
        return gate;
    }
    const { intervalMs, timeoutMs } = parseSchemaCheckConfig(process.env);
    gate = createSchemaGate({
        checkSchema: () => assertSchemaCurrent(getRuntime().db),
        checkDataDirectory: async () => {
            await requireModelDataDirectory(dataDirectory());
        },
        isDataDirectoryProblem: (error) =>
            error instanceof DeploymentRecoveryError ||
            typeof (error as NodeJS.ErrnoException)?.code === "string",
        intervalMs,
        retryMs: RECHECK_AFTER_MS,
        timeoutMs,
        onFailure: (failure) =>
            console.error(failure.error instanceof Error ? failure.error.message : failure.error),
    });
    return gate;
}

// The runtime once the schema is known to match. Rejects with GateRejectedError carrying the
// outcome, which `databaseProblem` maps to a response.
export async function getReadyRuntime() {
    const ready = getRuntime();
    const outcome = await getSchemaGate().check();
    if (outcome.kind !== "ok") {
        throw new GateRejectedError(outcome);
    }
    return ready;
}
