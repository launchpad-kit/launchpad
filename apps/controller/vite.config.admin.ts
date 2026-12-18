import { createBunAppConfig } from "@launchpad-kit/vite-config/app";

export default createBunAppConfig({
    entry: "src/admin/main.ts",
    outDir: ".output",
    fileName: "admin.mjs",
    emptyOutDir: false,
});
