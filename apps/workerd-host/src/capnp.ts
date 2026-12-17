const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export function capnpString(value: string): string {
    if (value.includes("\0")) {
        throw new Error("Cap'n Proto string cannot contain NUL bytes.");
    }
    let out = '"';
    for (const ch of value) {
        if (ch === "\\") out += "\\\\";
        else if (ch === '"') out += '\\"';
        else if (ch === "\n") out += "\\n";
        else if (ch === "\r") out += "\\r";
        else if (ch === "\t") out += "\\t";
        else out += ch;
    }
    return `${out}"`;
}

export interface WorkerdConfigInput {
    port: number;
    entrypoint: string;
    moduleFile: string;
    compatibilityDate: string;
    env: Record<string, string>;
}

/**
 * Generates a self-contained Cap'n Proto configuration for a single isolated `workerd serve`
 * process listening on loopback `127.0.0.1:<port>`.
 */
export function renderWorkerdConfig(input: WorkerdConfigInput): string {
    if (!Number.isInteger(input.port) || input.port < 1024 || input.port > 65_535) {
        throw new Error("Invalid workerd loopback port.");
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.compatibilityDate)) {
        throw new Error("Invalid workerd compatibilityDate.");
    }
    const bindings: string[] = [];
    for (const [name, value] of Object.entries(input.env)) {
        if (!ENV_NAME.test(name)) {
            throw new Error(`Invalid environment binding name "${name}".`);
        }
        bindings.push(`    (name = ${capnpString(name)}, text = ${capnpString(value)})`);
    }
    const bindingsBlock =
        bindings.length > 0 ? `  bindings = [\n${bindings.join(",\n")}\n  ],\n` : "";

    return [
        'using Workerd = import "/workerd/workerd.capnp";',
        "",
        "const config :Workerd.Config = (",
        "  services = [",
        '    (name = "main", worker = .mainWorker),',
        "  ],",
        "  sockets = [",
        `    (name = "http", address = ${capnpString(`127.0.0.1:${input.port}`)}, http = (), service = "main"),`,
        "  ],",
        ");",
        "",
        "const mainWorker :Workerd.Worker = (",
        "  modules = [",
        `    (name = ${capnpString(input.entrypoint)}, esModule = embed ${capnpString(input.moduleFile)}),`,
        "  ],",
        `  compatibilityDate = ${capnpString(input.compatibilityDate)},`,
        bindingsBlock.trimEnd(),
        ");",
        "",
    ]
        .filter((line, idx, arr) => !(line === "" && arr[idx - 1] === ""))
        .join("\n");
}
