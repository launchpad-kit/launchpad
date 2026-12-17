import type { BlobStore } from "@launchpad-kit/blob-store";
import { promises as fs } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { renderWorkerdConfig } from "./capnp";
import type { WorkerRecord } from "./store";

export interface RunningWorker {
    workerId: string;
    port: number;
    workDir: string;
    proc: ReturnType<typeof Bun.spawn>;
    lastUsedAt: number;
    updatedAt: string;
}

export interface WorkerRuntimeManager {
    ensureRunning(record: WorkerRecord, signal?: AbortSignal): Promise<{ origin: string }>;
    stop(workerId: string): Promise<void>;
    reapIdle(now?: number): Promise<number>;
    stopAll(): Promise<void>;
}

export interface WorkerdManagerOptions {
    blobStore: BlobStore;
    binary: string;
    scratchRoot: string;
    idleTimeoutMs: number;
    startupTimeoutMs?: number;
}

async function allocateLoopbackPort(): Promise<number> {
    return await new Promise<number>((resolve, reject) => {
        const server = createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const addr = server.address() as AddressInfo;
            server.close(() => resolve(addr.port));
        });
    });
}

async function waitForLoopbackReady(
    port: number,
    proc: ReturnType<typeof Bun.spawn>,
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let exited = false;
    void proc.exited.then(() => {
        exited = true;
    });
    while (Date.now() < deadline) {
        signal?.throwIfAborted();
        if (exited) {
            throw new Error("workerd process exited before listening.");
        }
        try {
            const conn = await Bun.connect({
                hostname: "127.0.0.1",
                port,
                socket: {
                    data() {},
                    open(socket) {
                        socket.end();
                    },
                },
            });
            conn.end();
            return;
        } catch {
            await Bun.sleep(50);
        }
    }
    throw new Error("Timed out waiting for workerd isolate to listen.");
}

export function createWorkerdProcessManager(options: WorkerdManagerOptions): WorkerRuntimeManager {
    const running = new Map<string, RunningWorker>();
    const starting = new Map<string, Promise<RunningWorker>>();
    const startupTimeoutMs = options.startupTimeoutMs ?? 10_000;

    async function stopOne(workerId: string): Promise<void> {
        const existing = running.get(workerId);
        if (!existing) return;
        running.delete(workerId);
        try {
            existing.proc.kill("SIGTERM");
            await Promise.race([existing.proc.exited, Bun.sleep(2000)]);
            if (existing.proc.exitCode === null) {
                existing.proc.kill("SIGKILL");
                await existing.proc.exited.catch(() => undefined);
            }
        } catch {
            // Process already exited.
        }
        await fs.rm(existing.workDir, { recursive: true, force: true }).catch(() => undefined);
    }

    async function startWorker(record: WorkerRecord, signal?: AbortSignal): Promise<RunningWorker> {
        const obj = await options.blobStore.get(record.bundleKey, signal);
        if (!obj) {
            throw new Error(`Worker bundle not found in BlobStore: ${record.bundleKey}`);
        }
        const bytes = await new Response(obj.body).arrayBuffer();
        const workDir = path.join(
            options.scratchRoot,
            `worker-${record.workerId}-${Date.now().toString(36)}`,
        );
        await fs.mkdir(workDir, { recursive: true, mode: 0o700 });
        const moduleName = "worker.mjs";
        const modulePath = path.join(workDir, moduleName);
        const configPath = path.join(workDir, "config.capnp");
        try {
            await fs.writeFile(modulePath, new Uint8Array(bytes), { mode: 0o600 });
            const port = await allocateLoopbackPort();
            const capnp = renderWorkerdConfig({
                port,
                entrypoint: record.entrypoint,
                moduleFile: moduleName,
                compatibilityDate: record.compatibilityDate,
                env: record.env,
            });
            await fs.writeFile(configPath, capnp, { mode: 0o600 });
            const proc = Bun.spawn([options.binary, "serve", configPath], {
                cwd: workDir,
                stdin: "ignore",
                stdout: "ignore",
                stderr: "pipe",
                env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" },
            });
            await waitForLoopbackReady(port, proc, startupTimeoutMs, signal);
            const entry: RunningWorker = {
                workerId: record.workerId,
                port,
                workDir,
                proc,
                lastUsedAt: Date.now(),
                updatedAt: record.updatedAt,
            };
            running.set(record.workerId, entry);
            void proc.exited.then(() => {
                if (running.get(record.workerId) === entry) {
                    running.delete(record.workerId);
                }
            });
            return entry;
        } catch (error) {
            await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
            throw error;
        }
    }

    return {
        async ensureRunning(record, signal) {
            const current = running.get(record.workerId);
            if (
                current &&
                current.updatedAt === record.updatedAt &&
                current.proc.exitCode === null
            ) {
                current.lastUsedAt = Date.now();
                return { origin: `http://127.0.0.1:${current.port}` };
            }
            if (current) {
                await stopOne(record.workerId);
            }
            let inflight = starting.get(record.workerId);
            if (!inflight) {
                inflight = startWorker(record, signal).finally(() => {
                    starting.delete(record.workerId);
                });
                starting.set(record.workerId, inflight);
            }
            const started = await inflight;
            started.lastUsedAt = Date.now();
            return { origin: `http://127.0.0.1:${started.port}` };
        },

        async stop(workerId) {
            const inflight = starting.get(workerId);
            if (inflight) {
                await inflight.catch(() => undefined);
            }
            await stopOne(workerId);
        },

        async reapIdle(now = Date.now()) {
            let reaped = 0;
            for (const [id, entry] of running.entries()) {
                if (now - entry.lastUsedAt >= options.idleTimeoutMs) {
                    await stopOne(id);
                    reaped++;
                }
            }
            return reaped;
        },

        async stopAll() {
            const ids = [...running.keys()];
            await Promise.all(ids.map((id) => stopOne(id)));
        },
    };
}
