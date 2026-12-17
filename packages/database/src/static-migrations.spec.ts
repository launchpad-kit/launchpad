import { readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { STATIC_MIGRATIONS } from "./static-migrations";

describe("STATIC_MIGRATIONS", () => {
    it("matches every migration file in src/migrations/", () => {
        const folder = path.join(import.meta.dirname, "migrations");
        const onDisk = readdirSync(folder)
            .filter((file) => !/\.d\.[cm]?ts$/.test(file))
            .map((file) => file.replace(/\.[cm]?[tj]s$/, ""))
            .sort();
        const registered = Object.keys(STATIC_MIGRATIONS).sort();
        expect(registered).toEqual(onDisk);
        for (const [name, migration] of Object.entries(STATIC_MIGRATIONS)) {
            expect(typeof migration.up, `migration ${name} must export up`).toBe("function");
        }
    });
});
