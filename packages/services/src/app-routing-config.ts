import { parseDuration } from "@launchpad-kit/contracts";
import { getDomain } from "tldts";
import { parseHostnameTemplate, type HostnameTemplate } from "./hostname-template";
import { APPS_DOMAIN_PATTERN } from "./ids";

// Settings of the immutable-deployment and alias model (docs/design/deployment-modes.md,
// "Canonical configuration"). Pure: it reads only the object it is given, touches no file and no
// service. An unset `LAUNCHPAD_APPS_DOMAIN` disables app routing.

const DAY = 86_400;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const DEFAULT_DEPLOYMENT_TEMPLATE = "{slug}-{id}-deploy";
export const DEFAULT_ALIAS_TEMPLATE = "view-{slug}-{id}";

export interface AppRoutingConfig {
    enabled: true;
    appsDomain: string;
    appsProxyUrl: URL;
    aliasControlUrl: URL;
    aliasControlCaFile?: string;
    aliasProbeUrl: URL;
    aliasInstanceId: string;
    // Paths only: the secret and the epoch are read by the code that uses them, never here.
    aliasControlTokenFile: string;
    aliasRouterEpochFile: string;
    deploymentTemplate: HostnameTemplate;
    aliasTemplate: HostnameTemplate;
    rollbackRetentionSeconds: number;
    maxApps: number;
    maxDeploymentsPerApp: number;
    maxDeployments: number;
    maxAliasesPerApp: number;
    maxAliases: number;
}

export type AppRoutingSettings = AppRoutingConfig | { enabled: false };

type Env = Record<string, string | undefined>;

function required(env: Env, name: string): string {
    const value = env[name];
    if (value === undefined || value === "") {
        throw new Error(`${name} is required when LAUNCHPAD_APPS_DOMAIN is set.`);
    }
    return value;
}

function url(name: string, value: string): URL {
    let parsed: URL;
    try {
        parsed = new URL(value);
    } catch {
        throw new Error(`${name} must be an http or https URL.`);
    }
    if (!["http:", "https:"].includes(parsed.protocol)) {
        throw new Error(`${name} must be an http or https URL.`);
    }
    // A credential or a query in a settings URL would end up in logs and diagnostics.
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new Error(`${name} must not carry credentials, a query or a fragment.`);
    }
    return parsed;
}

// The management origin is an exact HTTPS origin: the plain `url()` helper also accepts http and
// `.origin` would silently drop a path, so both are checked here.
function managementOrigin(value: string): string {
    const parsed = url("LAUNCHPAD_BASE_URL", value);
    if (parsed.protocol !== "https:" || parsed.pathname !== "/") {
        throw new Error("LAUNCHPAD_BASE_URL must be an https origin with no path.");
    }
    return parsed.origin;
}

// The Dokku proxy address is an origin: the router refuses a path, so both must.
function proxyOrigin(name: string, value: string): URL {
    const parsed = url(name, value);
    if (parsed.pathname !== "/") throw new Error(`${name} must be an origin with no path.`);
    return parsed;
}

function absolutePath(name: string, value: string): string {
    if (!value.startsWith("/") || value.includes("\0") || value.split("/").includes("..")) {
        throw new Error(`${name} must be an absolute path without "..".`);
    }
    return value;
}

// Uploaded sites are untrusted, and hosts of one registrable domain share a site: cookies and
// same-site requests cross between them. The apps domain must therefore be a different
// registrable domain from the management origin's, by the public suffix list, not merely a
// different name. A host with no registrable domain (localhost, an address) falls back to a
// plain overlap check.
export function assertSeparateDomains(appsDomain: string, managementOrigin: string): void {
    const host = new URL(managementOrigin).hostname.toLowerCase();
    const registrable = (name: string) => getDomain(name, { allowPrivateDomains: true });
    const site = registrable(host);
    const sameSite = site !== null && site === registrable(appsDomain);
    if (
        sameSite ||
        host === appsDomain ||
        host.endsWith(`.${appsDomain}`) ||
        appsDomain.endsWith(`.${host}`)
    ) {
        throw new Error(
            "LAUNCHPAD_APPS_DOMAIN must be a different registrable domain from LAUNCHPAD_BASE_URL.",
        );
    }
}

function integer(env: Env, name: string, fallback: number, max: number): number {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    if (!/^[1-9]\d{0,8}$/.test(raw)) throw new Error(`${name} must be a positive integer.`);
    const value = Number(raw);
    if (value > max) throw new Error(`${name} must be at most ${max}.`);
    return value;
}

// Validate the apps domain, if configured, without requiring enabled routing.
export function assertCurrentSettings(env: Env): void {
    const appsDomain = env.LAUNCHPAD_APPS_DOMAIN;
    if (appsDomain === undefined || appsDomain === "") return;
    if (!APPS_DOMAIN_PATTERN.test(appsDomain)) {
        throw new Error("LAUNCHPAD_APPS_DOMAIN is not a valid lowercase domain name.");
    }
    assertSeparateDomains(appsDomain, managementOrigin(required(env, "LAUNCHPAD_BASE_URL")));
}

export interface DeploymentConfig {
    enabled: true;
    appsDomain: string;
    deploymentTemplate: HostnameTemplate;
    defaultTtlSeconds: number;
    maxTtlSeconds: number;
    maxApps: number;
    maxDeploymentsPerApp: number;
    maxDeployments: number;
}

export type DeploymentSettings = DeploymentConfig | { enabled: false };

// What creating a deployment needs, and no more: the router, proxy and alias settings belong to
// aliases and the worker. `LAUNCHPAD_DEPLOYMENTS` is the off switch: anything but `on` is off,
// and while off nothing else is read, so an unconfigured installation starts as before. Once it
// is `on` every setting must be valid, and the removed names stay refused.
export function parseDeploymentConfig(env: Env): DeploymentSettings {
    assertCurrentSettings(env);
    const switchValue = env.LAUNCHPAD_DEPLOYMENTS;
    if (switchValue === undefined || switchValue === "" || switchValue === "off") {
        return { enabled: false };
    }
    if (switchValue !== "on") {
        throw new Error('LAUNCHPAD_DEPLOYMENTS must be "on" or "off".');
    }
    const appsDomain = required(env, "LAUNCHPAD_APPS_DOMAIN");
    const duration = (name: string, fallback: number, max: number) => {
        const raw = env[name];
        if (raw === undefined || raw === "") return fallback;
        const seconds = parseDuration(raw);
        if (seconds === null || seconds <= 0 || seconds > max) {
            throw new Error(`${name} must be a positive duration of at most ${max / DAY}d.`);
        }
        return seconds;
    };
    const maxTtlSeconds = duration("LAUNCHPAD_MAX_TTL", 30 * DAY, 365 * DAY);
    const defaultTtlSeconds = duration(
        "LAUNCHPAD_DEFAULT_TTL",
        Math.min(7 * DAY, maxTtlSeconds),
        maxTtlSeconds,
    );
    const maxApps = integer(env, "LAUNCHPAD_MAX_APPS", 10, 100_000);
    const maxDeploymentsPerApp = integer(env, "LAUNCHPAD_MAX_DEPLOYMENTS_PER_APP", 20, 1000);
    const maxDeployments = integer(env, "LAUNCHPAD_MAX_DEPLOYMENTS", 100, 100_000);
    if (maxDeploymentsPerApp > maxDeployments) {
        throw new Error(
            "LAUNCHPAD_MAX_DEPLOYMENTS_PER_APP cannot exceed LAUNCHPAD_MAX_DEPLOYMENTS.",
        );
    }
    let deploymentTemplate: HostnameTemplate;
    try {
        deploymentTemplate = parseHostnameTemplate(
            env.LAUNCHPAD_DEPLOYMENT_HOSTNAME_TEMPLATE || DEFAULT_DEPLOYMENT_TEMPLATE,
            appsDomain,
        );
    } catch (error) {
        throw new Error(`LAUNCHPAD_DEPLOYMENT_HOSTNAME_TEMPLATE: ${(error as Error).message}`);
    }
    return {
        enabled: true,
        appsDomain,
        deploymentTemplate,
        defaultTtlSeconds,
        maxTtlSeconds,
        maxApps,
        maxDeploymentsPerApp,
        maxDeployments,
    };
}

export interface AliasConfig {
    enabled: true;
    aliasTemplate: HostnameTemplate;
    maxAliasesPerApp: number;
    maxAliases: number;
}

export type AliasSettings = AliasConfig | { enabled: false };

// What creating an alias needs. `LAUNCHPAD_ALIASES` is off unless set to `on`, and while off
// nothing else is read. It needs deployments to be on: aliases point at deployments. The router
// settings (proxy, control and probe URLs, instance ID, credentials) belong to the worker that
// dispatches promotions and are validated there, not by this narrow parser.
export function parseAliasConfig(env: Env): AliasSettings {
    const deployments = parseDeploymentConfig(env);
    const switchValue = env.LAUNCHPAD_ALIASES;
    if (switchValue === undefined || switchValue === "" || switchValue === "off") {
        return { enabled: false };
    }
    if (switchValue !== "on") throw new Error('LAUNCHPAD_ALIASES must be "on" or "off".');
    if (!deployments.enabled) {
        throw new Error("LAUNCHPAD_ALIASES=on needs LAUNCHPAD_DEPLOYMENTS=on.");
    }
    const maxAliasesPerApp = integer(env, "LAUNCHPAD_MAX_ALIASES_PER_APP", 5, 1000);
    const maxAliases = integer(env, "LAUNCHPAD_MAX_ALIASES", 50, 100_000);
    if (maxAliasesPerApp > maxAliases) {
        throw new Error("LAUNCHPAD_MAX_ALIASES_PER_APP cannot exceed LAUNCHPAD_MAX_ALIASES.");
    }
    let aliasTemplate: HostnameTemplate;
    try {
        aliasTemplate = parseHostnameTemplate(
            env.LAUNCHPAD_ALIAS_HOSTNAME_TEMPLATE || DEFAULT_ALIAS_TEMPLATE,
            deployments.appsDomain,
        );
    } catch (error) {
        throw new Error(`LAUNCHPAD_ALIAS_HOSTNAME_TEMPLATE: ${(error as Error).message}`);
    }
    return { enabled: true, aliasTemplate, maxAliasesPerApp, maxAliases };
}

export interface CustomDomainConfig {
    enabled: true;
    appsDomain: string;
    managementOrigin: string;
    maxCustomDomainsPerApp: number;
    maxCustomDomains: number;
    cnameTarget: string;
    apexIpv4?: string;
}

export type CustomDomainSettings = CustomDomainConfig | { enabled: false };

const IPV4_PATTERN =
    /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

// External custom domains (apex & subdomains). Gated behind `LAUNCHPAD_CUSTOM_DOMAINS=on`
// (default `off`) and requires `LAUNCHPAD_ALIASES=on` (which in turn requires deployments).
export function parseCustomDomainConfig(env: Env): CustomDomainSettings {
    const aliases = parseAliasConfig(env);
    const switchValue = env.LAUNCHPAD_CUSTOM_DOMAINS;
    if (switchValue === undefined || switchValue === "" || switchValue === "off") {
        return { enabled: false };
    }
    if (switchValue !== "on") {
        throw new Error('LAUNCHPAD_CUSTOM_DOMAINS must be "on" or "off".');
    }
    if (!aliases.enabled) {
        throw new Error("LAUNCHPAD_CUSTOM_DOMAINS=on needs LAUNCHPAD_ALIASES=on.");
    }
    const appsDomain = required(env, "LAUNCHPAD_APPS_DOMAIN");
    const mgmtOrigin = managementOrigin(required(env, "LAUNCHPAD_BASE_URL"));
    const maxCustomDomainsPerApp = integer(env, "LAUNCHPAD_MAX_CUSTOM_DOMAINS_PER_APP", 5, 1000);
    const maxCustomDomains = integer(env, "LAUNCHPAD_MAX_CUSTOM_DOMAINS", 50, 100_000);
    if (maxCustomDomainsPerApp > maxCustomDomains) {
        throw new Error(
            "LAUNCHPAD_MAX_CUSTOM_DOMAINS_PER_APP cannot exceed LAUNCHPAD_MAX_CUSTOM_DOMAINS.",
        );
    }
    const rawCname = env.LAUNCHPAD_CUSTOM_DOMAIN_CNAME_TARGET?.trim().toLowerCase();
    const cnameTarget = rawCname && rawCname.length > 0 ? rawCname : appsDomain;
    if (!APPS_DOMAIN_PATTERN.test(cnameTarget)) {
        throw new Error(
            "LAUNCHPAD_CUSTOM_DOMAIN_CNAME_TARGET must be a valid lowercase domain name.",
        );
    }
    const rawApexIpv4 = env.LAUNCHPAD_CUSTOM_DOMAIN_APEX_IPV4?.trim();
    if (rawApexIpv4 && !IPV4_PATTERN.test(rawApexIpv4)) {
        throw new Error("LAUNCHPAD_CUSTOM_DOMAIN_APEX_IPV4 must be a valid IPv4 address.");
    }
    return {
        enabled: true,
        appsDomain,
        managementOrigin: mgmtOrigin,
        maxCustomDomainsPerApp,
        maxCustomDomains,
        cnameTarget,
        ...(rawApexIpv4 ? { apexIpv4: rawApexIpv4 } : {}),
    };
}

export const DEFAULT_RETENTION_SWEEP_INTERVAL_SECONDS = 300;
export const MIN_RETENTION_SWEEP_INTERVAL_SECONDS = 10;
export const MAX_RETENTION_SWEEP_INTERVAL_SECONDS = DAY;
export const DEFAULT_ARTIFACT_RETENTION_SECONDS = 7 * DAY;
export const MIN_ARTIFACT_RETENTION_SECONDS = 3600;
export const MAX_ARTIFACT_RETENTION_SECONDS = 90 * DAY;

export interface RetentionConfig {
    enabled: true;
    sweepIntervalSeconds: number;
    rollbackRetentionSeconds: number;
    artifactRetentionSeconds: number;
}

export type RetentionSettings = RetentionConfig | { enabled: false };

// Scheduled retention expiry and artifact GC settings for the worker. Separate from explicit
// deletion (`LAUNCHPAD_DEPLOYMENTS=on`) so manual deletion still works while automatic expiry
// stays off by default.
export function parseRetentionConfig(env: Env): RetentionSettings {
    const deployments = parseDeploymentConfig(env);
    const switchValue = env.LAUNCHPAD_RETENTION_EXPIRY;
    if (switchValue === undefined || switchValue === "" || switchValue === "off") {
        return { enabled: false };
    }
    if (switchValue !== "on") {
        throw new Error('LAUNCHPAD_RETENTION_EXPIRY must be "on" or "off".');
    }
    if (!deployments.enabled) {
        throw new Error("LAUNCHPAD_RETENTION_EXPIRY=on needs LAUNCHPAD_DEPLOYMENTS=on.");
    }
    const durationInRange = (
        name: string,
        fallback: number,
        min: number,
        max: number,
        rangeText: string,
    ) => {
        const raw = env[name];
        if (raw === undefined || raw === "") return fallback;
        const seconds = parseDuration(raw);
        if (seconds === null || seconds < min || seconds > max) {
            throw new Error(`${name} must be a duration from ${rangeText}.`);
        }
        return seconds;
    };
    const sweepIntervalSeconds = durationInRange(
        "LAUNCHPAD_RETENTION_SWEEP_INTERVAL",
        DEFAULT_RETENTION_SWEEP_INTERVAL_SECONDS,
        MIN_RETENTION_SWEEP_INTERVAL_SECONDS,
        MAX_RETENTION_SWEEP_INTERVAL_SECONDS,
        "10s to 24h",
    );
    const rollbackRetentionSeconds = durationInRange(
        "LAUNCHPAD_ROLLBACK_RETENTION",
        7 * DAY,
        1,
        30 * DAY,
        "1s to 30d",
    );
    const artifactRetentionSeconds = durationInRange(
        "LAUNCHPAD_ARTIFACT_RETENTION",
        DEFAULT_ARTIFACT_RETENTION_SECONDS,
        MIN_ARTIFACT_RETENTION_SECONDS,
        MAX_ARTIFACT_RETENTION_SECONDS,
        "1h to 90d",
    );
    return {
        enabled: true,
        sweepIntervalSeconds,
        rollbackRetentionSeconds,
        artifactRetentionSeconds,
    };
}

export interface GcDefaults {
    rollbackRetentionSeconds: number;
    artifactRetentionSeconds: number;
}

// Default retention windows for on-demand GC on the controller, read even when scheduled
// retention expiry (`LAUNCHPAD_RETENTION_EXPIRY`) is off.
export function parseGcDefaults(env: Env): GcDefaults {
    const parse = (name: string, fallback: number, min: number, max: number, rangeText: string) => {
        const raw = env[name];
        if (raw === undefined || raw === "") return fallback;
        const seconds = parseDuration(raw);
        if (seconds === null || seconds < min || seconds > max) {
            throw new Error(`${name} must be a duration from ${rangeText}.`);
        }
        return seconds;
    };
    return {
        rollbackRetentionSeconds: parse(
            "LAUNCHPAD_ROLLBACK_RETENTION",
            7 * DAY,
            1,
            30 * DAY,
            "1s to 30d",
        ),
        artifactRetentionSeconds: parse(
            "LAUNCHPAD_ARTIFACT_RETENTION",
            DEFAULT_ARTIFACT_RETENTION_SECONDS,
            MIN_ARTIFACT_RETENTION_SECONDS,
            MAX_ARTIFACT_RETENTION_SECONDS,
            "1h to 90d",
        ),
    };
}

export function parseAppRoutingConfig(env: Env): AppRoutingSettings {
    if (env.LAUNCHPAD_APPS_DOMAIN === undefined || env.LAUNCHPAD_APPS_DOMAIN === "") {
        return { enabled: false };
    }
    const appsDomain = env.LAUNCHPAD_APPS_DOMAIN;
    if (!APPS_DOMAIN_PATTERN.test(appsDomain)) {
        throw new Error("LAUNCHPAD_APPS_DOMAIN is not a valid lowercase domain name.");
    }
    assertSeparateDomains(appsDomain, managementOrigin(required(env, "LAUNCHPAD_BASE_URL")));
    const instanceId = required(env, "LAUNCHPAD_ALIAS_INSTANCE_ID");
    if (!UUID.test(instanceId))
        throw new Error("LAUNCHPAD_ALIAS_INSTANCE_ID must be a lowercase UUID.");
    const retention = env.LAUNCHPAD_ROLLBACK_RETENTION;
    let rollbackRetentionSeconds = 7 * DAY;
    if (retention !== undefined && retention !== "") {
        const seconds = parseDuration(retention);
        if (seconds === null || seconds <= 0 || seconds > 30 * DAY) {
            throw new Error(
                "LAUNCHPAD_ROLLBACK_RETENTION must be a positive duration of at most 30d.",
            );
        }
        rollbackRetentionSeconds = seconds;
    }
    const maxAliasesPerApp = integer(env, "LAUNCHPAD_MAX_ALIASES_PER_APP", 5, 1000);
    const maxAliases = integer(env, "LAUNCHPAD_MAX_ALIASES", 50, 100_000);
    const maxDeploymentsPerApp = integer(env, "LAUNCHPAD_MAX_DEPLOYMENTS_PER_APP", 20, 1000);
    const maxDeployments = integer(env, "LAUNCHPAD_MAX_DEPLOYMENTS", 100, 100_000);
    if (maxAliasesPerApp > maxAliases) {
        throw new Error("LAUNCHPAD_MAX_ALIASES_PER_APP cannot exceed LAUNCHPAD_MAX_ALIASES.");
    }
    if (maxDeploymentsPerApp > maxDeployments) {
        throw new Error(
            "LAUNCHPAD_MAX_DEPLOYMENTS_PER_APP cannot exceed LAUNCHPAD_MAX_DEPLOYMENTS.",
        );
    }
    const template = (name: string, fallback: string) => {
        try {
            return parseHostnameTemplate(env[name] || fallback, appsDomain);
        } catch (error) {
            throw new Error(`${name}: ${(error as Error).message}`);
        }
    };
    const controlUrl = url(
        "LAUNCHPAD_ALIAS_CONTROL_URL",
        required(env, "LAUNCHPAD_ALIAS_CONTROL_URL"),
    );
    const controlCa = env.LAUNCHPAD_ALIAS_CONTROL_CA_FILE;
    if (controlCa && controlUrl.protocol !== "https:") {
        throw new Error("LAUNCHPAD_ALIAS_CONTROL_CA_FILE only applies to an https control URL.");
    }
    const aliasProbeUrl = url(
        "LAUNCHPAD_ALIAS_PROBE_URL",
        required(env, "LAUNCHPAD_ALIAS_PROBE_URL"),
    );
    const rawAppsProxy = env.LAUNCHPAD_APPS_PROXY_URL;
    const appsProxyUrl =
        rawAppsProxy !== undefined && rawAppsProxy !== ""
            ? proxyOrigin("LAUNCHPAD_APPS_PROXY_URL", rawAppsProxy)
            : aliasProbeUrl;
    return {
        enabled: true,
        appsDomain,
        ...(controlCa
            ? { aliasControlCaFile: absolutePath("LAUNCHPAD_ALIAS_CONTROL_CA_FILE", controlCa) }
            : {}),
        appsProxyUrl,
        aliasControlUrl: controlUrl,
        aliasProbeUrl,
        aliasInstanceId: instanceId,
        aliasControlTokenFile: absolutePath(
            "LAUNCHPAD_ALIAS_CONTROL_TOKEN_FILE",
            required(env, "LAUNCHPAD_ALIAS_CONTROL_TOKEN_FILE"),
        ),
        aliasRouterEpochFile: absolutePath(
            "LAUNCHPAD_ALIAS_ROUTER_EPOCH_FILE",
            required(env, "LAUNCHPAD_ALIAS_ROUTER_EPOCH_FILE"),
        ),
        deploymentTemplate: template(
            "LAUNCHPAD_DEPLOYMENT_HOSTNAME_TEMPLATE",
            DEFAULT_DEPLOYMENT_TEMPLATE,
        ),
        aliasTemplate: template("LAUNCHPAD_ALIAS_HOSTNAME_TEMPLATE", DEFAULT_ALIAS_TEMPLATE),
        rollbackRetentionSeconds,
        maxApps: integer(env, "LAUNCHPAD_MAX_APPS", 10, 100_000),
        maxDeploymentsPerApp,
        maxDeployments,
        maxAliasesPerApp,
        maxAliases,
    };
}
