import type { SuperAgentDatabase } from "../storage/db.js";
import { canonicalPath, runGit } from "../workspace/worktree.js";
import type { Assignment } from "./store.js";

function ownerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Called inside BEGIN IMMEDIATE to reserve isolated work while keeping other flows out of this repository. */
export function claimWriteSlot(storage: SuperAgentDatabase, workspace: string, work: Assignment) {
  if (work.released || ["failed", "stopped", "out_of_scope"].includes(work.ticketStatus ?? "")) {
    throw new Error("此实施轮次已经结束，请读取回执或登记返工后重新派发。");
  }
  const commonDir = runGit(workspace, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim();
  const repository = canonicalPath(commonDir);
  const prefix = repository + "\n";
  const holders = storage.db.prepare(`SELECT s.assignment, s.owner_pid, a.flow, t.id AS ticket, t.status
    FROM workflow_main_slots s JOIN workflow_assignments a ON a.id=s.assignment
    LEFT JOIN tickets t ON t.dispatch_id=a.id AND t.dispatch_item=a.item
    WHERE s.assignment!=? AND (repository=? OR substr(repository,1,length(?))=?)`).all(work.id, repository, prefix, prefix);
  for (const holder of holders) {
    // A crash before the first run leaves no worker to reconcile. After startup the
    // ticket service owns orphan recovery and its terminal transition releases the slot.
    if ((holder.status === null || holder.status === "queued") && !ownerAlive(Number(holder.owner_pid))) {
      storage.db.prepare("DELETE FROM workflow_main_slots WHERE assignment=?").run(String(holder.assignment));
    } else if (holder.flow !== work.flow) {
      throw new Error(`本仓库已有实施阶段${holder.ticket ? " " + holder.ticket : "正在建单"}，请在其交付、停止或返工后重试。只读探索可继续。`);
    }
  }
  storage.db.prepare(`INSERT INTO workflow_main_slots(repository,assignment,owner_pid) VALUES(?,?,?)
    ON CONFLICT(assignment) DO UPDATE SET owner_pid=excluded.owner_pid`)
    .run(prefix + work.id, work.id, process.pid);
}

/** The receipt remains available for diagnostics. An unstarted attempt need not reserve capacity. */
export function releaseUnstartedWriteSlot(storage: SuperAgentDatabase, assignmentId: string) {
  storage.db.prepare(`DELETE FROM workflow_main_slots WHERE assignment=? AND NOT EXISTS (
    SELECT 1 FROM tickets WHERE dispatch_id=? AND status NOT IN ('queued','stopped','failed','out_of_scope')
  )`).run(assignmentId, assignmentId);
}
