import solid from "@solidjs/vite-plugin";
import { existsSync, renameSync } from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import { sharedUiPlugins } from "./vite.config.shared.ts";

const repoRoot = path.resolve(import.meta.dirname, "../..");

function mockBrowserAliasesPlugin(): Plugin {
    const fileReplacements = new Map<string, string>([
        [
            path.resolve(import.meta.dirname, "src/server/runtime.ts"),
            path.resolve(import.meta.dirname, "src/mock/runtime.mock.ts"),
        ],
        [
            path.resolve(import.meta.dirname, "src/server/auth-session.ts"),
            path.resolve(import.meta.dirname, "src/mock/auth-session.mock.ts"),
        ],
        [
            path.resolve(repoRoot, "packages/database/src/index.ts"),
            path.resolve(repoRoot, "packages/database/src/browser.ts"),
        ],
        [
            path.resolve(repoRoot, "packages/auth/src/index.ts"),
            path.resolve(repoRoot, "packages/auth/src/browser.ts"),
        ],
        [
            path.resolve(repoRoot, "packages/services/src/index.ts"),
            path.resolve(repoRoot, "packages/services/src/browser.ts"),
        ],
        [
            path.resolve(repoRoot, "packages/services/src/deployment-recovery.ts"),
            path.resolve(repoRoot, "packages/services/src/deployment-recovery.browser.ts"),
        ],
        [
            path.resolve(repoRoot, "packages/services/src/artifacts.ts"),
            path.resolve(repoRoot, "packages/services/src/artifacts.browser.ts"),
        ],
    ]);

    return {
        name: "launchpad-mock-spa-aliases",
        enforce: "pre",
        async resolveId(source, importer, options) {
            if (!importer) return null;
            const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
            if (resolved?.id && fileReplacements.has(resolved.id)) {
                return fileReplacements.get(resolved.id)!;
            }
            return null;
        },
    };
}

function mockHtmlEntryPlugin(): Plugin {
    let outDir = path.resolve(import.meta.dirname, "dist-mock");
    return {
        name: "launchpad-mock-html-entry",
        configResolved(config) {
            outDir = path.resolve(config.root, config.build.outDir);
        },
        configureServer(server) {
            server.middlewares.use((req, _res, next) => {
                const pathname = req.url?.split("?", 1)[0];
                if (
                    pathname === "/" ||
                    (pathname &&
                        !pathname.includes(".") &&
                        !pathname.startsWith("/@") &&
                        !pathname.startsWith("/src/"))
                ) {
                    req.url = "/mock.html";
                }
                next();
            });
        },
        closeBundle() {
            const src = path.join(outDir, "mock.html");
            const dst = path.join(outDir, "index.html");
            if (existsSync(src)) {
                renameSync(src, dst);
            }
        },
    };
}

export default defineConfig({
    define: {
        __SCALAR_VERSION__: JSON.stringify("mock"),
        __MOCK_MODE__: JSON.stringify(true),
        "process.env": "{}",
    },
    optimizeDeps: {
        exclude: ["@electric-sql/pglite"],
    },
    build: {
        target: "esnext",
        outDir: "dist-mock",
        emptyOutDir: true,
        rolldownOptions: {
            input: path.resolve(import.meta.dirname, "mock.html"),
        },
    },
    plugins: [
        mockBrowserAliasesPlugin(),
        mockHtmlEntryPlugin(),
        ...sharedUiPlugins(),
        solid({ ssr: false }),
    ],
});
