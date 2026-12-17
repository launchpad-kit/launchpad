import { describe, expect, it } from "vitest";
import { formatBytes, parseNextLink } from "./pagination";

describe("pagination helpers", () => {
    it("extracts relative next links under /api/v1", () => {
        expect(
            parseNextLink('</api/v1/organizations/o1/apps?limit=20&cursor=abc>; rel="next"'),
        ).toBe("/organizations/o1/apps?limit=20&cursor=abc");
        expect(parseNextLink(null)).toBeNull();
        expect(parseNextLink('</api/v1/organizations?limit=10>; rel="prev"')).toBeNull();
    });

    it("formats byte counts cleanly", () => {
        expect(formatBytes(0)).toBe("0 B");
        expect(formatBytes(512)).toBe("512 B");
        expect(formatBytes(2048)).toBe("2.0 KB");
        expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
    });
});
