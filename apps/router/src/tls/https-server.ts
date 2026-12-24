import https from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type tls from "node:tls";

export interface TlsDataServerOptions {
    host: string;
    port: number;
    cert: string | Buffer;
    key: string | Buffer;
    sniCallback: (
        servername: string,
        cb: (err: Error | null, ctx?: tls.SecureContext) => void,
    ) => void;
    handler: (request: Request) => Promise<Response>;
    maxBodyBytes?: number;
}

export interface RunningTlsServer {
    host: string;
    port: number;
    close(): Promise<void>;
    closeForce(): void;
}

const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;

async function readIncomingBody(
    req: IncomingMessage,
    maxBytes: number,
): Promise<Buffer | undefined> {
    if (req.method === "GET" || req.method === "HEAD") return undefined;
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        total += buf.length;
        if (total > maxBytes) {
            throw new Error("Body too large");
        }
        chunks.push(buf);
    }
    return chunks.length === 0 ? undefined : Buffer.concat(chunks);
}

function toFetchHeaders(req: IncomingMessage): Headers {
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
            for (const item of value) headers.append(key, item);
        } else {
            headers.set(key, value);
        }
    }
    return headers;
}

async function writeFetchResponse(res: ServerResponse, response: Response): Promise<void> {
    const headers: Record<string, string | string[]> = {};
    response.headers.forEach((value, key) => {
        const existing = headers[key];
        if (existing === undefined) {
            headers[key] = value;
        } else if (Array.isArray(existing)) {
            existing.push(value);
        } else {
            headers[key] = [existing, value];
        }
    });
    res.writeHead(response.status, headers);
    if (!response.body) {
        res.end();
        return;
    }
    const reader = response.body.getReader();
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!res.write(value)) {
                await new Promise<void>((resolve) => res.once("drain", resolve));
            }
        }
        res.end();
    } catch (error) {
        res.destroy(error instanceof Error ? error : new Error(String(error)));
        throw error;
    } finally {
        reader.releaseLock();
    }
}

/**
 * Starts a `node:https` server with dynamic `SNICallback` (verified on Bun via Slice 0 spike)
 * and bridges incoming HTTPS requests to the standard Fetch data-plane handler.
 */
export async function startTlsDataServer(options: TlsDataServerOptions): Promise<RunningTlsServer> {
    const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    const server = https.createServer(
        {
            cert: options.cert,
            key: options.key,
            SNICallback: options.sniCallback,
        },
        (req, res) => {
            void (async () => {
                try {
                    const host = req.headers.host ?? "localhost";
                    const url = `https://${host}${req.url ?? "/"}`;
                    const body = await readIncomingBody(req, maxBodyBytes);
                    const headers = toFetchHeaders(req);
                    if (!headers.has("x-forwarded-proto")) {
                        headers.set("x-forwarded-proto", "https");
                    }
                    const controller = new AbortController();
                    res.once("close", () => {
                        if (!res.writableFinished) controller.abort();
                    });
                    const request = new Request(url, {
                        method: req.method ?? "GET",
                        headers,
                        ...(body ? { body: new Uint8Array(body) } : {}),
                        signal: controller.signal,
                    });
                    const response = await options.handler(request);
                    await writeFetchResponse(res, response);
                } catch (error) {
                    if (!res.headersSent) {
                        const status =
                            error instanceof Error && error.message === "Body too large"
                                ? 413
                                : 500;
                        res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
                        res.end(
                            error instanceof Error && error.message === "Body too large"
                                ? "Payload too large\n"
                                : "Internal error\n",
                        );
                    } else if (!res.destroyed) {
                        res.destroy(error instanceof Error ? error : new Error(String(error)));
                    }
                }
            })();
        },
    );

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(options.port, options.host, () => {
            server.off("error", reject);
            resolve();
        });
    });

    const address = server.address() as AddressInfo;
    return {
        host: options.host,
        port: address.port,
        close() {
            return new Promise<void>((resolve) => {
                server.close(() => resolve());
            });
        },
        closeForce() {
            server.closeAllConnections();
            server.close();
        },
    };
}
