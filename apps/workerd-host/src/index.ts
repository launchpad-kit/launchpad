import { Command } from "@commander-js/extra-typings";
import { createBlobStore, parseBlobStoreConfig } from "@launchpad-kit/blob-store";
import { createWorkerdProcessManager } from "./runtime";
import { createControlHandler, createDataHandler } from "./server";
import { WorkerStore } from "./store";

function parseListen(raw: string, fallback: { host: string; port: number }) {
    const trimmed = raw.trim();
    if (!trimmed) return fallback;
    const idx = trimmed.lastIndexOf(":");
    if (idx < 1) throw new Error(`Invalid listen address: ${raw}`);
    const host = trimmed.slice(0, idx).replace(/^\[|\]$/g, "");
    const port = Number(trimmed.slice(idx + 1));
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new Error(`Invalid listen port: ${raw}`);
    }
    return { host, port };
}

const program = new Command()
    .name("launchpad-workerd-host")
    .description("Self-hosted workerd runtime host for Launchpad");

program
    .command("serve")
    .description("Start the workerd control plane and isolate data plane")
    .action(async () => {
        const stateFile =
            process.env.LAUNCHPAD_WORKERD_STATE_FILE?.trim() || "/state/workers.sqlite";
        const binary = process.env.LAUNCHPAD_WORKERD_BINARY?.trim() || "/usr/local/bin/workerd";
        const scratchRoot =
            process.env.LAUNCHPAD_WORKERD_SCRATCH_DIR?.trim() || "/tmp/workerd-host";
        const tokenFile = process.env.LAUNCHPAD_WORKERD_TOKEN_FILE?.trim() || undefined;
        const idleTimeoutMs = Number(process.env.LAUNCHPAD_WORKERD_IDLE_TIMEOUT_MS || "300000");
        const control = parseListen(process.env.LAUNCHPAD_WORKERD_CONTROL_LISTEN ?? "", {
            host: "0.0.0.0",
            port: 8788,
        });
        const data = parseListen(process.env.LAUNCHPAD_WORKERD_DATA_LISTEN ?? "", {
            host: "0.0.0.0",
            port: 8787,
        });

        const blobStore = createBlobStore(
            parseBlobStoreConfig(process.env, process.env.LAUNCHPAD_DATA_DIR || "/data"),
        );
        const store = new WorkerStore(stateFile);
        const runtime = createWorkerdProcessManager({
            blobStore,
            binary,
            scratchRoot,
            idleTimeoutMs:
                Number.isFinite(idleTimeoutMs) && idleTimeoutMs >= 1000 ? idleTimeoutMs : 300_000,
        });

        const controlServer = Bun.serve({
            hostname: control.host,
            port: control.port,
            fetch: createControlHandler({ store, runtime, tokenFile }),
        });
        const dataServer = Bun.serve({
            hostname: data.host,
            port: data.port,
            fetch: createDataHandler({ store, runtime }),
        });

        const reaper = setInterval(() => {
            void runtime.reapIdle().catch(() => undefined);
        }, 30_000);
        reaper.unref();

        console.log(
            JSON.stringify({
                event: "workerd-host-ready",
                control: `${control.host}:${control.port}`,
                data: `${data.host}:${data.port}`,
            }),
        );

        const shutdown = async () => {
            clearInterval(reaper);
            controlServer.stop(true);
            dataServer.stop(true);
            await runtime.stopAll();
            store.close();
            process.exit(0);
        };
        process.on("SIGINT", () => void shutdown());
        process.on("SIGTERM", () => void shutdown());
    });

program
    .command("healthcheck")
    .description("Verify that the workerd-host control listener answers /healthz")
    .action(async () => {
        const control = parseListen(process.env.LAUNCHPAD_WORKERD_CONTROL_LISTEN ?? "", {
            host: "0.0.0.0",
            port: 8788,
        });
        const rawHost =
            control.host === "0.0.0.0" || control.host === "::" ? "127.0.0.1" : control.host;
        const host = rawHost.includes(":") ? `[${rawHost}]` : rawHost;
        const res = await fetch(`http://${host}:${control.port}/healthz`, {
            signal: AbortSignal.timeout(3000),
        });
        process.exit(res.ok ? 0 : 1);
    });

await program.parseAsync();
