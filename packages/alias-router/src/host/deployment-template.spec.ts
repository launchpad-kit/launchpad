import { describe, expect, it } from "vitest";
import {
    DEFAULT_DEPLOYMENT_HOSTNAME_TEMPLATE,
    DEFAULT_LEGACY_DEPLOYMENT_HOSTNAME_TEMPLATE,
    matchDeploymentHostnames,
    parseDeploymentHostnameTemplate,
} from "./deployment-template";

const DOMAIN = "sites.example.net";

describe("parseDeploymentHostnameTemplate", () => {
    it("matches the default deployment hostname shape and nothing else", () => {
        const matcher = parseDeploymentHostnameTemplate(
            DEFAULT_DEPLOYMENT_HOSTNAME_TEMPLATE,
            DOMAIN,
        );
        expect(matcher.test("example-fumh321vdn-deploy.sites.example.net")).toBe(true);
        expect(matcher.test("example-fumh321vdn-deploy.sites.example.net.evil")).toBe(false);
        expect(matcher.test("example-fumh321vdn.sites.example.net")).toBe(false);
        expect(matcher.test("example-fumh321vd-deploy.sites.example.net")).toBe(false);
        expect(matcher.test("EXAMPLE-fumh321vdn-deploy.sites.example.net")).toBe(false);
        expect(matcher.test("view-demo-abc1234567.sites.example.net")).toBe(false);
    });

    it("combines the current and legacy default shapes", () => {
        const matcher = matchDeploymentHostnames([
            parseDeploymentHostnameTemplate(DEFAULT_DEPLOYMENT_HOSTNAME_TEMPLATE, DOMAIN),
            parseDeploymentHostnameTemplate(DEFAULT_LEGACY_DEPLOYMENT_HOSTNAME_TEMPLATE, DOMAIN),
        ]);
        expect(matcher.test("demo-abc1234567-deploy.sites.example.net")).toBe(true);
        expect(matcher.test("demo-abc1234567-preview.sites.example.net")).toBe(true);
        expect(matcher.test("demo-abc1234567-other.sites.example.net")).toBe(false);
    });

    it("supports a custom literal layout and anchors the apps domain", () => {
        const matcher = parseDeploymentHostnameTemplate("lp-{id}-{slug}", "sites.example.net");
        expect(matcher.test("lp-abc1234567-demo.sites.example.net")).toBe(true);
        expect(matcher.test("lp-abc1234567-demo.sites.example.net.evil")).toBe(false);
        expect(matcher.test("lp-abc1234567-demo.other.example.net")).toBe(false);
    });

    it("escapes literal fragments equal to 'id' or 'slug'", () => {
        const leadingId = parseDeploymentHostnameTemplate("id{slug}-{id}", "sites.example.net");
        expect(leadingId.test("iddemo-abc1234567.sites.example.net")).toBe(true);
        expect(leadingId.test("abc1234567-demo.sites.example.net")).toBe(false);

        const literalSlug = parseDeploymentHostnameTemplate(
            "slug-{id}-{slug}",
            "sites.example.net",
        );
        expect(literalSlug.test("slug-abc1234567-demo.sites.example.net")).toBe(true);
        expect(literalSlug.test("demo-abc1234567-demo.sites.example.net")).toBe(false);
    });

    it.each([
        ["", "empty"],
        ["{slug}", "both"],
        ["{slug}-{id}-{id}", "exactly once"],
        ["{slug}-{id}-{other}", "literal"],
        ["-{slug}-{id}", "start"],
        ["{slug}-{id}-", "end"],
        ["ab--{slug}-{id}", "third and fourth"],
        ["{slug}-{id}-deploy-deploy-deploy-deploy-deploy", "DNS allows"],
    ])("refuses %s", (template, message) => {
        expect(() => parseDeploymentHostnameTemplate(template, DOMAIN)).toThrow(message);
    });
});
