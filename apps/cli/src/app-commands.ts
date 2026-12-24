import type { Command } from "@commander-js/extra-typings";
import {
    appClient,
    ClientCoreError,
    checkLocation,
    packDirectory,
    readArchive,
    requireConfirmation,
    workspaceContext,
    type Context,
} from "@launchpad-kit/client-core";
import { constants } from "node:fs";
import { lstat, open as openFile, realpath } from "node:fs/promises";
import path from "node:path";

const UNIT_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const COMPAT_DATE = /^\d{4}-\d{2}-\d{2}$/;
const HEALTH_PATH = /^\/[^\s?#]*$/;
const MAX_UNITS_FILE_BYTES = 1024 * 1024;

type UnitInput =
    | { runtime: "static"; artifactId?: string; spa?: boolean }
    | { runtime: "workerd"; artifactId: string; entrypoint?: string; compatibilityDate?: string }
    | {
          runtime: "container";
          image: string;
          port?: number;
          scale?: "zero" | "always";
          idleTimeoutMs?: number;
          healthPath?: string;
          memoryMb?: number;
          cpus?: number;
      };

function parseIntOption(name: string, raw: string, min: number, max: number): number {
    if (!/^\d+$/.test(raw)) {
        throw new ClientCoreError(
            "bad-input",
            `${name} must be an integer between ${min} and ${max}.`,
        );
    }
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < min || n > max) {
        throw new ClientCoreError(
            "bad-input",
            `${name} must be an integer between ${min} and ${max}.`,
        );
    }
    return n;
}

function parseFloatOption(name: string, raw: string, min: number, max: number): number {
    const n = Number(raw);
    if (!raw.trim() || !Number.isFinite(n) || n < min || n > max) {
        throw new ClientCoreError(
            "bad-input",
            `${name} must be a number between ${min} and ${max}.`,
        );
    }
    return n;
}

async function readBoundedUtf8(filePath: string, limit: number): Promise<string> {
    let handle;
    try {
        handle = await openFile(
            filePath,
            constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
        );
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ELOOP") {
            throw new ClientCoreError(
                "bad-input",
                "Units file must be a regular file, not a symlink.",
            );
        }
        if (code === "ENOENT") {
            throw new ClientCoreError("bad-input", `Units file not found: ${filePath}`);
        }
        throw new ClientCoreError("bad-input", `Cannot open units file: ${filePath}`);
    }
    try {
        const stat = await handle.stat();
        if (!stat.isFile()) {
            throw new ClientCoreError(
                "bad-input",
                "Units file must be a regular file, not a symlink.",
            );
        }
        if (stat.size > limit) {
            throw new ClientCoreError("bad-input", "Units file exceeds the 1 MiB size limit.");
        }
        const chunks: Uint8Array[] = [];
        let total = 0;
        for await (const chunk of handle.createReadStream({
            autoClose: false,
            highWaterMark: 64 * 1024,
        })) {
            const bytes = chunk as Uint8Array;
            total += bytes.byteLength;
            if (total > limit) {
                throw new ClientCoreError("bad-input", "Units file exceeds the 1 MiB size limit.");
            }
            chunks.push(bytes);
        }
        return Buffer.concat(chunks).toString("utf8");
    } finally {
        await handle.close();
    }
}

async function loadUnitsFile(
    workingDir: string,
    filePath: string,
    storeDirectory: string,
): Promise<Record<string, UnitInput>> {
    const resolved = path.resolve(workingDir, filePath);
    const parent = await realpath(path.dirname(resolved)).catch(() => path.dirname(resolved));
    const store = await realpath(storeDirectory).catch(() => storeDirectory);
    checkLocation(path.join(parent, path.basename(resolved)), [store, "/proc", "/sys"]);
    const rawText = await readBoundedUtf8(resolved, MAX_UNITS_FILE_BYTES);
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawText);
    } catch {
        throw new ClientCoreError("bad-input", "Units file must contain valid JSON.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new ClientCoreError("bad-input", "Units file must be a JSON object.");
    }
    const root = parsed as Record<string, unknown>;
    const unitsField = root.units;
    const isWrapper =
        Object.keys(root).length === 1 &&
        unitsField !== null &&
        typeof unitsField === "object" &&
        !Array.isArray(unitsField) &&
        typeof (unitsField as Record<string, unknown>).runtime !== "string";
    const rawUnits = isWrapper ? (unitsField as Record<string, unknown>) : root;
    const entries = Object.entries(rawUnits);
    if (entries.length < 1 || entries.length > 16) {
        throw new ClientCoreError(
            "bad-input",
            "units must define between 1 and 16 named runtime units.",
        );
    }
    const units: Record<string, UnitInput> = {};
    for (const [name, spec] of entries) {
        if (!UNIT_NAME.test(name)) {
            throw new ClientCoreError("bad-input", `Invalid unit name "${name}".`);
        }
        if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
            throw new ClientCoreError("bad-input", `Unit "${name}" must be a JSON object.`);
        }
        const runtime = (spec as Record<string, unknown>).runtime;
        if (runtime !== "static" && runtime !== "workerd" && runtime !== "container") {
            throw new ClientCoreError(
                "bad-input",
                `Unit "${name}" runtime must be static, workerd, or container.`,
            );
        }
        units[name] = spec as UnitInput;
    }
    return units;
}

export function addAppCommands(
    program: Command<any, any, any>,
    context: Context,
    workingDir: string,
    out: (text: string) => void,
) {
    const open = async (command: Command<any, any, any>) => {
        const { profile } = command.optsWithGlobals() as { profile?: string };
        const workspace = await workspaceContext(context, { workingDir, profile });
        return appClient(workspace.context, workspace.profile);
    };
    // Pretty JSON is human-readable and preserves exact IDs, generations and statuses.
    const show = (value: unknown) => out(JSON.stringify(value, null, 2));

    const app = program.command("app").description("Manage apps and immutable deployments.");
    app.command("list").action(async (_options, command) => {
        const { client, organizationId } = await open(command);
        show(await client.apps.list(organizationId));
    });
    app.command("create <project-id> <slug>").action(async (projectId, slug, _options, command) => {
        const { client, organizationId } = await open(command);
        show(await client.apps.create(organizationId, projectId, { slug }));
    });
    app.command("deploy <app-id>")
        .description("Deploy an uploaded archive or runtime unit(s) to a new URL. Never promotes.")
        .requiredOption("--artifact <id>", "uploaded artifact ID")
        .option("--spa", "enable single-page application fallback")
        .option("--ttl <duration>", "retention deadline, such as 7d")
        .option("--runtime <kind>", "runtime for a single unit: static, workerd, or container")
        .option("--unit <name>", "unit name when --runtime is set (default web)")
        .option("--units-file <path>", "JSON file defining 1-16 named runtime units")
        .option("--entrypoint <file>", "workerd entrypoint file (with --runtime workerd)")
        .option(
            "--compatibility-date <date>",
            "workerd compatibility date YYYY-MM-DD (with --runtime workerd)",
        )
        .option("--image <ref>", "container image reference (required with --runtime container)")
        .option("--port <number>", "container listening port 1-65535 (with --runtime container)")
        .option("--scale <mode>", "container scale mode: zero or always (with --runtime container)")
        .option("--idle-timeout-ms <ms>", "container idle timeout in ms (with --runtime container)")
        .option("--health-path <path>", "container health check path (with --runtime container)")
        .option("--memory-mb <mb>", "container memory limit in MiB (with --runtime container)")
        .option("--cpus <number>", "container CPU limit (with --runtime container)")
        .action(async (appId, options, command) => {
            const hasWorkerdOpts =
                options.entrypoint !== undefined || options.compatibilityDate !== undefined;
            const hasContainerOpts =
                options.image !== undefined ||
                options.port !== undefined ||
                options.scale !== undefined ||
                options.idleTimeoutMs !== undefined ||
                options.healthPath !== undefined ||
                options.memoryMb !== undefined ||
                options.cpus !== undefined;

            if (
                options.unitsFile &&
                (options.runtime ||
                    options.unit ||
                    options.spa ||
                    hasWorkerdOpts ||
                    hasContainerOpts)
            ) {
                throw new ClientCoreError(
                    "bad-input",
                    "--units-file cannot be combined with --runtime, --unit, --spa, or runtime-specific flags.",
                );
            }
            if (options.spa && options.runtime && options.runtime !== "static") {
                throw new ClientCoreError(
                    "bad-input",
                    "--spa applies only to static deployments (omit --runtime or use --runtime static).",
                );
            }
            if (options.unit && !options.runtime) {
                throw new ClientCoreError("bad-input", "--unit requires --runtime.");
            }
            if (hasWorkerdOpts && options.runtime !== "workerd") {
                throw new ClientCoreError(
                    "bad-input",
                    "--entrypoint and --compatibility-date require --runtime workerd.",
                );
            }
            if (hasContainerOpts && options.runtime !== "container") {
                throw new ClientCoreError(
                    "bad-input",
                    "Container options (--image, --port, --scale, --idle-timeout-ms, --health-path, --memory-mb, --cpus) require --runtime container.",
                );
            }

            let units: Record<string, UnitInput> | undefined;
            if (options.unitsFile) {
                units = await loadUnitsFile(workingDir, options.unitsFile, context.store.directory);
            } else if (options.runtime) {
                const unitName = options.unit ?? "web";
                if (!UNIT_NAME.test(unitName)) {
                    throw new ClientCoreError("bad-input", `Invalid unit name "${unitName}".`);
                }
                if (options.runtime === "static") {
                    units = {
                        [unitName]: {
                            runtime: "static",
                            artifactId: options.artifact,
                            spa: options.spa ?? false,
                        },
                    };
                } else if (options.runtime === "workerd") {
                    if (
                        options.compatibilityDate !== undefined &&
                        !COMPAT_DATE.test(options.compatibilityDate)
                    ) {
                        throw new ClientCoreError(
                            "bad-input",
                            "--compatibility-date must be YYYY-MM-DD.",
                        );
                    }
                    units = {
                        [unitName]: {
                            runtime: "workerd",
                            artifactId: options.artifact,
                            ...(options.entrypoint !== undefined
                                ? { entrypoint: options.entrypoint }
                                : {}),
                            ...(options.compatibilityDate !== undefined
                                ? { compatibilityDate: options.compatibilityDate }
                                : {}),
                        },
                    };
                } else if (options.runtime === "container") {
                    if (!options.image?.trim()) {
                        throw new ClientCoreError(
                            "bad-input",
                            "--image is required with --runtime container.",
                        );
                    }
                    if (
                        options.scale !== undefined &&
                        options.scale !== "zero" &&
                        options.scale !== "always"
                    ) {
                        throw new ClientCoreError("bad-input", "--scale must be zero or always.");
                    }
                    if (options.healthPath !== undefined && !HEALTH_PATH.test(options.healthPath)) {
                        throw new ClientCoreError(
                            "bad-input",
                            "--health-path must start with / and contain no spaces, query, or fragment.",
                        );
                    }
                    units = {
                        [unitName]: {
                            runtime: "container",
                            image: options.image.trim(),
                            ...(options.port !== undefined
                                ? { port: parseIntOption("--port", options.port, 1, 65_535) }
                                : {}),
                            ...(options.scale !== undefined
                                ? { scale: options.scale as "zero" | "always" }
                                : {}),
                            ...(options.idleTimeoutMs !== undefined
                                ? {
                                      idleTimeoutMs: parseIntOption(
                                          "--idle-timeout-ms",
                                          options.idleTimeoutMs,
                                          1000,
                                          86_400_000,
                                      ),
                                  }
                                : {}),
                            ...(options.healthPath !== undefined
                                ? { healthPath: options.healthPath }
                                : {}),
                            ...(options.memoryMb !== undefined
                                ? {
                                      memoryMb: parseIntOption(
                                          "--memory-mb",
                                          options.memoryMb,
                                          32,
                                          16_384,
                                      ),
                                  }
                                : {}),
                            ...(options.cpus !== undefined
                                ? { cpus: parseFloatOption("--cpus", options.cpus, 0.1, 16) }
                                : {}),
                        },
                    };
                } else {
                    throw new ClientCoreError(
                        "bad-input",
                        "--runtime must be static, workerd, or container.",
                    );
                }
            }

            const { client, organizationId } = await open(command);
            show(
                await client.deployments.create(organizationId, appId, {
                    artifactId: options.artifact,
                    spa: options.spa,
                    ttl: options.ttl,
                    ...(units ? { units } : {}),
                }),
            );
        });
    app.command("deployments <app-id>").action(async (appId, _options, command) => {
        const { client, organizationId } = await open(command);
        show(await client.deployments.list(organizationId, appId));
    });
    app.command("shutdown <app-id>")
        .description(
            "Withdraw all aliases before deleting the app's deployments; repeat to resume.",
        )
        .option("--confirm", "confirm destructive shutdown")
        .action(async (appId, options, command) => {
            requireConfirmation(options.confirm);
            const { client, organizationId } = await open(command);
            show(await client.apps.shutdown(organizationId, appId));
        });

    const artifacts = program.command("artifact").description("Upload static site archives.");
    artifacts
        .command("upload <project-id> <path>")
        .description("Upload a .tar.gz file or pack a static output directory.")
        .option("--directory", "pack the given directory rather than reading a .tar.gz")
        .action(async (projectId, source, options, command) => {
            const file = path.resolve(workingDir, source);
            if (options.directory && (await lstat(file)).isSymbolicLink()) {
                throw new ClientCoreError(
                    "bad-input",
                    "The output directory must not be a symlink.",
                );
            }
            const store = await realpath(context.store.directory).catch(
                () => context.store.directory,
            );
            const location = await realpath(file);
            checkLocation(location, [store]);
            const packed = options.directory
                ? await packDirectory(location, undefined, {
                      include: ["**/*"],
                      exclude: ["**/launchpad.json"],
                      prefix: "",
                      protectedPaths: [store],
                  })
                : await readArchive(file);
            const { client, organizationId } = await open(command);
            const archive = new Blob([new Uint8Array(packed.archive)]);
            show(await client.artifacts.upload(organizationId, projectId, archive));
        });

    const deployment = program.command("deployment").description("Inspect or delete deployments.");
    deployment.command("get <deployment-id>").action(async (id, _options, command) => {
        const { client, organizationId } = await open(command);
        show(await client.deployments.get(organizationId, id));
    });
    deployment
        .command("events <deployment-id>")
        .option("--after <seq>", "read after this event sequence")
        .action(async (id, options, command) => {
            const { client, organizationId } = await open(command);
            show(await client.deployments.events(organizationId, id, { after: options.after }));
        });
    deployment
        .command("delete <deployment-id>")
        .option("--confirm", "confirm deletion")
        .action(async (id, options, command) => {
            requireConfirmation(options.confirm);
            const { client, organizationId } = await open(command);
            show(await client.deployments.delete(organizationId, id));
        });
    deployment
        .command("delete-artifacts <deployment-id>")
        .description("Delete stored artifacts for a deleted deployment.")
        .option("--confirm", "confirm deletion")
        .action(async (id, options, command) => {
            requireConfirmation(options.confirm);
            const { client, organizationId } = await open(command);
            show(await client.deployments.deleteArtifacts(organizationId, id));
        });

    const alias = program
        .command("alias")
        .description("Read and explicitly change stable aliases.");
    alias.command("list <app-id>").action(async (appId, _options, command) => {
        const { client, organizationId } = await open(command);
        show(await client.aliases.list(organizationId, appId));
    });
    alias.command("create <app-id> <slug>").action(async (appId, slug, _options, command) => {
        const { client, organizationId } = await open(command);
        show(await client.aliases.create(organizationId, appId, { slug }));
    });
    alias.command("operations <alias-id>").action(async (id, _options, command) => {
        const { client, organizationId } = await open(command);
        show(await client.aliases.operations(organizationId, id));
    });
    alias
        .command("promote <alias-id> <deployment-id>")
        .description("Point an alias at a deployment, including rollback to a retained deployment.")
        .requiredOption(
            "--expected-generation <generation>",
            "alias's last read reserved generation",
        )
        .requiredOption(
            "--idempotency-key <key>",
            "reuse the same key when retrying this exact request",
        )
        .option("--confirm", "confirm changing the live alias target")
        .action(async (id, targetDeploymentId, options, command) => {
            requireConfirmation(options.confirm);
            const { client, organizationId } = await open(command);
            show(
                await client.aliases.promote(
                    organizationId,
                    id,
                    {
                        targetDeploymentId,
                        expectedGeneration: options.expectedGeneration,
                    },
                    { idempotencyKey: options.idempotencyKey },
                ),
            );
        });
    alias
        .command("withdraw <alias-id>")
        .description("Permanently withdraw an alias hostname.")
        .requiredOption(
            "--expected-generation <generation>",
            "alias's last read reserved generation",
        )
        .requiredOption(
            "--idempotency-key <key>",
            "reuse the same key when retrying this exact request",
        )
        .option("--confirm", "confirm permanent withdrawal")
        .action(async (id, options, command) => {
            requireConfirmation(options.confirm);
            const { client, organizationId } = await open(command);
            show(
                await client.aliases.withdraw(
                    organizationId,
                    id,
                    {
                        expectedGeneration: options.expectedGeneration,
                    },
                    { idempotencyKey: options.idempotencyKey },
                ),
            );
        });

    const domain = program
        .command("domain")
        .description("Attach, verify, inspect, and withdraw external custom domains.");
    domain.command("list <app-id>").action(async (appId, _options, command) => {
        const { client, organizationId } = await open(command);
        show(await client.customDomains.list(organizationId, appId));
    });
    domain
        .command("add <app-id> <hostname>")
        .description(
            "Attach an external custom domain (apex or subdomain) pending DNS TXT verification.",
        )
        .action(async (appId, hostname, _options, command) => {
            const { client, organizationId } = await open(command);
            show(await client.customDomains.create(organizationId, appId, { hostname }));
        });
    domain.command("get <domain-id>").action(async (id, _options, command) => {
        const { client, organizationId } = await open(command);
        show(await client.customDomains.get(organizationId, id));
    });
    domain
        .command("verify <domain-id>")
        .description("Check DNS TXT ownership record and mark the custom domain verified.")
        .action(async (id, _options, command) => {
            const { client, organizationId } = await open(command);
            show(await client.customDomains.verify(organizationId, id));
        });
    domain
        .command("withdraw <domain-id>")
        .description("Withdraw a custom domain (immediately if unbound, or queued if bound).")
        .option(
            "--expected-generation <generation>",
            "required when withdrawing a bound custom domain",
        )
        .option("--idempotency-key <key>", "required when withdrawing a bound custom domain")
        .option("--confirm", "confirm custom domain withdrawal")
        .action(async (id, options, command) => {
            requireConfirmation(options.confirm);
            const { client, organizationId } = await open(command);
            show(
                await client.customDomains.withdraw(
                    organizationId,
                    id,
                    options.expectedGeneration
                        ? { expectedGeneration: options.expectedGeneration }
                        : undefined,
                    options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : undefined,
                ),
            );
        });
}
