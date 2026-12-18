import { mergeConfig, type UserConfig } from "vite";
import { createConfig, isExternal } from "./library.ts";

export { createConfig };

export interface BunAppConfigOptions {
    entry: string;
    outDir?: string;
    fileName?: string;
    emptyOutDir?: boolean;
    overrides?: UserConfig;
}

/**
 * Vite config for a standalone Bun executable bundled into a self-contained ESM file.
 * Bundles all npm and workspace dependencies so slim runtime images need no `node_modules`,
 * keeping only `bun`, `bun:*`, `node:*`, and Node built-in modules external.
 */
export function createBunAppConfig(options: BunAppConfigOptions): UserConfig {
    const fileName = options.fileName ?? "index.js";
    return mergeConfig(
        {
            ssr: {
                noExternal: true,
                external: ["bun"],
                target: "node",
            },
            build: {
                ssr: options.entry,
                target: "esnext",
                outDir: options.outDir ?? "dist",
                emptyOutDir: options.emptyOutDir ?? true,
                rolldownOptions: {
                    external: (id: string) => isExternal(id, [], false),
                    output: {
                        format: "es",
                        entryFileNames: fileName,
                        codeSplitting: false,
                    },
                },
            },
        } satisfies UserConfig,
        options.overrides ?? {},
    );
}
