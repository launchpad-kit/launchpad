import { pandacss } from "@pandacss/vite";
import pureform from "@pureform/bundler/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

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

export function copyScalarBundle(outputDir: string): string {
    const scalar = packageManifest("@scalar/api-reference");
    const scalarVersion = scalar.version;
    const scalarBundle = path.join(scalar.dir, "dist/browser/standalone.js");
    const scalarOutputDir = path.resolve(
        import.meta.dirname,
        outputDir,
        "public/_scalar",
        scalarVersion,
    );
    mkdirSync(scalarOutputDir, { recursive: true });
    copyFileSync(scalarBundle, path.join(scalarOutputDir, "standalone.js"));
    return scalarVersion;
}

export function sharedUiPlugins() {
    return [
        pureform({
            target: "panda",
            options: { prefix: "pf", pandaPrefix: "pf" },
            prune: false,
        }),
        tanstackRouter({ target: "solid", autoCodeSplitting: true }),
        pandacss({ transform: true }),
    ];
}
