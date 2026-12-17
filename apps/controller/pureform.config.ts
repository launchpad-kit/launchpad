import { materialColor, materialTypescale } from "@pureform/material";
import { pureform } from "@pureform/preset";

export default pureform({
    color: materialColor({ seed: "#2563EB" }),
    typography: materialTypescale({
        fonts: {
            mono: {
                families: ["JetBrains Mono", "ui-monospace", "SFMono-Regular", "Menlo", "Consolas"],
                generic: "monospace",
            },
        },
    }),
});
