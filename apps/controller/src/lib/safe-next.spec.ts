import { describe, expect, it } from "vitest";
import { nextDestination, safeNext } from "./safe-next";

describe("safeNext", () => {
    it("keeps same-site paths", () => {
        expect(safeNext("/")).toBe("/");
        expect(safeNext("/orgs/abc?x=1#top")).toBe("/orgs/abc?x=1#top");
        expect(safeNext("/accept-invitation?token=abc_-")).toBe("/accept-invitation?token=abc_-");
    });

    it("rejects anything that could leave the site", () => {
        for (const bad of [
            "//evil.com",
            "/\\evil.com",
            "/\\/evil.com",
            "/\t/evil.com",
            "/\n/evil.com",
            "/a/..//evil.com",
            "https://evil.com",
            "javascript:alert(1)",
            "evil.com",
            "",
            undefined,
            42,
        ]) {
            expect(safeNext(bad), JSON.stringify(bad)).toBeUndefined();
        }
    });

    it("never returns a protocol-relative result, even for encoded slashes", () => {
        const result = safeNext("/%2F%2Fevil.com/");
        expect(result === undefined || !result.startsWith("//")).toBe(true);
    });
});

describe("nextDestination", () => {
    it("defaults to root when next is omitted", () => {
        expect(nextDestination()).toEqual({ to: "/" });
    });

    it("preserves pathname, query values containing //, repeated keys, and hash", () => {
        expect(nextDestination("/accept-invitation?token=a//b#confirm")).toEqual({
            to: "/accept-invitation",
            search: { token: "a//b" },
            hash: "confirm",
        });
        expect(nextDestination("/orgs/abc?tag=a&tag=b&tag=c")).toEqual({
            to: "/orgs/abc",
            search: { tag: ["a", "b", "c"] },
        });
    });
});
