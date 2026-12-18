import { createBunAppConfig } from "@launchpad-kit/vite-config/app";

export default createBunAppConfig({
    entry: "src/server/bun-entry.ts",
    outDir: ".output/server",
    fileName: "index.mjs",
});
