import { defineConfig } from "@hatsu-js/config";
import { githubActions } from "@hatsu-js/presets";

export default defineConfig(githubActions(), {
    repository: {
        forge: "github",
        owner: "launchpad-kit",
        name: "launchpad",
        baseBranch: "main",
    },
    engine: {
        adapter: "git-cliff",
    },
    channels: [
        {
            name: "rc",
            rank: 1,
            preRelease: "-rc.N",
            supports: ["major", "minor", "patch"],
            targets: {
                npm: { tag: "next" },
                oci: { exact: true, tags: ["rc", "next"] },
                "github-release": { exact: true },
            },
        },
        {
            name: "stable",
            rank: 2,
            supports: ["major", "minor", "patch"],
            targets: {
                npm: { tag: "latest" },
                oci: { exact: true, tags: ["{{X.Y}}", "latest"] },
                "github-release": { exact: true },
            },
        },
    ],
    versioning: {
        groups: {
            core: {
                role: "driver",
                versionSource: "package.json",
                trigger: {
                    from: "paths",
                    include: [
                        "packages/services/**",
                        "packages/database/**",
                        "packages/dokku/**",
                        "packages/auth/**",
                        "packages/client-core/**",
                        "packages/contracts/**",
                        "packages/sdk/**",
                        "packages/alias-router/**",
                        "apps/**",
                        "containers/**",
                        "docker-compose.yaml",
                        "docker-compose.env.example",
                        // @anchor:new-core-trigger
                    ],
                },
                tag: "v{{version}}",
                files: [
                    { path: "package.json", kind: "manifest" },
                    { path: "packages/services/package.json", kind: "manifest" },
                    { path: "packages/database/package.json", kind: "manifest" },
                    { path: "packages/dokku/package.json", kind: "manifest" },
                    { path: "packages/auth/package.json", kind: "manifest" },
                    { path: "packages/client-core/package.json", kind: "manifest" },
                    { path: "packages/contracts/package.json", kind: "manifest" },
                    { path: "packages/sdk/package.json", kind: "manifest" },
                    { path: "packages/alias-router/package.json", kind: "manifest" },
                    // @anchor:new-core-manifest
                    { path: "apps/controller/package.json", kind: "manifest" },
                    { path: "apps/worker/package.json", kind: "manifest" },
                    { path: "apps/router/package.json", kind: "manifest" },
                    { path: "apps/cli/package.json", kind: "manifest" },
                    { path: "apps/mcp/package.json", kind: "manifest" },
                    {
                        path: "bun.lock",
                        kind: "lockfile",
                        refresh: ["bun", "install", "--lockfile-only"],
                    },
                ],
                changelog: { path: "CHANGELOG.md", rollup: true },
            },
            "@launchpad-kit/tsconfig": {
                role: "driver",
                versionSource: "packages/tsconfig/package.json",
                trigger: { from: "paths", include: ["packages/tsconfig/**"] },
                tag: "{{groupBaseName}}-v{{version}}",
                files: [{ path: "packages/tsconfig/package.json", kind: "manifest" }],
            },
            "@launchpad-kit/vite-config": {
                role: "driver",
                versionSource: "packages/vite-config/package.json",
                trigger: { from: "paths", include: ["packages/vite-config/**"] },
                tag: "{{groupBaseName}}-v{{version}}",
                files: [{ path: "packages/vite-config/package.json", kind: "manifest" }],
            },
            "@launchpad-kit/vitest-config": {
                role: "driver",
                versionSource: "packages/vitest-config/package.json",
                trigger: { from: "paths", include: ["packages/vitest-config/**"] },
                tag: "{{groupBaseName}}-v{{version}}",
                files: [{ path: "packages/vitest-config/package.json", kind: "manifest" }],
            },
            // @anchor:new-tooling-package
        },
    },
    releasePr: {
        enabled: true,
        defaultChannel: "rc",
        sync: {
            enabled: true,
            autoOpen: false,
        },
    },
    tagging: {
        requiredChecks: [{ name: "CI Passed" }],
    },
    ci: {
        adapter: "github-actions",
        node: "26",
        cli: {
            version: "0.2.5",
            integrity: "sha256-KMcgQQqk5eZo6DnsjvugCibAvHmXWqRVXb5TAPUm8y4=",
        },
    },
    publish: {
        enabled: true,
        checks: {
            previousRelease: true,
            abandonmentFile: "tooling/abandoned-releases.json",
        },
        verify: [["bun", "tooling/versions.ts", "check"]],
        publishers: [
            {
                id: "npm",
                adapter: "npm",
                order: 1,
                groups: ["core"],
                build: ["bun", "tooling/package-clients.ts", "pack", "{{outDir}}"],
                options: {
                    provenance: true,
                    packages: [
                        { name: "@launchpad-kit/contracts", dir: "packages/contracts" },
                        { name: "@launchpad-kit/sdk", dir: "packages/sdk" },
                        { name: "@launchpad-kit/client-core", dir: "packages/client-core" },
                        // @anchor:new-core-npm-package
                        { name: "@launchpad-kit/cli", dir: "apps/cli" },
                        { name: "@launchpad-kit/mcp", dir: "apps/mcp" },
                    ],
                },
            },
            {
                id: "oci",
                adapter: "oci",
                order: 2,
                groups: ["core"],
                build: ["bun", "tooling/build-oci.ts", "{{outDir}}", "{{version}}", "{{tag}}"],
                options: {
                    registry: "ghcr.io/launchpad-kit",
                    stagingTag: "sha-{{sha}}",
                    attest: true,
                    images: [
                        {
                            name: "launchpad-controller",
                            dockerfile: "apps/controller/Dockerfile",
                            context: ".",
                            target: "runtime",
                            platforms: ["linux/amd64"],
                        },
                        {
                            name: "launchpad-worker",
                            dockerfile: "apps/worker/Dockerfile",
                            context: ".",
                            platforms: ["linux/amd64"],
                        },
                        {
                            name: "launchpad-router",
                            dockerfile: "apps/router/Dockerfile",
                            context: ".",
                            platforms: ["linux/amd64"],
                        },
                        {
                            name: "launchpad-admin",
                            dockerfile: "apps/controller/Dockerfile",
                            context: ".",
                            target: "admin",
                            platforms: ["linux/amd64"],
                        },
                        {
                            name: "launchpad-dokku",
                            dockerfile: "containers/dokku/Dockerfile",
                            context: ".",
                            platforms: ["linux/amd64"],
                        },
                    ],
                },
            },
            {
                id: "github-release",
                adapter: "github-release",
                order: 3,
                options: {
                    generateNotes: true,
                },
            },
        ],
    },
});
