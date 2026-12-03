import type { SuperAgentDatabase } from "../storage/db.js";
import { matchesValidationCommand } from "../worker-codex/validation-command.js";
import { snapshotWorkspaceTree } from "../workspace/git-state.js";
import type { TicketRecord, SuperAgentConfig } from "../shared/types.js";

export function executionSandbox(storage: SuperAgentDatabase, ticket: TicketRecord, configured: SuperAgentConfig["codexSandbox"]) {
  if (ticket.deliverableKind !== "report") return configured;
  const verifier = storage.db.prepare(`SELECT 1 FROM workflow_assignments a JOIN tickets t ON t.dispatch_id=a.id AND t.dispatch_item=a.item
    WHERE t.id=? AND a.purpose='verify' AND a.candidate=t.base_commit_sha AND a.retired=0 AND a.released=0`).get(ticket.id);
  if (!verifier) return "read-only";
  if (configured !== "workspace-write") throw new Error("当前沙箱策略无法执行隔离构建验证。");
  return configured;
}

/** A successful validation applies to this tree, even if a later edit occurs in the same worker run. */
export function recordValidationTree(storage:SuperAgentDatabase, ticketId:string, runId:string, eventId:number|bigint, command:string) {
  const rows=storage.db.prepare(`SELECT json_extract(c.value,'$.command') AS command,r.worktree_path AS workspace
    FROM tickets t JOIN ticket_runs r ON r.ticket_id=t.id AND r.run_id=?
    JOIN workflow_assignments a ON a.id=t.dispatch_id AND a.item=t.dispatch_item AND a.retired=0
    JOIN workflows f ON f.id=a.flow JOIN json_each(f.items) i
    JOIN json_each(json_extract(i.value,'$.checks')) c
    WHERE t.id=? AND json_extract(c.value,'$.kind')!='inspection'`).all(runId,ticketId);
  const row = rows.find(check => typeof check.command === "string" && matchesValidationCommand(command,check.command));
  if (row?.workspace) {
    const tree=snapshotWorkspaceTree(String(row.workspace));
    storage.db.prepare("INSERT INTO workflow_command_trees VALUES(?,?)").run(eventId,tree);
  }
}
