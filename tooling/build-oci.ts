// Builds the OCI image archives declared in `hatsu.config.lock.json` into `<outDir>/<name>.oci`,
// passing `LAUNCHPAD_VERSION`, `LAUNCHPAD_REVISION`, and `LAUNCHPAD_CREATED` as Docker build
// arguments so both runtime `ENV LAUNCHPAD_VERSION` and OCI image labels carry the release values.
//
// Invoked by Hatsu's `oci` publisher `build` command:
//   bun tooling/build-oci.ts <outDir> <version> <tag>
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

interface OciImage {
    name: string;
    dockerfile: string;
    context: string;
    target?: string;
    platforms?: string[];
    buildArgs?: string[];
}

interface OciPublisherConfig {
    id: string;
    options?: {
        registry?: string;
        images?: OciImage[];
        versionLabel?: string;
        revisionLabel?: string;
        attest?: boolean;
    };
}

interface HatsuLock {
    config?: {
        publish?: {
            publishers?: OciPublisherConfig[];
        };
    };
}

function safe(value: string): string {
    return value.replace(/[^A-Za-z0-9_.-]/g, "-");
}

function git(root: string, args: string[]): string {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    if (result.status !== 0) {
        throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
    }
    return result.stdout.trim();
}

export function buildArgsFor(
    image: OciImage,
    options: {
        registry: string;
        outDir: string;
        version: string;
        tag: string;
        sha: string;
        created: string;
        versionLabel: string;
        revisionLabel: string;
        attest: boolean;
    },
): string[] {
    const archive = path.join(options.outDir, `${safe(image.name)}.oci`);
    const args = [
        "buildx",
        "build",
        "--file",
        image.dockerfile,
        "--output",
        `type=oci,dest=${archive}`,
        "--tag",
        `${options.registry}/${image.name}:${options.tag}`,
        "--build-arg",
        `LAUNCHPAD_VERSION=${options.version}`,
        "--build-arg",
        `LAUNCHPAD_REVISION=${options.sha}`,
        "--build-arg",
        `LAUNCHPAD_CREATED=${options.created}`,
        "--label",
        `${options.versionLabel}=${options.version}`,
        "--label",
        `${options.revisionLabel}=${options.sha}`,
    ];
    if (image.target) args.push("--target", image.target);
    if (image.platforms?.length) args.push("--platform", image.platforms.join(","));
    for (const arg of image.buildArgs ?? []) args.push("--build-arg", arg);
    if (options.attest) args.push("--provenance=mode=max", "--sbom=true");
    args.push(image.context);
    return args;
}

function main() {
    const [outDir, version, tag] = process.argv.slice(2);
    if (!outDir || !version || !tag || process.argv.length !== 5) {
        console.error("usage: bun tooling/build-oci.ts <outDir> <version> <tag>");
        process.exit(2);
    }
    const root = path.resolve(import.meta.dirname, "..");
    const lock = JSON.parse(
        readFileSync(path.join(root, "hatsu.config.lock.json"), "utf8"),
    ) as HatsuLock;
    const oci = lock.config?.publish?.publishers?.find((p) => p.id === "oci")?.options;
    if (!oci?.registry || !oci.images?.length) {
        throw new Error("hatsu.config.lock.json has no oci publisher with registry and images");
    }
    const sha = process.env.GITHUB_SHA || git(root, ["rev-parse", "HEAD"]);
    const created = git(root, ["show", "-s", "--format=%cI", sha]);
    const dest = path.resolve(outDir);
    mkdirSync(dest, { recursive: true });

    for (const image of oci.images) {
        const args = buildArgsFor(image, {
            registry: oci.registry,
            outDir: dest,
            version,
            tag,
            sha,
            created,
            versionLabel: oci.versionLabel ?? "org.opencontainers.image.version",
            revisionLabel: oci.revisionLabel ?? "org.opencontainers.image.revision",
            attest: oci.attest ?? false,
        });
        const result = spawnSync("docker", args, { cwd: root, stdio: "inherit" });
        if (result.status !== 0) {
            throw new Error(`docker ${args.join(" ")} failed with exit code ${result.status}`);
        }
    }
}

if (import.meta.main) {
    try {
        main();
    } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        process.exit(1);
    }
}
