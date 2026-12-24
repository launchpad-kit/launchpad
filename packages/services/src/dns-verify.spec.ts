import { describe, expect, it } from "vitest";
import { parseCustomDomainConfig } from "./app-routing-config";
import {
    buildDnsInstructions,
    validateCustomDomainHostname,
    verifyDnsTxtRecord,
} from "./dns-verify";
import { ServiceError } from "./errors";

const config = {
    appsDomain: "sites.example.net",
    managementOrigin: "https://control.example.com",
    cnameTarget: "ingress.example.net",
    apexIpv4: "203.0.113.10",
};

describe("validateCustomDomainHostname", () => {
    it("accepts external apex domains and subdomains", () => {
        expect(validateCustomDomainHostname("Customer.org", config)).toEqual({
            hostname: "customer.org",
            registrableDomain: "customer.org",
            isApex: true,
        });
        expect(validateCustomDomainHostname("app.customer.org", config)).toEqual({
            hostname: "app.customer.org",
            registrableDomain: "customer.org",
            isApex: false,
        });
    });

    it("rejects wildcards, IP literals, invalid TLDs, apps domain, and management registrable domain", () => {
        for (const bad of [
            "",
            "*.customer.org",
            "127.0.0.1",
            "::1",
            "localhost",
            "foo.notatldinvalid",
            "trailing.customer.org.",
            "sites.example.net",
            "sub.sites.example.net",
            "example.com",
            "control.example.com",
            "other.example.com",
            `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(52)}.customer.org`,
        ]) {
            expect(() => validateCustomDomainHostname(bad, config)).toThrow(ServiceError);
        }
    });
});

describe("buildDnsInstructions", () => {
    it("returns A_OR_ALIAS guidance for apex domains and CNAME for subdomains", () => {
        const apex = buildDnsInstructions("customer.org", "abc123", config);
        expect(apex.isApex).toBe(true);
        expect(apex.routingTargetType).toBe("A_OR_ALIAS");
        expect(apex.txtRecordName).toBe("_launchpad.customer.org");
        expect(apex.txtRecordValue).toBe("launchpad-verify=abc123");
        expect(apex.routingTargetHint).toContain("203.0.113.10");

        const sub = buildDnsInstructions("app.customer.org", "abc123", config);
        expect(sub.isApex).toBe(false);
        expect(sub.routingTargetType).toBe("CNAME");
        expect(sub.routingTargetHint).toBe("CNAME ingress.example.net");
    });
});

describe("verifyDnsTxtRecord", () => {
    it("matches multi-chunk TXT records and handles ENOTFOUND gracefully", async () => {
        const ok = await verifyDnsTxtRecord("app.customer.org", "tok123", async (name) => {
            expect(name).toBe("_launchpad.app.customer.org");
            return [["launchpad-", "verify=tok123"]];
        });
        expect(ok.verified).toBe(true);

        const missing = await verifyDnsTxtRecord("app.customer.org", "tok123", async () => {
            const err = new Error("ENOTFOUND") as Error & { code: string };
            err.code = "ENOTFOUND";
            throw err;
        });
        expect(missing.verified).toBe(false);

        const wrong = await verifyDnsTxtRecord("app.customer.org", "tok123", async () => [
            ["launchpad-verify=other"],
        ]);
        expect(wrong.verified).toBe(false);
    });
});

describe("parseCustomDomainConfig", () => {
    const base = {
        LAUNCHPAD_DEPLOYMENTS: "on",
        LAUNCHPAD_ALIASES: "on",
        LAUNCHPAD_BASE_URL: "https://control.example.com",
        LAUNCHPAD_APPS_DOMAIN: "sites.example.net",
    };

    it("defaults to off and requires LAUNCHPAD_ALIASES=on when enabled", () => {
        expect(parseCustomDomainConfig(base).enabled).toBe(false);
        expect(() =>
            parseCustomDomainConfig({
                ...base,
                LAUNCHPAD_ALIASES: "off",
                LAUNCHPAD_CUSTOM_DOMAINS: "on",
            }),
        ).toThrow(/LAUNCHPAD_ALIASES=on/);

        const enabled = parseCustomDomainConfig({
            ...base,
            LAUNCHPAD_CUSTOM_DOMAINS: "on",
            LAUNCHPAD_CUSTOM_DOMAIN_APEX_IPV4: "203.0.113.10",
        });
        expect(enabled.enabled).toBe(true);
        if (enabled.enabled) {
            expect(enabled.cnameTarget).toBe("sites.example.net");
            expect(enabled.apexIpv4).toBe("203.0.113.10");
        }
    });
});
