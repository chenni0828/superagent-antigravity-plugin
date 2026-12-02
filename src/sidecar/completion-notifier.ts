import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { canSend, claimDueNotifications, failNotificationAttempt, markNotificationDelivered, recordRelayHeartbeat } from "../notification/outbox.js";
import type { SuperAgentDatabase } from "../storage/db.js";

const execute = promisify(execFile);

export function resolveLauncher(env = process.env) {
  const host = env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
  const name = host || env.SUPERAGENT_AGENTAPI_PATH?.trim() || (process.platform === "win32" ? "agentapi.exe" : "agentapi");
  const explicit = host || env.SUPERAGENT_AGENTAPI_PATH;
  const candidates = path.basename(name) !== name || (explicit && fs.existsSync(name)) ? [path.resolve(name)] :
    (env.PATH ?? "").split(path.delimiter).filter(Boolean).map(dir => path.join(dir, name));
  const file = candidates.find(candidate => fs.statSync(candidate, { throwIfNoEntry: false })?.isFile());
  if (!file || /\.(bat|cmd)$/i.test(file)) throw new Error("AgentAPI 启动器不可用，请设置 ANTIGRAVITY_AGENTAPI_EXE 指向 language_server.exe。");
  const script = !host && /\.[cm]?js$/i.test(file);
  fs.accessSync(file, script ? fs.constants.R_OK : fs.constants.X_OK);
  return { exe: script ? process.execPath : file, prefix: host ? ["agentapi"] : script ? [file] : [] };
}

export class CompletionNotifierSidecar {
  constructor(private readonly storage: SuperAgentDatabase, private readonly launcher = resolveLauncher) { }

  heartbeat() {
    let error: string | null = null;
    try { this.launcher(); } catch (cause) { error = (cause as Error).message; }
    recordRelayHeartbeat(this.storage, error);
  }

  async pollOnce(): Promise<boolean> {
    const [row] = claimDueNotifications(this.storage);
    if (!row || !canSend(this.storage, row)) return false;
    try {
      const { exe, prefix } = this.launcher();
      await execute(exe, [...prefix, "send-message", row.conversationId!, row.message], { windowsHide: true, timeout: 30_000 });
    } catch (cause) {
      // execFile's error message includes the complete argv.
      const code = (cause as NodeJS.ErrnoException).code;
      const reason = code ? `AgentAPI 发送失败（${code}）` : "AgentAPI 启动或发送失败，请检查可执行文件。";
      failNotificationAttempt(this.storage, row.id, row.leaseUntil, reason);
      return true;
    }
    markNotificationDelivered(this.storage, row.id, row.leaseUntil);
    return true;
  }
}
