import { describe, expect, it } from "vitest";
import {
    DEFAULT_DEPLOYMENT_HOSTNAME_TEMPLATE,
    parseDeploymentHostnameTemplate,
} from "./deployment-template";

const DOMAIN = "launchpad.dpdns.org";

describe("parseDeploymentHostnameTemplate", () => {
    it("matches the default deployment hostname shape and nothing else", () => {
        const matcher = parseDeploymentHostnameTemplate(
            DEFAULT_DEPLOYMENT_HOSTNAME_TEMPLATE,
            DOMAIN,
        );
        expect(matcher.test("example-fumh321vdn-preview.launchpad.dpdns.org")).toBe(true);
        expect(matcher.test("example-fumh321vdn-preview.launchpad.dpdns.org.evil")).toBe(false);
        expect(matcher.test("example-fumh321vdn.launchpad.dpdns.org")).toBe(false);
        expect(matcher.test("example-fumh321vd-preview.launchpad.dpdns.org")).toBe(false);
        expect(matcher.test("EXAMPLE-fumh321vdn-preview.launchpad.dpdns.org")).toBe(false);
        expect(matcher.test("view-hello-5k9nok6xg3.launchpad.dpdns.org")).toBe(false);
    });

    it("supports a custom literal layout and anchors the apps domain", () => {
        const matcher = parseDeploymentHostnameTemplate("lp-{id}-{slug}", "sites.example.net");
        expect(matcher.test("lp-abc1234567-demo.sites.example.net")).toBe(true);
        expect(matcher.test("lp-abc1234567-demo.sites.example.net.evil")).toBe(false);
        expect(matcher.test("lp-abc1234567-demo.other.example.net")).toBe(false);
    });

    it.each([
        ["", "empty"],
        ["{slug}", "both"],
        ["{slug}-{id}-{id}", "exactly once"],
        ["{slug}-{id}-{other}", "literal"],
        ["-{slug}-{id}", "start"],
        ["{slug}-{id}-", "end"],
        ["ab--{slug}-{id}", "third and fourth"],
        ["{slug}-{id}-preview-preview-preview-preview-preview", "DNS allows"],
    ])("refuses %s", (template, message) => {
        expect(() => parseDeploymentHostnameTemplate(template, DOMAIN)).toThrow(message);
    });
});
