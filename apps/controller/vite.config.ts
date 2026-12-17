import pureform from "@pureform/bundler/vite";
import solid from "@solidjs/vite-plugin";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { defineConfig } from "vite";

// Scalar's single-file browser bundle, published from this origin so no
// third-party script ever runs next to the session cookie. The version is pinned
// by the lockfile; only the one file is copied.
function packageManifest(name: string): { dir: string; version: string } {
    let dir = path.dirname(createRequire(import.meta.url).resolve(name));
    for (;;) {
        const file = path.join(dir, "package.json");
        if (existsSync(file)) {
            const manifest = JSON.parse(readFileSync(file, "utf8")) as {
                name?: string;
                version: string;
            };
            if (manifest.name === name) return { dir, version: manifest.version };
        }
        const parent = path.dirname(dir);
        if (parent === dir) throw new Error(`Cannot find the package root of ${name}`);
        dir = parent;
    }
}

const scalar = packageManifest("@scalar/api-reference");
const scalarVersion = scalar.version;
const scalarBundle = path.join(scalar.dir, "dist/browser/standalone.js");
const scalarOutputDir = path.resolve(import.meta.dirname, ".output/public/_scalar", scalarVersion);
mkdirSync(scalarOutputDir, { recursive: true });
copyFileSync(scalarBundle, path.join(scalarOutputDir, "standalone.js"));

export default defineConfig({
    define: { __SCALAR_VERSION__: JSON.stringify(scalarVersion) },
    // The server runs on Bun and imports `bun` (Bun SQL) from the workspace sources it
    // bundles. Node-based builds (CI) cannot resolve it, so it stays a run-time import.
    ssr: { external: ["bun"] },
    optimizeDeps: { rolldownOptions: { external: ["bun", /^bun:/] } },
    build: {
        target: "esnext",
        rolldownOptions: { external: ["bun", /^bun:/] },
    },
    plugins: [
        pureform({
            target: "css",
            options: { prefix: "pf", tokenPrefix: "pf" },
            prune: false,
        }),
        tanstackRouter({ target: "solid", autoCodeSplitting: true }),
        solid({
            start: {
                middleware: "./src/middleware.ts",
                serverRenderSetup: "./src/setup.tsx",
                renderMode: "async",
            },
            ssr: true,
            serverFunctions: { endpoint: "/_serverFn" },
        }),
    ],
});
