import { PGlite } from "@electric-sql/pglite";
import { migrateWithStaticMigrations, type Database } from "@launchpad-kit/database/browser";
import {
    DEFAULT_HEARTBEAT,
    parseAliasConfig,
    parseDeploymentConfig,
    type AliasSettings,
    type AppDeps,
    type InvitationDeps,
} from "@launchpad-kit/services";
import { Kysely } from "kysely";
import { createApi } from "../server/api";
import { createMockAuth, type MockAuthController } from "./mock-auth";
import { seedMockDatabase } from "./mock-seed";
import { PGliteDialect } from "./pglite-dialect";

export interface MockRuntime {
    db: Kysely<Database>;
    auth: MockAuthController["auth"];
    authController: MockAuthController;
    api: ReturnType<typeof createApi>;
    invitations: InvitationDeps;
    features: { emailRecovery: boolean; invitations: boolean };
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

export async function createMockRuntime(options?: { dataDir?: string }): Promise<MockRuntime> {
    const pg = new PGlite();
    const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
    await migrateWithStaticMigrations(db);

    const origin =
        typeof window !== "undefined" ? window.location.origin : "http://mock.launchpad.local";
    const dataDir = options?.dataDir ?? "/mock-data";
    const authController = createMockAuth(db);
    const invitations: InvitationDeps = {
        enabled: true,
        mailer: {
            async send() {
                // Mock mode records invitations in PGlite without sending real mail.
            },
        },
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

    await seedMockDatabase(db, authController, { deployments, aliases, invitations });

    const api = createApi({
        auth: authController.auth,
        db,
        origin,
        invitations,
        artifacts,
        deployments,
        aliases,
        docs: false,
        readiness: async () => ({ kind: "ok" }),
        heartbeat: DEFAULT_HEARTBEAT,
    });

    return {
        db,
        auth: authController.auth,
        authController,
        api,
        invitations,
        features: { emailRecovery: true, invitations: true },
        artifacts,
        deployments,
        aliases,
        destroy: () => db.destroy(),
    };
}

let sharedRuntimePromise: Promise<MockRuntime> | undefined;

export function getReadyRuntime(): Promise<MockRuntime> {
    sharedRuntimePromise ??= createMockRuntime();
    return sharedRuntimePromise;
}

export function getRuntime(): Promise<MockRuntime> {
    return getReadyRuntime();
}
