import { PGlite } from "@electric-sql/pglite";
import { migrateWithStaticMigrations, type Database } from "@launchpad-kit/database/browser";
import {
    DEFAULT_HEARTBEAT,
    parseAliasConfig,
    parseDeploymentConfig,
    type AliasSettings,
    type AppDeps,
    type GovernanceConfig,
    type InvitationDeps,
} from "@launchpad-kit/services";
import { Kysely, sql } from "kysely";
import { createApi } from "../server/api";
import { createMockAuth, type MockAuthController } from "./mock-auth";
import { DEMO_WORKER_NAMES, seedMockDatabase } from "./mock-seed";
import { PGliteDialect } from "./pglite-dialect";

export interface MockRuntime {
    db: Kysely<Database>;
    auth: MockAuthController["auth"];
    authController: MockAuthController;
    api: ReturnType<typeof createApi>;
    invitations: InvitationDeps;
    features: {
        emailRecovery: boolean;
        email: boolean;
        invitations: boolean;
        docs: boolean;
        selfServiceOrgs: boolean;
    };
    governance: GovernanceConfig;
    artifacts: { dataDir: string; limits: Record<string, never> };
    deployments: AppDeps;
    aliases: AliasSettings;
    destroy(): Promise<void>;
}

const MOCK_ROUTING_ENV = {
    LAUNCHPAD_DEPLOYMENTS: "on",
    LAUNCHPAD_ALIASES: "on",
    LAUNCHPAD_APPS_DOMAIN: "apps.launchpad.local",
    LAUNCHPAD_BASE_URL: "https://launchpad.mock.local",
};

const HEARTBEAT_REFRESH_MS = 15_000;

export async function createMockRuntime(options?: { dataDir?: string }): Promise<MockRuntime> {
    const pg = new PGlite();
    const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });

    try {
        await migrateWithStaticMigrations(db);

        const origin =
            typeof window !== "undefined" ? window.location.origin : "http://mock.launchpad.local";
        const dataDir = options?.dataDir ?? "/mock-data";
        const authController = createMockAuth(db);
        const invitations: InvitationDeps = {
            enabled: false,
            mailer: null,
            baseUrl: origin,
            publicSignup: false,
            hashPassword: authController.hashPassword,
        };
        const deployments: AppDeps = {
            dataDir,
            settings: parseDeploymentConfig(MOCK_ROUTING_ENV),
        };
        const aliases = parseAliasConfig(MOCK_ROUTING_ENV);
        const artifacts = { dataDir, limits: {} };
        const features = {
            emailRecovery: false,
            email: false,
            invitations: false,
            docs: false,
            selfServiceOrgs: false,
        };

        const governance: GovernanceConfig = {
            singleOperatorMode: false,
            selfServiceOrgs: false,
        };

        await seedMockDatabase(db, authController, { deployments, aliases });

        const api = createApi({
            auth: authController.auth,
            db,
            origin,
            invitations,
            artifacts,
            deployments,
            aliases,
            governance,
            docs: features.docs,
            readiness: async () => ({ kind: "ok" }),
            heartbeat: DEFAULT_HEARTBEAT,
        });

        let destroyed = false;
        const heartbeatTimer = setInterval(() => {
            if (destroyed) return;
            void db
                .updateTable("worker_heartbeat")
                .set({ seen_at: sql<Date>`now()` })
                .where("name", "in", [...DEMO_WORKER_NAMES])
                .execute()
                .catch(() => {});
        }, HEARTBEAT_REFRESH_MS);
        if (typeof heartbeatTimer === "object" && "unref" in heartbeatTimer) {
            heartbeatTimer.unref();
        }

        return {
            db,
            auth: authController.auth,
            authController,
            api,
            invitations,
            features,
            governance,
            artifacts,
            deployments,
            aliases,
            destroy: async () => {
                destroyed = true;
                clearInterval(heartbeatTimer);
                await db.destroy();
            },
        };
    } catch (error) {
        await db.destroy().catch(() => {});
        throw error;
    }
}

let sharedRuntimePromise: Promise<MockRuntime> | undefined;

export function getReadyRuntime(): Promise<MockRuntime> {
    sharedRuntimePromise ??= createMockRuntime().catch((error) => {
        sharedRuntimePromise = undefined;
        throw error;
    });
    return sharedRuntimePromise;
}

export function getRuntime(): Promise<MockRuntime> {
    return getReadyRuntime();
}
