import type { Database } from "@launchpad-kit/database";
import type { Kysely } from "kysely";
import type { RouterRead } from "./drift/types";

type Db = Kysely<Database>;

// What the router holds, as read through its authenticated control endpoint (the operator command
// builds this from the control client, which checks instance and epoch on every page).
export interface RouterInventory {
    instanceId: string;
    epoch: string;
    routes: {
        aliasId: string;
        hostname: string;
        operationId: string;
        generation: string;
        kind?: "alias" | "custom_domain";
        target: { deploymentId: string; hostname: string } | null;
    }[];
}
export type RouterView = () => Promise<RouterInventory>;

export function toDriftRouter(inventory: RouterInventory): RouterRead {
    return {
        epoch: inventory.epoch,
        routes: inventory.routes.map((r) => ({
            hostname: r.hostname,
            generation: BigInt(r.generation),
            operationId: r.operationId,
            targetDeploymentId: r.target?.deploymentId ?? null,
            targetHostname: r.target?.hostname ?? null,
        })),
    };
}

export interface CounterReport {
    // Aliases whose reserved counter is below the router's generation for their hostname.
    behind: { aliasId: string; hostname: string; database: string; router: string }[];
    // Routes serving a deployment for a hostname Launchpad has no alias for (or another alias's).
    unknownRoutes: string[];
    // Routes for such hostnames that serve nothing (a withdrawal): reported, never blocking.
    unknownWithdrawn: string[];
    // Hostnames the database knows under a different alias id than the router recorded, serving
    // or not. The router would refuse that alias's writes, so these always block.
    conflicting: string[];
}

export async function compareRouterInventory(
    db: Db,
    inventory: RouterInventory,
): Promise<CounterReport> {
    const aliases = await db
        .selectFrom("app_alias")
        .select(["id", "hostname", "state", "reserved_generation"])
        .execute();
    const byId = new Map(aliases.map((alias) => [alias.id, alias]));
    // For reclaimed custom domains, multiple historical rows can share a hostname.
    // Prefer an active (non-withdrawn) row, or otherwise the highest-generation row.
    const byHostname = new Map<string, (typeof aliases)[number]>();
    for (const alias of aliases) {
        const existing = byHostname.get(alias.hostname);
        if (!existing) {
            byHostname.set(alias.hostname, alias);
            continue;
        }
        const existingActive = existing.state !== "withdrawn";
        const currentActive = alias.state !== "withdrawn";
        if (
            (currentActive && !existingActive) ||
            (currentActive === existingActive &&
                BigInt(alias.reserved_generation) > BigInt(existing.reserved_generation))
        ) {
            byHostname.set(alias.hostname, alias);
        }
    }
    const report: CounterReport = {
        behind: [],
        unknownRoutes: [],
        unknownWithdrawn: [],
        conflicting: [],
    };
    for (const route of inventory.routes) {
        const exact = byId.get(route.aliasId);
        const currentForHost = byHostname.get(route.hostname);
        if (!exact && !currentForHost) {
            (route.target ? report.unknownRoutes : report.unknownWithdrawn).push(route.hostname);
            continue;
        }
        if (exact && exact.hostname !== route.hostname) {
            report.conflicting.push(route.hostname);
            continue;
        }
        // When a different row currently owns this hostname, only a prior owner's withdrawn
        // tombstone is non-conflicting (and we still verify the current owner's floor below).
        if (currentForHost && currentForHost.id !== route.aliasId) {
            if (!(route.target === null && exact && exact.state === "withdrawn")) {
                report.conflicting.push(route.hostname);
                continue;
            }
            if (BigInt(route.generation) > BigInt(currentForHost.reserved_generation)) {
                report.behind.push({
                    aliasId: currentForHost.id,
                    hostname: currentForHost.hostname,
                    database: String(currentForHost.reserved_generation),
                    router: route.generation,
                });
            }
            continue;
        }
        const owner = exact ?? currentForHost!;
        if (owner.id !== route.aliasId) {
            report.conflicting.push(route.hostname);
        } else if (BigInt(route.generation) > BigInt(owner.reserved_generation)) {
            report.behind.push({
                aliasId: owner.id,
                hostname: owner.hostname,
                database: String(owner.reserved_generation),
                router: route.generation,
            });
        }
    }
    return report;
}

export const counterProblems = (report: CounterReport) =>
    report.behind.length > 0 || report.unknownRoutes.length > 0 || report.conflicting.length > 0;
