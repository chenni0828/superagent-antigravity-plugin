import { pluginDataDir } from "../storage/data-dir.js";
import { evaluateOrchestratorGuard, type PreToolUsePayload } from "./guard.js";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf-8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

async function main(): Promise<void> {
  try {
    const raw = (await readStdin()).trim();
    if (!raw) {
      process.stdout.write(JSON.stringify({ decision: "allow" }));
      return;
    }
    const payload = JSON.parse(raw) as PreToolUsePayload;
    const result = evaluateOrchestratorGuard(payload, pluginDataDir());
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    process.stdout.write(JSON.stringify({ decision: "deny", reason: (error as Error).message }));
  }
}

void main();
