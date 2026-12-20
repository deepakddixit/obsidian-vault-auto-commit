import esbuild from "esbuild";
import { builtinModules } from "node:module";

const test = process.argv.includes("--test");
const builtins = [...builtinModules, ...builtinModules.map((m) => `node:${m}`)];

if (test) {
  // Obsidian-free core, bundled for the Node test runner.
  await esbuild.build({
    entryPoints: ["src/core.ts"],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node18",
    outfile: "dist/core.cjs",
    logLevel: "warning",
  });
} else {
  await esbuild.build({
    entryPoints: ["src/main.ts"],
    bundle: true,
    format: "cjs",
    target: "es2020",
    platform: "node",
    external: ["obsidian", "electron", ...builtins],
    outfile: "main.js",
    logLevel: "warning",
    sourcemap: false,
  });
}
