import type {
    appSchema,
    customDomainSchema,
    promotionOperationSchema,
    SettingsList,
    statusSchema,
} from "@launchpad-kit/contracts";
import { queryOptions } from "@tanstack/solid-query";
import type { z } from "zod";
import { apiCall } from "./api";
import { readKeys } from "./api-keys";
import type { Alias, Deployment } from "./deployment-apps";
import { getOperatorStatusFn } from "../server/data";

type App = z.infer<typeof appSchema>;
type CustomDomain = z.infer<typeof customDomainSchema>;
type Operation = z.infer<typeof promotionOperationSchema>;
type OperatorStatus = z.infer<typeof statusSchema>;

export function operatorStatusQueryOptions(initial?: OperatorStatus) {
    return queryOptions({
        queryKey: ["operator", "status"] as const,
        queryFn: async ({ signal }) => {
            const result = await apiCall<OperatorStatus>("GET", "/status", { signal });
            if (!result.ok) {
                throw new Error(result.message);
            }
            return result.data;
        },
        networkMode: "always",
        ...(initial ? { initialData: initial } : {}),
    });
}

export function operatorStatusServerQueryOptions() {
    return queryOptions({
        queryKey: ["operator", "status"] as const,
        queryFn: () => getOperatorStatusFn(),
    });
}

export type RuntimeSettingsScope =
    | { level: "global" }
    | { level: "organization"; orgId: string }
    | { level: "project"; orgId: string; projectId: string }
    | { level: "app"; orgId: string; projectId: string; appId: string };

export function runtimeSettingsPath(scope: RuntimeSettingsScope): string {
    switch (scope.level) {
        case "global":
            return "/settings";
        case "organization":
            return `/organizations/${encodeURIComponent(scope.orgId)}/settings`;
        case "project":
            return `/organizations/${encodeURIComponent(scope.orgId)}/projects/${encodeURIComponent(scope.projectId)}/settings`;
        case "app":
            return `/organizations/${encodeURIComponent(scope.orgId)}/projects/${encodeURIComponent(scope.projectId)}/apps/${encodeURIComponent(scope.appId)}/settings`;
    }
}

export function runtimeSettingsQueryOptions(scope: RuntimeSettingsScope) {
    const path = runtimeSettingsPath(scope);
    return queryOptions({
        queryKey: ["runtime-settings", path] as const,
        queryFn: async ({ signal }) => {
            const result = await apiCall<SettingsList>("GET", path, { signal });
            if (!result.ok) {
                throw new Error(result.message);
            }
            return result.data;
        },
        networkMode: "always",
    });
}

export function organizationAppsQueryOptions(orgId: string, initial?: App[]) {
    return queryOptions({
        queryKey: ["orgs", orgId, "apps"] as const,
        queryFn: async ({ signal }) => {
            const base = `/organizations/${encodeURIComponent(orgId)}`;
            const result = await apiCall<App[]>("GET", `${base}/apps`, { signal });
            if (!result.ok) {
                throw new Error(result.message);
            }
            return result.data;
        },
        networkMode: "always",
        ...(initial ? { initialData: initial } : {}),
    });
}

export function appDetailsQueryOptions(orgId: string, appId: string) {
    return queryOptions({
        queryKey: ["orgs", orgId, "apps", appId, "details"] as const,
        queryFn: async ({ signal }) => {
            const base = `/organizations/${encodeURIComponent(orgId)}`;
            const [depRes, aliasRes, domainRes] = await Promise.all([
                apiCall<Deployment[]>(
                    "GET",
                    `${base}/apps/${encodeURIComponent(appId)}/deployments`,
                    {
                        signal,
                    },
                ),
                apiCall<Alias[]>("GET", `${base}/apps/${encodeURIComponent(appId)}/aliases`, {
                    signal,
                }),
                apiCall<CustomDomain[]>(
                    "GET",
                    `${base}/apps/${encodeURIComponent(appId)}/custom-domains`,
                    {
                        signal,
                    },
                ),
            ]);
            if (!depRes.ok) {
                throw new Error(depRes.message);
            }
            if (!aliasRes.ok) {
                throw new Error(aliasRes.message);
            }
            return {
                appId,
                deployments: depRes.data,
                aliases: aliasRes.data,
                customDomains: domainRes.ok ? domainRes.data : ([] as CustomDomain[]),
                customDomainsError: domainRes.ok ? null : domainRes.message,
            };
        },
        enabled: Boolean(appId),
        networkMode: "always",
        placeholderData: {
            appId,
            deployments: [] as Deployment[],
            aliases: [] as Alias[],
            customDomains: [] as CustomDomain[],
            customDomainsError: null as string | null,
        },
    });
}

export function aliasOperationsQueryOptions(orgId: string, aliasId: string) {
    return queryOptions({
        queryKey: ["orgs", orgId, "aliases", aliasId, "operations"] as const,
        queryFn: async ({ signal }) => {
            const base = `/organizations/${encodeURIComponent(orgId)}`;
            const result = await apiCall<Operation[]>(
                "GET",
                `${base}/aliases/${encodeURIComponent(aliasId)}/operations`,
                { signal },
            );
            if (!result.ok) {
                throw new Error(result.message);
            }
            return {
                aliasId,
                operations: result.data,
            };
        },
        enabled: Boolean(aliasId),
        networkMode: "always",
        placeholderData: {
            aliasId,
            operations: [] as Operation[],
        },
    });
}

export function apiKeysQueryOptions(orgId: string) {
    return queryOptions({
        queryKey: ["orgs", orgId, "api-keys"] as const,
        queryFn: () => readKeys(orgId),
        networkMode: "always",
    });
}
