import type { Command } from "@commander-js/extra-typings";
import {
    appClient,
    ClientCoreError,
    requireConfirmation,
    workspaceContext,
} from "@launchpad-kit/client-core";
import {
    SETTING_CHILD_POLICIES,
    type InspectedSetting,
    type SettingChildPolicyName,
    type SettingsList,
    type UpdateSettingInput,
} from "@launchpad-kit/sdk";
import {
    type ActionDeps,
    addSessionOptions,
    describeAction,
    printer,
    runAction,
    type SharedOptions,
} from "./session-actions";
import { text } from "./table";

const bad = (message: string) => new ClientCoreError("bad-input", message);

function parseSettingValue(raw: string): unknown {
    if (raw === "null") return null;
    if (raw === "true") return true;
    if (raw === "false") return false;
    if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(raw)) {
        const n = Number(raw);
        if (Number.isFinite(n)) return n;
    }
    if ((raw.startsWith("{") && raw.endsWith("}")) || (raw.startsWith("[") && raw.endsWith("]"))) {
        try {
            return JSON.parse(raw);
        } catch {
            // Fall through to string literal.
        }
    }
    return raw;
}

function usesSessionOptions(options: SharedOptions): boolean {
    return Boolean(
        options.controller !== undefined ||
        options.email !== undefined ||
        options.passwordFile !== undefined ||
        options.keep,
    );
}

function parseChildPolicy(raw: string | undefined): SettingChildPolicyName | undefined {
    if (raw === undefined) return undefined;
    if (!(SETTING_CHILD_POLICIES as readonly string[]).includes(raw)) {
        throw bad(`--child-policy must be one of: ${SETTING_CHILD_POLICIES.join(", ")}.`);
    }
    return raw as SettingChildPolicyName;
}

function formatSettingsTable(list: SettingsList): string {
    if (list.items.length === 0) return "No visible settings.";
    return text([
        ["KEY", "VALUE", "SOURCE", "CHILD POLICY", "EDITABLE"],
        ...list.items.map((s) => [
            s.meta.key,
            JSON.stringify(s.effectiveValue),
            s.source,
            s.effectiveChildPolicy,
            s.editable ? "yes" : "no",
        ]),
    ]);
}

function formatSettingLine(setting: InspectedSetting): string {
    return `${setting.meta.key} = ${JSON.stringify(setting.effectiveValue)} (source: ${setting.source}, childPolicy: ${setting.effectiveChildPolicy})`;
}

export function addSettingsCommands(
    program: Command<any, any, any>,
    deps: ActionDeps,
    wants: (command: Command<any, any, any>) => { json?: boolean; profile?: string },
) {
    const { io } = deps;
    const print = printer(io, wants);
    const workingDir = io.workingDir ?? process.cwd();

    const settings = program
        .command("settings")
        .description("Inspect and manage hierarchical runtime settings.");

    const openScoped = async (command: Command<any, any, any>, org?: string) => {
        const { profile } = wants(command);
        const workspace = await workspaceContext(io.context, {
            workingDir,
            profile,
            organization: org,
        });
        return appClient(workspace.context, workspace.profile);
    };

    const validateScopeFlags = (options: { global?: boolean; project?: string; app?: string }) => {
        if (options.global && (options.project || options.app)) {
            throw bad("--global cannot be combined with --project or --app.");
        }
        if (options.app && !options.project) {
            throw bad("--app requires --project.");
        }
    };

    addSessionOptions(
        settings
            .command("list")
            .description(
                describeAction(
                    "List runtime settings for global (with --global), organization, project, or app scope.",
                    "GET /settings",
                ),
            )
            .option("--global", "inspect global instance settings (operator session)")
            .option("--project <id>", "inspect project settings")
            .option("--app <id>", "inspect app settings (requires --project)"),
        { org: false, write: false },
    )
        .option("--org <org>", "organization id or slug")
        .action(
            async (
                options: SharedOptions & {
                    global?: boolean;
                    org?: string;
                    project?: string;
                    app?: string;
                },
                command,
            ) => {
                validateScopeFlags(options);
                if (options.global) {
                    await runAction(
                        deps,
                        command,
                        { write: false, org: false, needsFresh: false },
                        options,
                        async ({ client }) => {
                            const result = await client.use("GET", "/settings", (c, signal) =>
                                c.settings.listGlobal({ signal }),
                            );
                            print(command, result, () => formatSettingsTable(result));
                        },
                    );
                    return;
                }
                if (usesSessionOptions(options)) {
                    await runAction(
                        deps,
                        command,
                        { write: false, org: true, needsFresh: false },
                        options,
                        async ({ client, organization }) => {
                            const path = options.app
                                ? `/organizations/${encodeURIComponent(organization)}/projects/${encodeURIComponent(options.project!)}/apps/${encodeURIComponent(options.app)}/settings`
                                : options.project
                                  ? `/organizations/${encodeURIComponent(organization)}/projects/${encodeURIComponent(options.project)}/settings`
                                  : `/organizations/${encodeURIComponent(organization)}/settings`;
                            const result = await client.use("GET", path, (c, signal) =>
                                options.app
                                    ? c.settings.listApp(
                                          organization,
                                          options.project!,
                                          options.app,
                                          {
                                              signal,
                                          },
                                      )
                                    : options.project
                                      ? c.settings.listProject(organization, options.project, {
                                            signal,
                                        })
                                      : c.settings.listOrganization(organization, { signal }),
                            );
                            print(command, result, () => formatSettingsTable(result));
                        },
                    );
                    return;
                }
                const { client, organizationId } = await openScoped(command, options.org);
                const result = options.app
                    ? await client.settings.listApp(organizationId, options.project!, options.app)
                    : options.project
                      ? await client.settings.listProject(organizationId, options.project)
                      : await client.settings.listOrganization(organizationId);
                print(command, result, () => formatSettingsTable(result));
            },
        );

    addSessionOptions(
        settings
            .command("set")
            .argument("<key>", "setting key (e.g. deployments.maxPerApp)")
            .argument("[value]", "setting value (parsed as boolean, number, JSON, or string)")
            .description(
                describeAction(
                    "Set a runtime setting override and/or child policy.",
                    "PATCH /settings/:key",
                ),
            )
            .option("--global", "update global instance setting (operator session)")
            .option("--project <id>", "update project setting")
            .option("--app <id>", "update app setting (requires --project)")
            .option(
                "--child-policy <policy>",
                `child scope policy (${SETTING_CHILD_POLICIES.join(", ")})`,
            ),
        { org: false, write: true },
    )
        .option("--org <org>", "organization id or slug")
        .action(
            async (
                key: string,
                rawValue: string | undefined,
                options: SharedOptions & {
                    global?: boolean;
                    org?: string;
                    project?: string;
                    app?: string;
                    childPolicy?: string;
                },
                command,
            ) => {
                validateScopeFlags(options);
                const childPolicy = parseChildPolicy(options.childPolicy);
                if (rawValue === undefined && childPolicy === undefined) {
                    throw bad("Provide a <value>, --child-policy, or both.");
                }
                const input: UpdateSettingInput = {
                    ...(rawValue !== undefined ? { value: parseSettingValue(rawValue) } : {}),
                    ...(childPolicy !== undefined ? { childPolicy } : {}),
                };
                if (options.global) {
                    await runAction(
                        deps,
                        command,
                        { write: true, org: false, needsFresh: true },
                        options,
                        async ({ client }) => {
                            const result = await client.use(
                                "PATCH",
                                `/settings/${encodeURIComponent(key)}`,
                                (c, signal) => c.settings.updateGlobal(key, input, { signal }),
                            );
                            print(command, result, () => formatSettingLine(result));
                        },
                    );
                    return;
                }
                if (usesSessionOptions(options)) {
                    await runAction(
                        deps,
                        command,
                        { write: true, org: true, needsFresh: false },
                        options,
                        async ({ client, organization }) => {
                            const path = options.app
                                ? `/organizations/${encodeURIComponent(organization)}/projects/${encodeURIComponent(options.project!)}/apps/${encodeURIComponent(options.app)}/settings/${encodeURIComponent(key)}`
                                : options.project
                                  ? `/organizations/${encodeURIComponent(organization)}/projects/${encodeURIComponent(options.project)}/settings/${encodeURIComponent(key)}`
                                  : `/organizations/${encodeURIComponent(organization)}/settings/${encodeURIComponent(key)}`;
                            const result = await client.use("PATCH", path, (c, signal) =>
                                options.app
                                    ? c.settings.updateApp(
                                          organization,
                                          options.project!,
                                          options.app,
                                          key,
                                          input,
                                          { signal },
                                      )
                                    : options.project
                                      ? c.settings.updateProject(
                                            organization,
                                            options.project,
                                            key,
                                            input,
                                            { signal },
                                        )
                                      : c.settings.updateOrganization(organization, key, input, {
                                            signal,
                                        }),
                            );
                            print(command, result, () => formatSettingLine(result));
                        },
                    );
                    return;
                }
                requireConfirmation(options.confirm);
                const { client, organizationId } = await openScoped(command, options.org);
                const result = options.app
                    ? await client.settings.updateApp(
                          organizationId,
                          options.project!,
                          options.app,
                          key,
                          input,
                      )
                    : options.project
                      ? await client.settings.updateProject(
                            organizationId,
                            options.project,
                            key,
                            input,
                        )
                      : await client.settings.updateOrganization(organizationId, key, input);
                print(command, result, () => formatSettingLine(result));
            },
        );

    addSessionOptions(
        settings
            .command("reset")
            .argument("<key>", "setting key to reset at this scope")
            .description(
                describeAction(
                    "Reset a runtime setting override at the selected scope.",
                    "DELETE /settings/:key",
                ),
            )
            .option("--global", "reset global instance setting (operator session)")
            .option("--project <id>", "reset project setting")
            .option("--app <id>", "reset app setting (requires --project)"),
        { org: false, write: true },
    )
        .option("--org <org>", "organization id or slug")
        .action(
            async (
                key: string,
                options: SharedOptions & {
                    global?: boolean;
                    org?: string;
                    project?: string;
                    app?: string;
                },
                command,
            ) => {
                validateScopeFlags(options);
                if (options.global) {
                    await runAction(
                        deps,
                        command,
                        { write: true, org: false, needsFresh: true },
                        options,
                        async ({ client }) => {
                            const result = await client.use(
                                "DELETE",
                                `/settings/${encodeURIComponent(key)}`,
                                (c, signal) => c.settings.resetGlobal(key, { signal }),
                            );
                            print(command, result, () => formatSettingLine(result));
                        },
                    );
                    return;
                }
                if (usesSessionOptions(options)) {
                    await runAction(
                        deps,
                        command,
                        { write: true, org: true, needsFresh: false },
                        options,
                        async ({ client, organization }) => {
                            const path = options.app
                                ? `/organizations/${encodeURIComponent(organization)}/projects/${encodeURIComponent(options.project!)}/apps/${encodeURIComponent(options.app)}/settings/${encodeURIComponent(key)}`
                                : options.project
                                  ? `/organizations/${encodeURIComponent(organization)}/projects/${encodeURIComponent(options.project)}/settings/${encodeURIComponent(key)}`
                                  : `/organizations/${encodeURIComponent(organization)}/settings/${encodeURIComponent(key)}`;
                            const result = await client.use("DELETE", path, (c, signal) =>
                                options.app
                                    ? c.settings.resetApp(
                                          organization,
                                          options.project!,
                                          options.app,
                                          key,
                                          { signal },
                                      )
                                    : options.project
                                      ? c.settings.resetProject(
                                            organization,
                                            options.project,
                                            key,
                                            { signal },
                                        )
                                      : c.settings.resetOrganization(organization, key, { signal }),
                            );
                            print(command, result, () => formatSettingLine(result));
                        },
                    );
                    return;
                }
                requireConfirmation(options.confirm);
                const { client, organizationId } = await openScoped(command, options.org);
                const result = options.app
                    ? await client.settings.resetApp(
                          organizationId,
                          options.project!,
                          options.app,
                          key,
                      )
                    : options.project
                      ? await client.settings.resetProject(organizationId, options.project, key)
                      : await client.settings.resetOrganization(organizationId, key);
                print(command, result, () => formatSettingLine(result));
            },
        );
}
