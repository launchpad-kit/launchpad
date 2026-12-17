import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createContext } from "@launchpad-kit/client-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT } from "./errors";
import type { Io } from "./io";
import { run } from "./program";

const KEY = "lp_" + "a".repeat(43);
const CONTROLLER = "https://control.example.com";
const ORG = "11111111-1111-4111-8111-111111111111";
const APP = "22222222-2222-4222-8222-222222222222";
const ARTIFACT = "33333333-3333-4333-8333-333333333333";
const DEP = "44444444-4444-4444-8444-444444444444";

let dir = "";
let work = "";
let requests: Array<{ url: string; method: string; body: unknown }> = [];

const deploymentResponse = {
    id: DEP,
    appId: APP,
    status: "queued",
    desiredState: "active",
    hostname: "web-abcdefghij-deploy.sites.example.com",
    spa: false,
    createdAt: "2026-12-17T00:00:00.000Z",
    finishedAt: null,
    expiresAt: "2026-12-24T00:00:00.000Z",
    failureCode: null,
    failureMessage: null,
};

function makeIo() {
    const out: string[] = [];
    const err: string[] = [];
    const fakeFetch = (async (url: string, init?: RequestInit) => {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        requests.push({ url, method: init?.method ?? "GET", body });
        return new Response(JSON.stringify(deploymentResponse), {
            status: 202,
            headers: { "content-type": "application/json" },
        });
    }) as typeof fetch;
    const context = createContext(
        {
            XDG_CONFIG_HOME: dir,
            LAUNCHPAD_CONTROLLER: CONTROLLER,
            LAUNCHPAD_API_KEY: KEY,
            LAUNCHPAD_ORG: ORG,
        },
        { fetch: fakeFetch },
    );
    const io: Io = {
        context,
        workingDir: work,
        interactive: false,
        out: (t) => out.push(t),
        err: (t) => err.push(t),
        readSecret: async () => "",
        readPasswordFile: async () => "",
        readStdin: async () => "",
        readFile: async () => ({ text: "", mode: 0o600, regular: true }),
        readData: async () => new Uint8Array(),
        createSecretFile: async () => ({ write: async () => {}, remove: async () => {} }),
    };
    return { io, out, err };
}

beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "launchpad-cli-cfg-"));
    work = await fs.mkdtemp(path.join(os.tmpdir(), "launchpad-cli-work-"));
    requests = [];
});

afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(work, { recursive: true, force: true });
});

describe("launchpad app deploy multi-runtime", () => {
    it("keeps the static shorthand payload unchanged when --runtime and --units-file are omitted", async () => {
        const { io } = makeIo();
        const code = await run(
            ["app", "deploy", APP, "--artifact", ARTIFACT, "--spa", "--ttl", "7d"],
            io,
        );
        expect(code).toBe(EXIT.ok);
        expect(requests).toHaveLength(1);
        expect(requests[0]!.body).toEqual({
            artifactId: ARTIFACT,
            spa: true,
            ttl: "7d",
        });
    });

    it("deploys a workerd unit via --runtime workerd", async () => {
        const { io } = makeIo();
        const code = await run(
            [
                "app",
                "deploy",
                APP,
                "--artifact",
                ARTIFACT,
                "--runtime",
                "workerd",
                "--unit",
                "api",
                "--entrypoint",
                "worker.js",
                "--compatibility-date",
                "2026-12-01",
                "--ttl",
                "24h",
            ],
            io,
        );
        expect(code).toBe(EXIT.ok);
        expect(requests).toHaveLength(1);
        expect(requests[0]!.body).toEqual({
            artifactId: ARTIFACT,
            ttl: "24h",
            units: {
                api: {
                    runtime: "workerd",
                    artifactId: ARTIFACT,
                    entrypoint: "worker.js",
                    compatibilityDate: "2026-12-01",
                },
            },
        });
    });

    it("deploys a container unit via --runtime container", async () => {
        const { io } = makeIo();
        const code = await run(
            [
                "app",
                "deploy",
                APP,
                "--artifact",
                ARTIFACT,
                "--runtime",
                "container",
                "--image",
                "ghcr.io/example/api:1.0.0",
                "--port",
                "3000",
                "--scale",
                "always",
                "--idle-timeout-ms",
                "60000",
                "--health-path",
                "/healthz",
                "--memory-mb",
                "512",
                "--cpus",
                "1.5",
            ],
            io,
        );
        expect(code).toBe(EXIT.ok);
        expect(requests).toHaveLength(1);
        expect(requests[0]!.body).toEqual({
            artifactId: ARTIFACT,
            units: {
                web: {
                    runtime: "container",
                    image: "ghcr.io/example/api:1.0.0",
                    port: 3000,
                    scale: "always",
                    idleTimeoutMs: 60000,
                    healthPath: "/healthz",
                    memoryMb: 512,
                    cpus: 1.5,
                },
            },
        });
    });

    it("deploys multiple named units from --units-file", async () => {
        const unitsPath = path.join(work, "units.json");
        await fs.writeFile(
            unitsPath,
            JSON.stringify({
                units: {
                    web: { runtime: "static", spa: true },
                    api: { runtime: "workerd", artifactId: ARTIFACT, entrypoint: "index.js" },
                    jobs: { runtime: "container", image: "ghcr.io/example/jobs:1.0.0", port: 8080 },
                },
            }),
        );
        const { io } = makeIo();
        const code = await run(
            ["app", "deploy", APP, "--artifact", ARTIFACT, "--units-file", "units.json"],
            io,
        );
        expect(code).toBe(EXIT.ok);
        expect(requests).toHaveLength(1);
        expect(requests[0]!.body).toEqual({
            artifactId: ARTIFACT,
            units: {
                web: { runtime: "static", spa: true },
                api: { runtime: "workerd", artifactId: ARTIFACT, entrypoint: "index.js" },
                jobs: { runtime: "container", image: "ghcr.io/example/jobs:1.0.0", port: 8080 },
            },
        });
    });

    it("rejects invalid option combinations and values with exit code 2 without sending a request", async () => {
        const cases: Array<[string[], RegExp]> = [
            [
                [
                    "app",
                    "deploy",
                    APP,
                    "--artifact",
                    ARTIFACT,
                    "--runtime",
                    "workerd",
                    "--units-file",
                    "u.json",
                ],
                /cannot be combined/,
            ],
            [
                ["app", "deploy", APP, "--artifact", ARTIFACT, "--runtime", "container"],
                /--image is required/,
            ],
            [
                ["app", "deploy", APP, "--artifact", ARTIFACT, "--entrypoint", "index.js"],
                /require --runtime workerd/,
            ],
            [
                [
                    "app",
                    "deploy",
                    APP,
                    "--artifact",
                    ARTIFACT,
                    "--runtime",
                    "container",
                    "--image",
                    "img:1",
                    "--port",
                    "70000",
                ],
                /--port must be an integer/,
            ],
            [
                ["app", "deploy", APP, "--artifact", ARTIFACT, "--runtime", "invalid"],
                /--runtime must be static, workerd, or container/,
            ],
            [
                [
                    "app",
                    "deploy",
                    APP,
                    "--artifact",
                    ARTIFACT,
                    "--runtime",
                    "workerd",
                    "--compatibility-date",
                    "not-a-date",
                ],
                /YYYY-MM-DD/,
            ],
        ];
        for (const [argv, pattern] of cases) {
            const { io, err } = makeIo();
            const code = await run(argv, io);
            expect(code, argv.join(" ")).toBe(EXIT.usage);
            expect(err.join(""), argv.join(" ")).toMatch(pattern);
            expect(requests).toHaveLength(0);
        }
    });

    it("preserves a bare unit named units in --units-file", async () => {
        const unitsPath = path.join(work, "bare-units.json");
        await fs.writeFile(unitsPath, JSON.stringify({ units: { runtime: "static", spa: true } }));
        const { io } = makeIo();
        const code = await run(
            ["app", "deploy", APP, "--artifact", ARTIFACT, "--units-file", "bare-units.json"],
            io,
        );
        expect(code).toBe(EXIT.ok);
        expect(requests).toHaveLength(1);
        expect(requests[0]!.body).toEqual({
            artifactId: ARTIFACT,
            units: {
                units: { runtime: "static", spa: true },
            },
        });
    });

    it("rejects --spa with --units-file or non-static --runtime", async () => {
        const unitsPath = path.join(work, "u.json");
        await fs.writeFile(unitsPath, JSON.stringify({ web: { runtime: "static" } }));
        for (const argv of [
            ["app", "deploy", APP, "--artifact", ARTIFACT, "--units-file", "u.json", "--spa"],
            ["app", "deploy", APP, "--artifact", ARTIFACT, "--runtime", "workerd", "--spa"],
        ]) {
            const { io, err } = makeIo();
            const code = await run(argv, io);
            expect(code, argv.join(" ")).toBe(EXIT.usage);
            expect(err.join(""), argv.join(" ")).toMatch(/--spa/);
            expect(requests).toHaveLength(0);
        }
    });

    it("refuses a symlinked --units-file", async () => {
        const target = path.join(work, "real.json");
        const link = path.join(work, "link.json");
        await fs.writeFile(target, JSON.stringify({ web: { runtime: "static" } }));
        await fs.symlink(target, link);
        const { io, err } = makeIo();
        const code = await run(
            ["app", "deploy", APP, "--artifact", ARTIFACT, "--units-file", "link.json"],
            io,
        );
        expect(code).toBe(EXIT.usage);
        expect(err.join("")).toMatch(/regular file/);
        expect(requests).toHaveLength(0);
    });
});
