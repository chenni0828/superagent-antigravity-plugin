import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { pluginDataDir } from "../storage/data-dir.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSuperAgentServer } from "./server.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const dataDir = pluginDataDir();
const consoleHtmlPath = path.resolve(currentDir, "..", "ui", "console.html");
const outputSchemaPath = path.resolve(currentDir, "worker-output.schema.json");

const bundle = createSuperAgentServer({
  dataDir,
  consoleHtmlPath,
  outputSchemaPath,
});

const transport = new StdioServerTransport();
await bundle.server.connect(transport);

const shutdown = () => {
  try {
    bundle.close();
  } catch {
    // Ignore close errors during exit.
  }
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
