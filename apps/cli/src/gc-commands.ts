import type { Command } from "@commander-js/extra-typings";
import { ClientCoreError } from "@launchpad-kit/client-core";
import { gcDurationSchema, type TriggerGcInput } from "@launchpad-kit/sdk";
import {
    type ActionDeps,
    addSessionOptions,
    describeAction,
    printer,
    runAction,
    type SharedOptions,
} from "./session-actions";

const bad = (message: string) => new ClientCoreError("bad-input", message);

export function addGcCommands(
    program: Command<any, any, any>,
    deps: ActionDeps,
    wants: (command: Command<any, any, any>) => { json?: boolean },
) {
    const { io } = deps;
    const print = printer(io, wants);

    const gc = program
        .command("gc")
        .description("Instance garbage collection (the instance operator's session, not a key).");

    addSessionOptions(
        gc
            .command("run")
            .description(
                describeAction(
                    "Run garbage collection on demand: queue expired deployments, collect eligible artifacts, and sweep orphan files (instance operator only).",
                    "POST /gc",
                ),
            )
            .option(
                "--artifact-retention <duration>",
                'override artifact retention window (e.g. "0s", "1h", "7d")',
            )
            .option(
                "--rollback-retention <duration>",
                'override rollback retention window (e.g. "0s", "1h", "7d")',
            )
            .option(
                "--ignore-retention",
                "collect all unreferenced artifacts immediately (shorthand for --artifact-retention 0s)",
            ),
        { org: false, write: true },
    ).action(
        async (
            options: SharedOptions & {
                artifactRetention?: string;
                rollbackRetention?: string;
                ignoreRetention?: boolean;
            },
            command,
        ) => {
            const body: TriggerGcInput = {};
            await runAction(
                deps,
                command,
                {
                    write: true,
                    org: false,
                    needsFresh: false,
                    validate: () => {
                        if (options.ignoreRetention && options.artifactRetention !== undefined) {
                            throw bad(
                                "Pass either --ignore-retention or --artifact-retention, not both.",
                            );
                        }
                        if (options.ignoreRetention) {
                            body.artifactRetention = "0s";
                        } else if (options.artifactRetention !== undefined) {
                            if (!gcDurationSchema.safeParse(options.artifactRetention).success) {
                                throw bad(
                                    '--artifact-retention must be "0s" or a positive duration (e.g. 1h, 7d).',
                                );
                            }
                            body.artifactRetention = options.artifactRetention;
                        }
                        if (options.rollbackRetention !== undefined) {
                            if (!gcDurationSchema.safeParse(options.rollbackRetention).success) {
                                throw bad(
                                    '--rollback-retention must be "0s" or a positive duration (e.g. 1h, 7d).',
                                );
                            }
                            body.rollbackRetention = options.rollbackRetention;
                        }
                    },
                },
                options,
                async ({ client }) => {
                    const result = await client.use("POST", "/gc", (c, signal) =>
                        c.gc.run(body, { signal }),
                    );
                    print(
                        command,
                        result,
                        () =>
                            `GC complete: ${result.artifactsCollected} artifact(s) collected, ` +
                            `${result.expiredDeploymentsQueued} expired deployment(s) queued, ` +
                            `${result.orphanFilesRemoved} orphan file(s) removed, ` +
                            `${result.orphanFilesRestored} restored.`,
                    );
                },
            );
        },
    );
}
