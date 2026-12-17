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
    activeRequests: number;
    updatedAt: string;
}

export interface AcquiredWorker {
    origin: string;
    release: () => void;
}

export interface WorkerRuntimeManager {
    acquire(record: WorkerRecord, signal?: AbortSignal): Promise<AcquiredWorker>;
    withWorkerLock<T>(
        workerId: string,
        fn: (ctx: { stop: () => Promise<void> }) => Promise<T>,
    ): Promise<T>;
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

async function terminateProcess(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
    try {
        if (proc.exitCode !== null) return;
        proc.kill("SIGTERM");
        await Promise.race([proc.exited, Bun.sleep(2000)]);
        if (proc.exitCode === null) {
            proc.kill("SIGKILL");
            await proc.exited.catch(() => undefined);
        }
    } catch {
        // Process already exited.
    }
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
    const scratchRoot = path.resolve(options.scratchRoot);
    const running = new Map<string, RunningWorker>();
    const locks = new Map<string, Promise<unknown>>();
    const startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
    const shutdownController = new AbortController();
    let shuttingDown = false;

    function runLocked<T>(workerId: string, fn: () => Promise<T>): Promise<T> {
        const previous = locks.get(workerId) ?? Promise.resolve();
        const next = previous.then(fn, fn);
        const settled = next.then(
            () => undefined,
            () => undefined,
        );
        locks.set(workerId, settled);
        void settled.then(() => {
            if (locks.get(workerId) === settled) locks.delete(workerId);
        });
        return next;
    }

    function withWorkerLock<T>(
        workerId: string,
        fn: (ctx: { stop: () => Promise<void> }) => Promise<T>,
    ): Promise<T> {
        return runLocked(workerId, () => fn({ stop: () => stopOne(workerId) }));
    }

    async function stopOne(workerId: string): Promise<void> {
        const existing = running.get(workerId);
        if (!existing) return;
        running.delete(workerId);
        await terminateProcess(existing.proc);
        await fs.rm(existing.workDir, { recursive: true, force: true }).catch(() => undefined);
    }

    async function startWorker(record: WorkerRecord, signal?: AbortSignal): Promise<RunningWorker> {
        if (shuttingDown) {
            throw new Error("workerd-host is shutting down.");
        }
        const combinedSignal = signal
            ? AbortSignal.any([signal, shutdownController.signal])
            : shutdownController.signal;
        combinedSignal.throwIfAborted();

        const obj = await options.blobStore.get(record.bundleKey, combinedSignal);
        if (!obj) {
            throw new Error(`Worker bundle not found in BlobStore: ${record.bundleKey}`);
        }
        const bytes = await new Response(obj.body).arrayBuffer();
        const workDir = path.join(
            scratchRoot,
            `worker-${record.workerId}-${Date.now().toString(36)}`,
        );
        await fs.mkdir(workDir, { recursive: true, mode: 0o700 });
        const moduleName = "worker.mjs";
        const modulePath = path.join(workDir, moduleName);
        const configPath = path.join(workDir, "config.capnp");
        let proc: ReturnType<typeof Bun.spawn> | undefined;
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
            combinedSignal.throwIfAborted();
            proc = Bun.spawn([options.binary, "serve", configPath], {
                cwd: workDir,
                stdin: "ignore",
                stdout: "ignore",
                stderr: "ignore",
                env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" },
            });
            await waitForLoopbackReady(port, proc, startupTimeoutMs, combinedSignal);
            const entry: RunningWorker = {
                workerId: record.workerId,
                port,
                workDir,
                proc,
                lastUsedAt: Date.now(),
                activeRequests: 0,
                updatedAt: record.updatedAt,
            };
            running.set(record.workerId, entry);
            void proc.exited.then(() => {
                if (running.get(record.workerId) === entry) {
                    running.delete(record.workerId);
                }
                void fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
            });
            return entry;
        } catch (error) {
            if (proc) await terminateProcess(proc);
            await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
            throw error;
        }
    }

    function makeLease(entry: RunningWorker): AcquiredWorker {
        entry.activeRequests++;
        entry.lastUsedAt = Date.now();
        let released = false;
        return {
            origin: `http://127.0.0.1:${entry.port}`,
            release: () => {
                if (released) return;
                released = true;
                entry.activeRequests = Math.max(0, entry.activeRequests - 1);
                entry.lastUsedAt = Date.now();
            },
        };
    }

    return {
        withWorkerLock,

        async acquire(record, signal) {
            if (shuttingDown) {
                throw new Error("workerd-host is shutting down.");
            }
            const fast = running.get(record.workerId);
            if (fast && fast.updatedAt === record.updatedAt && fast.proc.exitCode === null) {
                return makeLease(fast);
            }
            return withWorkerLock(record.workerId, async () => {
                if (shuttingDown) {
                    throw new Error("workerd-host is shutting down.");
                }
                const current = running.get(record.workerId);
                if (
                    current &&
                    current.updatedAt === record.updatedAt &&
                    current.proc.exitCode === null
                ) {
                    return makeLease(current);
                }
                if (current) {
                    await stopOne(record.workerId);
                }
                const started = await startWorker(record, signal);
                return makeLease(started);
            });
        },

        async stop(workerId) {
            await withWorkerLock(workerId, () => stopOne(workerId));
        },

        async reapIdle(now = Date.now()) {
            let reaped = 0;
            for (const [id, entry] of [...running.entries()]) {
                if (entry.activeRequests === 0 && now - entry.lastUsedAt >= options.idleTimeoutMs) {
                    await withWorkerLock(id, async () => {
                        const latest = running.get(id);
                        if (
                            latest === entry &&
                            latest.activeRequests === 0 &&
                            now - latest.lastUsedAt >= options.idleTimeoutMs
                        ) {
                            await stopOne(id);
                            reaped++;
                        }
                    });
                }
            }
            return reaped;
        },

        async stopAll() {
            shuttingDown = true;
            shutdownController.abort();
            await Promise.allSettled([...locks.values()]);
            const ids = [...running.keys()];
            await Promise.all(ids.map((id) => stopOne(id)));
        },
    };
}
