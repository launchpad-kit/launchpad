import { createConfig } from "@launchpad-kit/vite-config/app";

import packageJson from "./package.json" with { type: "json" };

export default createConfig({
    package: packageJson,

    overrides: {
        build: {
            lib: {
                entry: {
                    index: "src/index.ts",
                },
                formats: ["es"],
                fileName: (format, entryName) =>
                    `${entryName || "workerd-host"}.${format === "cjs" ? "cjs" : "mjs"}`,
                name: "WorkerdHost",
            },
        },
    },
});
