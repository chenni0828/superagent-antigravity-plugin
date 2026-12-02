import { build as esbuild } from "esbuild";
import { build as viteBuild } from "vite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverOutDir = path.join(rootDir, "dist", "server");
const hooksOutDir = path.join(rootDir, "dist", "hooks");
const uiOutDir = path.join(rootDir, "dist", "ui");

fs.mkdirSync(serverOutDir, { recursive: true });
fs.mkdirSync(hooksOutDir, { recursive: true });
fs.mkdirSync(uiOutDir, { recursive: true });

console.log("[build] Bundling MCP server...");
await esbuild({
  entryPoints: [path.join(rootDir, "src", "mcp-server", "index.ts")],
  outfile: path.join(serverOutDir, "index.js"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: true,
  external: ["node:*"],
  banner: {
    js: 'import { createRequire as __superagentCreateRequire } from "node:module"; const require = __superagentCreateRequire(import.meta.url);',
  },
});

console.log("[build] Bundling Orchestrator read-only PreToolUse hook...");
await esbuild({
  entryPoints: [path.join(rootDir, "src", "orchestrator-guard", "hook-cli.ts")],
  outfile: path.join(hooksOutDir, "orchestrator-guard.js"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: false,
  external: ["node:*"],
});

await esbuild({
  entryPoints: [path.join(rootDir, "src", "sidecar", "cli.ts")],
  outfile: path.join(rootDir, "dist", "sidecars", "completion-notifier.js"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  external: ["node:*"],
});

fs.copyFileSync(
  path.join(rootDir, "src", "shared", "worker-output.schema.json"),
  path.join(serverOutDir, "worker-output.schema.json")
);

console.log("[build] Bundling single-file MCP App console UI...");
await viteBuild({
  configLoader: "runner",
  configFile: path.join(rootDir, "vite.config.ts"),
});

const builtIndex = path.join(uiOutDir, "index.html");
const targetConsole = path.join(uiOutDir, "console.html");
if (fs.existsSync(builtIndex)) {
  fs.renameSync(builtIndex, targetConsole);
}

if (!fs.existsSync(targetConsole)) {
  throw new Error(`Expected built console UI at ${targetConsole}`);
}

for (const entry of ["server/index.js","server/worker-output.schema.json","hooks/orchestrator-guard.js","sidecars/completion-notifier.js","ui/console.html"]) {
  if (!fs.statSync(path.join(rootDir,"dist",entry)).size) throw new Error("Empty build output: " + entry);
}
console.log("[build] Done.");
