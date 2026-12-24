import path from "node:path";
import { parseBlobStoreConfig, type BlobStoreConfig } from "@launchpad-kit/blob-store";
import { hostnameSchema } from "../protocol";
import {
    DEFAULT_DEPLOYMENT_HOSTNAME_TEMPLATE,
    DEFAULT_LEGACY_DEPLOYMENT_HOSTNAME_TEMPLATE,
    matchDeploymentHostnames,
    parseDeploymentHostnameTemplate,
    type DeploymentHostnameMatcher,
} from "./deployment-template";

// Pure: reads only the object it is given. No secret is ever a setting value.

export interface Listen {
    // IPv6 without brackets, ready for `Bun.serve({ hostname })`.
    host: string;
    port: number;
}

export interface ControlTls {
    certFile: string;
    keyFile: string;
    // Public CA and DNS name used by the router's own verified health client.
    caFile: string;
    serverName: string;
}

export type TlsMode = "off" | "external" | "internal";
export type TlsProviderKind = "none" | "acme" | "webhook";

export interface RouterTlsConfig {
    mode: TlsMode;
    /** External mode: listener for Caddy/Envoy/Traefik `GET /_tls/ask?domain=<host>`. */
    askListen?: Listen | null;
    /** Internal mode: HTTPS data-plane listener (`node:https` + `SNICallback`). */
    tlsListen?: Listen | null;
    provider?: TlsProviderKind;
    defaultCertFile?: string | null;
    defaultKeyFile?: string | null;
    certStoreDir?: string | null;
    encryptionKeyFile?: string | null;
    acmeDirectoryUrl?: URL | null;
    acmeEmail?: string | null;
    acmeCaFile?: string | null;
    webhookUrl?: URL | null;
    webhookTokenFile?: string | null;
    webhookCaFile?: string | null;
}

export interface RouterHostConfig {
    stateFile: string;
    instanceId: string;
    appsDomain: string;
    // Matches the generated deployment hostnames (optional legacy fallback when upstreamOrigin is set).
    deploymentHostname: DeploymentHostnameMatcher;
    control: Listen;
    data: Listen;
    controlPrivateNetwork: boolean;
    controlTls?: ControlTls | null;
    tls?: RouterTlsConfig;
    upstreamOrigin?: URL | null;
    upstreamCaFile?: string | null;
    workerdOrigin?: URL | null;
    containerEngineSocket?: string | null;
    containerEngineUrl?: URL | null;
    blobStore?: BlobStoreConfig;
}

type Env = Record<string, string | undefined>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function required(env: Env, name: string): string {
    const value = env[name];
    if (value === undefined || value === "") throw new Error(`${name} is required.`);
    return value;
}

function absolutePath(name: string, value: string): string {
    if (!value.startsWith("/") || value.includes("\0") || value.split("/").includes("..")) {
        throw new Error(`${name} must be an absolute path without "..".`);
    }
    return value;
}

const IPV4 =
    /^(?:25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])(?:\.(?:25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])){3}$/;

function listen(env: Env, name: string): Listen {
    const value = required(env, name);
    const split = value.lastIndexOf(":");
    const host = value.slice(0, split);
    const port = /^[0-9]{1,5}$/.test(value.slice(split + 1)) ? Number(value.slice(split + 1)) : 0;
    const known = IPV4.test(host) || host === "localhost" || host === "[::1]" || host === "[::]";
    if (split < 1 || !known || port < 1 || port > 65_535) {
        throw new Error(`${name} must be <IPv4 | localhost | [::1] | [::]>:<port>.`);
    }
    // Bracketed in the setting (as in a URL), bare for the socket APIs that bind it.
    return { host: host.replace(/^\[|\]$/g, ""), port };
}

const WILDCARD = new Set(["0.0.0.0", "::"]);
export const isLoopback = (host: string) =>
    host === "localhost" || host === "::1" || host.startsWith("127.");

export function parseRouterHostConfig(env: Env): RouterHostConfig {
    const instanceId = required(env, "LAUNCHPAD_ROUTER_INSTANCE_ID");
    if (!UUID.test(instanceId)) {
        throw new Error("LAUNCHPAD_ROUTER_INSTANCE_ID must be a lowercase UUID.");
    }
    const appsDomain = required(env, "LAUNCHPAD_APPS_DOMAIN");
    if (!hostnameSchema.safeParse(appsDomain).success) {
        throw new Error("LAUNCHPAD_APPS_DOMAIN is not a valid lowercase domain name.");
    }
    let deploymentHostname: DeploymentHostnameMatcher;
    try {
        const configured = env.LAUNCHPAD_DEPLOYMENT_HOSTNAME_TEMPLATE;
        if (configured) {
            deploymentHostname = parseDeploymentHostnameTemplate(configured, appsDomain);
        } else {
            const current = parseDeploymentHostnameTemplate(
                DEFAULT_DEPLOYMENT_HOSTNAME_TEMPLATE,
                appsDomain,
            );
            try {
                const legacy = parseDeploymentHostnameTemplate(
                    DEFAULT_LEGACY_DEPLOYMENT_HOSTNAME_TEMPLATE,
                    appsDomain,
                );
                deploymentHostname = matchDeploymentHostnames([current, legacy]);
            } catch {
                // The legacy label is one character longer than the current default. On a domain
                // at the length limit only the current shape fits, and no legacy hostname can
                // exist because the previous default rejected that domain too.
                deploymentHostname = current;
            }
        }
    } catch (error) {
        throw new Error(`LAUNCHPAD_DEPLOYMENT_HOSTNAME_TEMPLATE: ${(error as Error).message}`);
    }
    const control = listen(env, "LAUNCHPAD_ROUTER_CONTROL_LISTEN");
    const data = listen(env, "LAUNCHPAD_ROUTER_DATA_LISTEN");
    const controlPrivateNetwork = env.LAUNCHPAD_ROUTER_CONTROL_PRIVATE_NETWORK === "1";
    // The bearer token travels over plain HTTP: leaving loopback is an explicit decision.
    if (!isLoopback(control.host) && !controlPrivateNetwork) {
        throw new Error(
            "LAUNCHPAD_ROUTER_CONTROL_LISTEN must be loopback unless " +
                "LAUNCHPAD_ROUTER_CONTROL_PRIVATE_NETWORK=1 confirms a private network.",
        );
    }
    // Textual comparison: `localhost` and `127.0.0.1` on one port are not recognised as the same
    // address here, but the second bind would then fail with EADDRINUSE rather than share it.
    if (
        control.port === data.port &&
        (control.host === data.host || WILDCARD.has(control.host) || WILDCARD.has(data.host))
    ) {
        throw new Error("The control and data listeners must not share an address.");
    }
    const rawProxy = env.LAUNCHPAD_APPS_PROXY_URL;
    let origin: URL | null = null;
    if (rawProxy !== undefined && rawProxy !== "") {
        try {
            origin = new URL(rawProxy);
        } catch {
            throw new Error("LAUNCHPAD_APPS_PROXY_URL must be an http or https URL.");
        }
        if (
            !["http:", "https:"].includes(origin.protocol) ||
            origin.username ||
            origin.password ||
            origin.search ||
            origin.hash ||
            origin.pathname !== "/"
        ) {
            throw new Error(
                "LAUNCHPAD_APPS_PROXY_URL must be an http(s) origin with no path, credentials, query or fragment.",
            );
        }
    }
    const ca = env.LAUNCHPAD_ROUTER_UPSTREAM_CA_FILE;
    if (ca !== undefined && ca !== "" && origin?.protocol !== "https:") {
        throw new Error("LAUNCHPAD_ROUTER_UPSTREAM_CA_FILE only applies to an https upstream.");
    }
    const tlsNames = [
        "LAUNCHPAD_ROUTER_CONTROL_TLS_CERT_FILE",
        "LAUNCHPAD_ROUTER_CONTROL_TLS_KEY_FILE",
        "LAUNCHPAD_ROUTER_CONTROL_TLS_CA_FILE",
        "LAUNCHPAD_ROUTER_CONTROL_TLS_SERVER_NAME",
    ];
    let controlTls: ControlTls | null = null;
    if (tlsNames.some((name) => env[name] !== undefined && env[name] !== "")) {
        for (const name of tlsNames) required(env, name);
        const serverName = env.LAUNCHPAD_ROUTER_CONTROL_TLS_SERVER_NAME!;
        // Compose service names such as `router` are single-label DNS names,
        // unlike public app hostnames. Keep their labels canonical too.
        if (
            !hostnameSchema.safeParse(serverName).success &&
            !/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(serverName)
        ) {
            throw new Error(
                "LAUNCHPAD_ROUTER_CONTROL_TLS_SERVER_NAME must be a lowercase DNS name.",
            );
        }
        controlTls = {
            certFile: absolutePath(tlsNames[0]!, env[tlsNames[0]!]!),
            keyFile: absolutePath(tlsNames[1]!, env[tlsNames[1]!]!),
            caFile: absolutePath(tlsNames[2]!, env[tlsNames[2]!]!),
            serverName,
        };
    }
    const rawWorkerd = env.LAUNCHPAD_WORKERD_URL?.trim();
    let workerdOrigin: URL | null = null;
    if (rawWorkerd) {
        try {
            workerdOrigin = new URL(rawWorkerd);
        } catch {
            throw new Error("LAUNCHPAD_WORKERD_URL must be an http or https URL.");
        }
        if (
            !["http:", "https:"].includes(workerdOrigin.protocol) ||
            workerdOrigin.username ||
            workerdOrigin.password ||
            workerdOrigin.search ||
            workerdOrigin.hash ||
            workerdOrigin.pathname !== "/"
        ) {
            throw new Error(
                "LAUNCHPAD_WORKERD_URL must be an http(s) origin with no path, credentials, query or fragment.",
            );
        }
    }
    const rawContainerSocket = env.LAUNCHPAD_CONTAINER_ENGINE_SOCKET?.trim();
    const containerEngineSocket = rawContainerSocket
        ? absolutePath("LAUNCHPAD_CONTAINER_ENGINE_SOCKET", rawContainerSocket)
        : null;
    const rawContainerUrl = env.LAUNCHPAD_CONTAINER_ENGINE_URL?.trim();
    let containerEngineUrl: URL | null = null;
    if (rawContainerUrl) {
        try {
            containerEngineUrl = new URL(rawContainerUrl);
        } catch {
            throw new Error("LAUNCHPAD_CONTAINER_ENGINE_URL must be an http or https URL.");
        }
        if (
            !["http:", "https:"].includes(containerEngineUrl.protocol) ||
            containerEngineUrl.username ||
            containerEngineUrl.password ||
            containerEngineUrl.search ||
            containerEngineUrl.hash ||
            containerEngineUrl.pathname !== "/"
        ) {
            throw new Error(
                "LAUNCHPAD_CONTAINER_ENGINE_URL must be an http(s) origin with no path, credentials, query or fragment.",
            );
        }
    }
    const stateFile = absolutePath(
        "LAUNCHPAD_ROUTER_STATE_FILE",
        required(env, "LAUNCHPAD_ROUTER_STATE_FILE"),
    );
    const blobStore = parseBlobStoreConfig(env, path.dirname(stateFile));

    const rawTlsMode = (env.LAUNCHPAD_TLS_MODE ?? "off").trim().toLowerCase();
    if (rawTlsMode !== "off" && rawTlsMode !== "external" && rawTlsMode !== "internal") {
        throw new Error("LAUNCHPAD_TLS_MODE must be off, external, or internal.");
    }
    const tls: RouterTlsConfig = { mode: rawTlsMode };
    const conflictsWith = (a: Listen, b: Listen) =>
        a.port === b.port && (a.host === b.host || WILDCARD.has(a.host) || WILDCARD.has(b.host));

    if (rawTlsMode === "external") {
        if (env.LAUNCHPAD_TLS_ASK_LISTEN) {
            const askListen = listen(env, "LAUNCHPAD_TLS_ASK_LISTEN");
            if (!isLoopback(askListen.host) && !controlPrivateNetwork) {
                throw new Error(
                    "LAUNCHPAD_TLS_ASK_LISTEN must be loopback unless " +
                        "LAUNCHPAD_ROUTER_CONTROL_PRIVATE_NETWORK=1 confirms a private network.",
                );
            }
            if (conflictsWith(askListen, control) || conflictsWith(askListen, data)) {
                throw new Error(
                    "LAUNCHPAD_TLS_ASK_LISTEN must not share an address with control or data.",
                );
            }
            tls.askListen = askListen;
        }
    } else if (rawTlsMode === "internal") {
        const tlsListen = listen(env, "LAUNCHPAD_ROUTER_TLS_LISTEN");
        if (conflictsWith(tlsListen, control) || conflictsWith(tlsListen, data)) {
            throw new Error(
                "LAUNCHPAD_ROUTER_TLS_LISTEN must not share an address with control or data.",
            );
        }
        tls.tlsListen = tlsListen;
        const rawProvider = (env.LAUNCHPAD_TLS_PROVIDER ?? "none").trim().toLowerCase();
        if (rawProvider !== "none" && rawProvider !== "acme" && rawProvider !== "webhook") {
            throw new Error("LAUNCHPAD_TLS_PROVIDER must be none, acme, or webhook.");
        }
        tls.provider = rawProvider;
        const defaultCert = env.LAUNCHPAD_TLS_DEFAULT_CERT_FILE?.trim();
        const defaultKey = env.LAUNCHPAD_TLS_DEFAULT_KEY_FILE?.trim();
        if (Boolean(defaultCert) !== Boolean(defaultKey)) {
            throw new Error(
                "LAUNCHPAD_TLS_DEFAULT_CERT_FILE and LAUNCHPAD_TLS_DEFAULT_KEY_FILE must be set together.",
            );
        }
        tls.defaultCertFile = defaultCert
            ? absolutePath("LAUNCHPAD_TLS_DEFAULT_CERT_FILE", defaultCert)
            : null;
        tls.defaultKeyFile = defaultKey
            ? absolutePath("LAUNCHPAD_TLS_DEFAULT_KEY_FILE", defaultKey)
            : null;
        const certStoreDir = env.LAUNCHPAD_TLS_CERT_STORE_DIR?.trim();
        tls.certStoreDir = certStoreDir
            ? absolutePath("LAUNCHPAD_TLS_CERT_STORE_DIR", certStoreDir)
            : path.join(path.dirname(stateFile), "tls-certs");
        const encKey = env.LAUNCHPAD_TLS_ENCRYPTION_KEY_FILE?.trim();
        tls.encryptionKeyFile = encKey
            ? absolutePath("LAUNCHPAD_TLS_ENCRYPTION_KEY_FILE", encKey)
            : null;

        if (rawProvider === "acme") {
            const rawDir = required(env, "LAUNCHPAD_TLS_ACME_DIRECTORY_URL").trim();
            let dirUrl: URL;
            try {
                dirUrl = new URL(rawDir);
            } catch {
                throw new Error("LAUNCHPAD_TLS_ACME_DIRECTORY_URL must be an https URL.");
            }
            if (dirUrl.protocol !== "https:") {
                throw new Error("LAUNCHPAD_TLS_ACME_DIRECTORY_URL must use https.");
            }
            tls.acmeDirectoryUrl = dirUrl;
            const email = required(env, "LAUNCHPAD_TLS_ACME_EMAIL").trim();
            if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
                throw new Error("LAUNCHPAD_TLS_ACME_EMAIL must be a valid email address.");
            }
            tls.acmeEmail = email;
            const acmeCa = env.LAUNCHPAD_TLS_ACME_CA_FILE?.trim();
            tls.acmeCaFile = acmeCa ? absolutePath("LAUNCHPAD_TLS_ACME_CA_FILE", acmeCa) : null;
        } else if (rawProvider === "webhook") {
            const rawWebhook = required(env, "LAUNCHPAD_TLS_WEBHOOK_URL").trim();
            let webhookUrl: URL;
            try {
                webhookUrl = new URL(rawWebhook);
            } catch {
                throw new Error("LAUNCHPAD_TLS_WEBHOOK_URL must be an http or https URL.");
            }
            if (!["http:", "https:"].includes(webhookUrl.protocol)) {
                throw new Error("LAUNCHPAD_TLS_WEBHOOK_URL must be an http or https URL.");
            }
            if (
                webhookUrl.protocol === "http:" &&
                !["localhost", "127.0.0.1", "::1", "[::1]"].includes(webhookUrl.hostname)
            ) {
                throw new Error(
                    "LAUNCHPAD_TLS_WEBHOOK_URL must use https unless targeting a loopback address.",
                );
            }
            tls.webhookUrl = webhookUrl;
            const webhookToken = env.LAUNCHPAD_TLS_WEBHOOK_TOKEN_FILE?.trim();
            tls.webhookTokenFile = webhookToken
                ? absolutePath("LAUNCHPAD_TLS_WEBHOOK_TOKEN_FILE", webhookToken)
                : null;
            const webhookCa = env.LAUNCHPAD_TLS_WEBHOOK_CA_FILE?.trim();
            tls.webhookCaFile = webhookCa
                ? absolutePath("LAUNCHPAD_TLS_WEBHOOK_CA_FILE", webhookCa)
                : null;
        }
    }

    return {
        stateFile,
        instanceId,
        appsDomain,
        deploymentHostname,
        control,
        data,
        controlPrivateNetwork,
        controlTls,
        tls,
        upstreamOrigin: origin,
        upstreamCaFile: ca ? absolutePath("LAUNCHPAD_ROUTER_UPSTREAM_CA_FILE", ca) : null,
        workerdOrigin,
        containerEngineSocket,
        containerEngineUrl,
        blobStore,
    };
}
