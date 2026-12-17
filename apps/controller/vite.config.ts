import solid from "@solidjs/vite-plugin";
import { defineConfig } from "vite";
import { copyScalarBundle, sharedUiPlugins } from "./vite.config.shared.ts";

const scalarVersion = copyScalarBundle(".output");

export default defineConfig({
    define: {
        __SCALAR_VERSION__: JSON.stringify(scalarVersion),
        __MOCK_MODE__: JSON.stringify(false),
    },
    // The server runs on Bun and imports `bun` (Bun SQL) from the workspace sources it
    // bundles. Node-based builds (CI) cannot resolve it, so it stays a run-time import.
    ssr: { external: ["bun"] },
    optimizeDeps: { rolldownOptions: { external: ["bun", /^bun:/] } },
    build: {
        target: "esnext",
        rolldownOptions: { external: ["bun", /^bun:/] },
    },
    plugins: [
        ...sharedUiPlugins(),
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
