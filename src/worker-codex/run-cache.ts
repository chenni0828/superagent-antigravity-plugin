import fs from "node:fs";
import path from "node:path";
import type { SuperAgentDatabase } from "../storage/db.js";

function cacheRoot(storage: SuperAgentDatabase) {
  const parent = fs.realpathSync(storage.dataDir);
  const root = path.join(parent, "worker-caches");
  fs.mkdirSync(root, { recursive: true });
  if (fs.realpathSync(root) !== root || fs.lstatSync(root).isSymbolicLink()) throw new Error("Worker 缓存根目录指向外部路径。");
  return root;
}

export function createRunCache(storage: SuperAgentDatabase, runId: string) {
  if (!/^run_\d+_[0-9a-f]{8}$/.test(runId)) throw new Error("缓存轮次编号无效。");
  const dir = path.join(cacheRoot(storage), runId);
  fs.mkdirSync(dir);
  return dir;
}

export function cacheEnvironment(dir: string) {
  return {
    TMP: dir, TEMP: dir, TMPDIR: dir,
    GRADLE_USER_HOME: path.join(dir, "gradle"), CARGO_TARGET_DIR: path.join(dir, "cargo-target"),
    npm_config_cache: path.join(dir, "npm"), XDG_CACHE_HOME: path.join(dir, "xdg"),
  };
}

export function cleanRunCache(storage: SuperAgentDatabase, runId: string) {
  if (!/^run_\d+_[0-9a-f]{8}$/.test(runId)) return;
  const dir = path.join(cacheRoot(storage), runId);
  if (!fs.existsSync(dir)) return;
  if (fs.lstatSync(dir).isSymbolicLink() || fs.realpathSync(dir) !== dir) throw new Error("缓存目录已替换，保留现场。");
  const run = storage.db.prepare("SELECT status, worker_pid FROM ticket_runs WHERE run_id=?").get(runId);
  if (!run || run.status === "running") return;
  if (run.worker_pid) {
    try { process.kill(Number(run.worker_pid), 0); return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return; }
  }
  fs.rmSync(dir, { recursive: true });
}

export function retryRunCaches(storage: SuperAgentDatabase) {
  for (const entry of fs.readdirSync(cacheRoot(storage))) {
    try { cleanRunCache(storage, entry); }
    catch (error) { console.warn("Worker 缓存保留", entry, (error as Error).message); }
  }
}
