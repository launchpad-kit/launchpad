import type { CustomDomainDns } from "@launchpad-kit/contracts";
import { parse as parseDomain } from "tldts";
import { assertSeparateDomains, type CustomDomainConfig } from "./app-routing-config";
import { ServiceError } from "./errors";

const LABEL_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
export const TXT_RECORD_PREFIX = "_launchpad.";
export const TXT_VALUE_PREFIX = "launchpad-verify=";

export interface ValidatedCustomDomain {
    hostname: string;
    registrableDomain: string;
    isApex: boolean;
}

export type DnsTxtResolver = (name: string) => Promise<string[][]>;

export interface DnsVerifyResult {
    verified: boolean;
    reason: string;
}

// Validates an external custom domain (either an apex domain or a subdomain).
// Rejects wildcards, IP literals, non-public/invalid TLDs, LAUNCHPAD_APPS_DOMAIN (+ subdomains),
// and any host sharing the registrable domain of LAUNCHPAD_BASE_URL.
export function validateCustomDomainHostname(
    rawHostname: string,
    config: Pick<CustomDomainConfig, "appsDomain" | "managementOrigin">,
): ValidatedCustomDomain {
    const hostname = rawHostname.trim().toLowerCase();
    const maxHostnameLength = 253 - TXT_RECORD_PREFIX.length;
    if (!hostname || hostname.length > maxHostnameLength) {
        throw new ServiceError(
            "invalid",
            `Custom domain hostname must be 1 to ${maxHostnameLength} characters so ${TXT_RECORD_PREFIX}<hostname> fits within the 253-character DNS limit.`,
        );
    }
    if (hostname.includes("*")) {
        throw new ServiceError("invalid", "Wildcard custom domains are not supported.");
    }
    if (hostname.startsWith(".") || hostname.endsWith(".") || hostname.includes("..")) {
        throw new ServiceError("invalid", "Custom domain hostname must not have empty labels.");
    }
    const labels = hostname.split(".");
    if (labels.length < 2 || labels.some((label) => !LABEL_PATTERN.test(label))) {
        throw new ServiceError(
            "invalid",
            "Custom domain hostname must contain valid lowercase DNS labels.",
        );
    }
    const parsed = parseDomain(hostname, { allowPrivateDomains: true });
    if (parsed.isIp) {
        throw new ServiceError("invalid", "IP addresses cannot be attached as custom domains.");
    }
    if (!parsed.domain || (!parsed.isIcann && !parsed.isPrivate)) {
        throw new ServiceError(
            "invalid",
            "Custom domain must use a valid public or recognized suffix.",
        );
    }
    const appsDomain = config.appsDomain.toLowerCase();
    if (hostname === appsDomain || hostname.endsWith(`.${appsDomain}`)) {
        throw new ServiceError(
            "invalid",
            "Custom domain cannot be under the instance apps domain; use an alias instead.",
        );
    }
    try {
        assertSeparateDomains(hostname, config.managementOrigin);
    } catch {
        throw new ServiceError(
            "invalid",
            "Custom domain must be a different registrable domain from the Launchpad management origin.",
        );
    }
    return {
        hostname,
        registrableDomain: parsed.domain,
        isApex: hostname === parsed.domain,
    };
}

export function isApexDomain(hostname: string): boolean {
    const parsed = parseDomain(hostname.toLowerCase(), { allowPrivateDomains: true });
    return parsed.domain !== null && parsed.domain === hostname.toLowerCase();
}

export function txtRecordNameFor(hostname: string): string {
    return `${TXT_RECORD_PREFIX}${hostname.toLowerCase()}`;
}

export function txtRecordValueFor(token: string): string {
    return `${TXT_VALUE_PREFIX}${token}`;
}

export function buildDnsInstructions(
    hostname: string,
    token: string,
    config?: Pick<CustomDomainConfig, "cnameTarget" | "apexIpv4">,
): CustomDomainDns {
    const apex = isApexDomain(hostname);
    const cnameTarget = config?.cnameTarget ?? "your-launchpad-router-host";
    return {
        txtRecordName: txtRecordNameFor(hostname),
        txtRecordValue: txtRecordValueFor(token),
        isApex: apex,
        routingTargetType: apex ? "A_OR_ALIAS" : "CNAME",
        routingTargetHint: apex
            ? config?.apexIpv4
                ? `A ${config.apexIpv4} (or ALIAS/ANAME ${cnameTarget})`
                : `A/AAAA to the router IP (or ALIAS/ANAME ${cnameTarget})`
            : `CNAME ${cnameTarget}`,
    };
}

export const defaultDnsTxtResolver: DnsTxtResolver = async (name) => {
    const dns = await import("node:dns/promises");
    return dns.resolveTxt(name);
};

export async function verifyDnsTxtRecord(
    hostname: string,
    expectedToken: string,
    resolver: DnsTxtResolver = defaultDnsTxtResolver,
): Promise<DnsVerifyResult> {
    const recordName = txtRecordNameFor(hostname);
    const expectedValue = txtRecordValueFor(expectedToken);
    let records: string[][];
    try {
        records = await resolver(recordName);
    } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        if (code === "ENOTFOUND" || code === "ENODATA" || code === "NXDOMAIN") {
            return {
                verified: false,
                reason: `No TXT record found at ${recordName}.`,
            };
        }
        return {
            verified: false,
            reason: `DNS lookup failed for ${recordName}${code ? ` (${code})` : ""}.`,
        };
    }
    const matched = records.some((chunks) => chunks.join("").trim() === expectedValue);
    if (matched) {
        return {
            verified: true,
            reason: `Verified TXT record at ${recordName}.`,
        };
    }
    return {
        verified: false,
        reason: `TXT record at ${recordName} does not contain the expected verification token.`,
    };
}
