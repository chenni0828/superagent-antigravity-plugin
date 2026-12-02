import { setTimeout as sleep } from "node:timers/promises";
import { pluginDataDir } from "../storage/data-dir.js";
import { SuperAgentDatabase } from "../storage/db.js";
import { CompletionNotifierSidecar } from "./completion-notifier.js";

const storage = new SuperAgentDatabase(pluginDataDir());
console.error("[completion-notifier] dataDir=" + storage.dataDir);
const notifier = new CompletionNotifierSidecar(storage);
const stop = new AbortController();
const shutdown = () => stop.abort();
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

async function loop(step: () => boolean | Promise<boolean>, interval: number) {
  while (!stop.signal.aborted) {
    try {
      if (await step()) continue;
    } catch (error) {
      const code = (error as { errcode?: number }).errcode ?? 0;
      if ((code & 255) !== 5) throw error;
      console.error("[completion-notifier] SQLITE_BUSY");
    }
    await sleep(interval, undefined, { signal: stop.signal });
  }
}

const tasks = [loop(() => { notifier.heartbeat(); return false; }, 5000), loop(() => notifier.pollOnce(), 2000)];
try {
  await Promise.all(tasks);
} catch (error) {
  if ((error as Error).name !== "AbortError") throw error;
} finally {
  shutdown();
  await Promise.allSettled(tasks);
  storage.close();
}
