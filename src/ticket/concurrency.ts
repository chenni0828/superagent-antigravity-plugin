import path from "node:path";
import fs from "node:fs";
import { enqueueCompletion } from "../notification/outbox.js";
import type { SlotType, SuperAgentConfig } from "../shared/types.js";
import type { SuperAgentDatabase } from "../storage/db.js";

export interface SlotUsageSnapshot {
  normalActive: number;
  normalLimit: number;
  followupActive: number;
  followupLimit: number;
  totalActive: number;
  totalLimit: number;
}

export function isProcessAlive(pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as { code?: string }).code;
    // EPERM means the process exists but belongs to another privilege context.
    return code === "EPERM";
  }
}

export function getSlotUsage(
  storage: SuperAgentDatabase,
  config: SuperAgentConfig
): SlotUsageSnapshot {
  const rows = storage.db
    .prepare(
      `SELECT slot_type, COUNT(*) as cnt
       FROM ticket_runs
       WHERE status = 'running'
       GROUP BY slot_type`
    )
    .all() as Array<{ slot_type: string; cnt: number }>;

  let normalActive = 0;
  let followupActive = 0;
  for (const row of rows) {
    if (row.slot_type === "human_followup") {
      followupActive = Number(row.cnt);
    } else {
      normalActive += Number(row.cnt);
    }
  }

  return {
    normalActive,
    normalLimit: config.maxNormalConcurrency,
    followupActive,
    followupLimit: config.maxFollowupConcurrency,
    totalActive: normalActive + followupActive,
    totalLimit: config.maxNormalConcurrency + config.maxFollowupConcurrency,
  };
}

/**
 * DeepSeek SuperAgent concurrency rule:
 * - New work and review rework MUST fit inside normal slots (default 3).
 * - Human follow-up requests try normal slots first, and if full may spill into
 *   the dedicated +1 human_followup reserve slot.
 */
export function resolveAvailableSlot(
  usage: SlotUsageSnapshot,
  isHumanFollowup: boolean
): SlotType | null {
  if (usage.normalActive < usage.normalLimit) {
    return "normal";
  }
  if (isHumanFollowup && usage.followupActive < usage.followupLimit) {
    return "human_followup";
  }
  return null;
}

export interface ReconcileResult {
  recoveredRuns: string[];
  stillAliveRuns: string[];
}

export function reconcileOrphanRuns(storage: SuperAgentDatabase): ReconcileResult {
  const now = new Date().toISOString();
  const recoveredRuns: string[] = [];
  const lastMessages: string[] = [];
  const stillAliveRuns: string[] = [];

  storage.withTransaction(() => {
    const runningRows = storage.db
      .prepare(
        `SELECT run_id, ticket_id, engine, owner_pid, worker_pid, log_file_path
         FROM ticket_runs
         WHERE status = 'running'`
      )
      .all() as Array<{
      run_id: string;
      ticket_id: string;
      engine: string;
        log_file_path: string | null;
      owner_pid: number;
      worker_pid: number | null;
    }>;

    for (const row of runningRows) {
      // Never prematurely reclaim while the owning MCP process is still alive:
      // a live owner will receive the child's close event and commit the final summary.
      // Native conversations belong to Antigravity and can outlive the MCP server.
      // The original conversation resumes their receipts or records a host failure.
      if (row.engine === "gemini_subagent" || isProcessAlive(row.owner_pid)) {
        stillAliveRuns.push(row.run_id);
        continue;
      }
      if (isProcessAlive(row.worker_pid)) {
        stillAliveRuns.push(row.run_id);
        continue;
      }

      storage.db
        .prepare(
          `UPDATE ticket_runs
           SET status = 'stopped',
               error_message = COALESCE(error_message, '检测到进程已退出，自动回收孤儿运行状态'),
               ended_at = ?
           WHERE run_id = ?`
        )
        .run(now, row.run_id);

      storage.db
        .prepare(
          `UPDATE tickets
           SET status = 'stopped',
               active_run_id = CASE WHEN active_run_id = ? THEN NULL ELSE active_run_id END,
               gemini_subagent_state = CASE
                 WHEN engine = 'gemini_subagent' AND gemini_subagent_id IS NOT NULL THEN 'killed'
                 ELSE gemini_subagent_state
               END,
               last_error = '上次执行进程已不在运行，已安全标记为 stopped，可恢复执行',
               updated_at = ?
           WHERE id = ? AND status = 'running'`
        )
        .run(row.run_id, now, row.ticket_id);

      storage.db
        .prepare(
          `INSERT INTO ticket_events (ticket_id, run_id, level, kind, message, created_at)
           VALUES (?, ?, 'warn', 'orphan_recovered', ?, ?)`
        )
        .run(
          row.ticket_id,
          row.run_id,
          `确认原运行进程已退出，回收运行槽位（owner_pid=${row.owner_pid}，worker_pid=${row.worker_pid}）`,
          now
        );

      storage.db.prepare(`UPDATE ticket_followups SET status = 'failed_delivery', delivery_error = ?, updated_at = ?
        WHERE run_id = ? AND status = 'claimed'`).run("送达确认前运行进程已退出", now, row.run_id);
      enqueueCompletion(storage, row.run_id, "stopped", now);
      const log = row.log_file_path;
      if (row.engine === "codex_cli" && log && path.dirname(path.resolve(log)) === storage.logsDir &&
        path.basename(log).startsWith(row.ticket_id + "-") && /^T-\d+-\d+\.jsonl$/.test(path.basename(log))) {
        lastMessages.push(log.slice(0, -6) + "-last.json");
      }
      recoveredRuns.push(row.run_id);
    }
  });

  for (const file of lastMessages) fs.rmSync(file, { force: true });
  return { recoveredRuns, stillAliveRuns };
}
