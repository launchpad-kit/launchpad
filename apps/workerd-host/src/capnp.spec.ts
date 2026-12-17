import { describe, expect, it } from "vitest";
import { capnpString, renderWorkerdConfig } from "./capnp";

describe("capnp config renderer", () => {
    it("escapes control characters and quotes safely", () => {
        expect(capnpString('a"b\\c\nd')).toBe('"a\\"b\\\\c\\nd"');
        expect(() => capnpString("bad\0null")).toThrow(/NUL/);
    });

    it("renders a valid single-worker config with text env bindings", () => {
        const cfg = renderWorkerdConfig({
            port: 18080,
            entrypoint: "index.js",
            moduleFile: "worker.mjs",
            compatibilityDate: "2026-12-01",
            env: { API_MODE: "prod", GREETING: 'hi "there"' },
        });
        expect(cfg).toContain('address = "127.0.0.1:18080"');
        expect(cfg).toContain('(name = "index.js", esModule = embed "worker.mjs")');
        expect(cfg).toContain('compatibilityDate = "2026-12-01"');
        expect(cfg).toContain('(name = "API_MODE", text = "prod")');
        expect(cfg).toContain('(name = "GREETING", text = "hi \\"there\\"")');
    });

    it("rejects invalid ports, dates, and env names", () => {
        expect(() =>
            renderWorkerdConfig({
                port: 80,
                entrypoint: "index.js",
                moduleFile: "worker.mjs",
                compatibilityDate: "2026-12-01",
                env: {},
            }),
        ).toThrow(/port/);
        expect(() =>
            renderWorkerdConfig({
                port: 18080,
                entrypoint: "index.js",
                moduleFile: "worker.mjs",
                compatibilityDate: "2026/12/01",
                env: {},
            }),
        ).toThrow(/compatibilityDate/);
        expect(() =>
            renderWorkerdConfig({
                port: 18080,
                entrypoint: "index.js",
                moduleFile: "worker.mjs",
                compatibilityDate: "2026-12-01",
                env: { "1BAD": "x" },
            }),
        ).toThrow(/binding name/);
    });
});
