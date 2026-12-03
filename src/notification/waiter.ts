import { randomUUID } from "node:crypto";
import type { SuperAgentDatabase } from "../storage/db.js";

interface WaitLease { token: string; owner: string | null; until: number }

export function getWaitToken(storage: SuperAgentDatabase, runId: string): string {
  const key = "wait:" + runId;
  return storage.withTransaction(() => {
    const row = storage.db.prepare("SELECT value_json FROM kv_settings WHERE key=?").get(key);
    if (row) return (JSON.parse(String(row.value_json)) as WaitLease).token;
    const lease: WaitLease = {token:randomUUID(), owner:null, until:0};
    storage.db.prepare("INSERT INTO kv_settings VALUES(?,?,?)").run(key, JSON.stringify(lease), new Date().toISOString());
    return lease.token;
  });
}

export function claimWait(storage: SuperAgentDatabase, ticketId: string, runId: string,
  conversation: string, token?: string, now = Date.now()) {
  storage.withTransaction(() => {
    const run = storage.db.prepare(`SELECT t.origin_conversation, r.status, r.wait_strategy
      FROM ticket_runs r JOIN tickets t ON t.id=r.ticket_id WHERE t.id=? AND r.run_id=?`).get(ticketId,runId);
    if (!run) throw new Error("工单与轮次不匹配。");
    if (run.origin_conversation === conversation) return;
    const key = "wait:" + runId;
    const row = storage.db.prepare("SELECT value_json FROM kv_settings WHERE key=?").get(key);
    const lease = row && JSON.parse(String(row.value_json)) as WaitLease;
    if (!lease || !token || token !== lease.token) throw new Error("只读监听者需要本轮派发回执中的 waitToken。");
    if (lease.owner !== conversation && lease.until > now) throw new Error("已有只读监听者负责此轮，请复用原监听会话。");
    lease.owner = conversation;
    // A wait lasts up to 150s. Allow another listener to take over after a lost host.
    lease.until = now + 180_000;
    storage.db.prepare("UPDATE kv_settings SET value_json=?,updated_at=? WHERE key=?")
      .run(JSON.stringify(lease),new Date(now).toISOString(),key);
    if (run.wait_strategy === "sidecar") {
      storage.db.prepare("UPDATE ticket_runs SET wait_strategy='waiter' WHERE run_id=?").run(runId);
      storage.db.prepare(`UPDATE completion_notifications SET delivery_state='withdrawn',lease_until=NULL
        WHERE run_id=? AND delivery_state IN ('pending','sending')`).run(runId);
    }
  });
}
