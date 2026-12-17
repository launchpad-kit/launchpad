import solid from "@solidjs/vite-plugin";
import { existsSync, renameSync } from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import { sharedUiPlugins } from "./vite.config.shared.ts";

function mockServerFunctionsAliasPlugin(): Plugin {
    const replacements = new Map<string, string>([
        [
            path.resolve(import.meta.dirname, "src/server/data.ts"),
            path.resolve(import.meta.dirname, "src/mock/data.mock.ts"),
        ],
        [
            path.resolve(import.meta.dirname, "src/server/session.ts"),
            path.resolve(import.meta.dirname, "src/mock/session.mock.ts"),
        ],
    ]);
    return {
        name: "launchpad-mock-spa-aliases",
        enforce: "pre",
        async resolveId(source, importer, options) {
            if (!importer) return null;
            const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
            if (resolved?.id && replacements.has(resolved.id)) {
                return replacements.get(resolved.id)!;
            }
            return null;
        },
    };
}

function mockHtmlEntryPlugin(): Plugin {
    const outDir = path.resolve(import.meta.dirname, "dist-mock");
    return {
        name: "launchpad-mock-html-entry",
        configureServer(server) {
            server.middlewares.use((req, _res, next) => {
                if (
                    req.url === "/" ||
                    (req.url &&
                        !req.url.includes(".") &&
                        !req.url.startsWith("/@") &&
                        !req.url.startsWith("/src/"))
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
        mockServerFunctionsAliasPlugin(),
        mockHtmlEntryPlugin(),
        ...sharedUiPlugins(),
        solid({ ssr: false }),
    ],
});
