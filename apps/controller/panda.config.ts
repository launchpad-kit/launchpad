import { defineConfig } from "@pandacss/dev";
import basePreset from "@pandacss/preset-base";
import pandaPreset from "@pandacss/preset-panda";
import { compilePreset } from "@pureform/panda-adapter";
import { staticCss } from "./.pureform/panda";
import pureformConfig from "./pureform.config";

export default defineConfig({
    presets: [
        basePreset,
        pandaPreset,
        compilePreset(pureformConfig, { prefix: "pf", pandaPrefix: "pf" }),
    ],
    prefix: "pf",
    preflight: true,
    include: ["./src/**/*.{js,jsx,ts,tsx}"],
    staticCss,
    outdir: "./styled-system",
    minify: true,
    optimize: {
        removeUnusedTokens: true,
        removeUnusedKeyframes: true,
        smartCompoundVariants: true,
    },
    globalCss: {
        "html, body": {
            margin: 0,
            padding: 0,
            minHeight: "100dvh",
            backgroundColor: "surface",
            color: "onSurface",
            fontFamily: "plain",
            WebkitFontSmoothing: "antialiased",
        },
        "code, pre": {
            fontFamily: "mono",
            fontSize: "0.875em",
        },
    },
});
