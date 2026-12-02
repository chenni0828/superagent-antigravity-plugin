import os from "node:os";
import path from "node:path";

export function pluginDataDir(argv = process.argv.slice(2)): string {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--data-dir" && argv[i + 1]) {
      return path.resolve(argv[i + 1]!);
    }
    if (arg?.startsWith("--data-dir=")) {
      return path.resolve(arg.slice("--data-dir=".length));
    }
  }
  return path.resolve(process.env.SUPERAGENT_DATA_DIR?.trim() || process.env.PLUGIN_DATA?.trim() ||
    path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "superagent"));
}
