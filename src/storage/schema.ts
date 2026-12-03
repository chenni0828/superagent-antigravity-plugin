export const ticketSchema = `
CREATE TABLE kv_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE ticket_runs (
  run_id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  engine TEXT NOT NULL,
  project_root TEXT NOT NULL,
  worktree_path TEXT,
  branch_name TEXT,
  base_commit_sha TEXT NOT NULL,
  sandbox_mode TEXT,
  slot_type TEXT NOT NULL,
  status TEXT NOT NULL,
  owner_pid INTEGER NOT NULL,
  worker_pid INTEGER,
  thread_id TEXT,
  subagent_conversation_id TEXT,
  model TEXT,
  reasoning_effort TEXT,
  allow_subagents INTEGER NOT NULL DEFAULT 0,
  prompt TEXT NOT NULL,
  outcome TEXT,
  summary TEXT,
  verification_summary TEXT,
  question TEXT,
  error_message TEXT,
  log_file_path TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  dispatch_id TEXT,
  wait_strategy TEXT NOT NULL DEFAULT 'waiter'
);

CREATE TABLE ticket_followups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  prompt TEXT NOT NULL,
  source TEXT NOT NULL,
  reasoning_effort TEXT,
  allow_subagents INTEGER,
  model TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  created_at TEXT NOT NULL,
  dispatch_id TEXT,
  run_id TEXT,
  delivery_error TEXT,
  updated_at TEXT,
  wait_strategy TEXT NOT NULL DEFAULT 'waiter'
);

CREATE TABLE completion_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL UNIQUE,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  run_id TEXT,
  dispatch_id TEXT,
  conversation_id TEXT,
  engine TEXT NOT NULL,
  status TEXT NOT NULL,
  message TEXT NOT NULL,
  delivery_state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_due_at TEXT NOT NULL,
  lease_until TEXT,
  delivered_by TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE ticket_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  run_id TEXT,
  level TEXT NOT NULL,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE dispatches (
  id TEXT PRIMARY KEY,
  message TEXT NOT NULL,
  target_ticket_id TEXT,
  preferred_profile_id TEXT,
  reasoning_effort TEXT,
  allow_subagents INTEGER,
  workspace_root TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE tickets (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  mandate TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  engine TEXT NOT NULL,
  status TEXT NOT NULL,
  workspace_root TEXT NOT NULL,
  base_commit_sha TEXT NOT NULL,
  worktree_path TEXT,
  branch_name TEXT,
  sandbox_mode TEXT,
  codex_thread_id TEXT,
  gemini_subagent_id TEXT,
  gemini_subagent_state TEXT NOT NULL DEFAULT 'none',
  gemini_workspace_mode TEXT,
  active_run_id TEXT,
  model_used TEXT,
  reasoning_effort_used TEXT,
  allow_subagents INTEGER NOT NULL DEFAULT 0,
  require_review INTEGER NOT NULL DEFAULT 1,
  strict_anti_defensive INTEGER NOT NULL DEFAULT 0,
  latest_summary TEXT,
  pending_question TEXT,
  last_error TEXT,
  approved_snapshot_hash TEXT,
  review_note TEXT,
  delivered_commit_sha TEXT,
  delivered_branch TEXT,
  worktree_cleaned INTEGER NOT NULL DEFAULT 0,
  delegations_json TEXT NOT NULL DEFAULT '[]',
  token_usage_json TEXT NOT NULL DEFAULT '{"inputTokens":0,"cachedInputTokens":0,"outputTokens":0}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  baseline_mode TEXT NOT NULL DEFAULT 'head',
  baseline_ref TEXT,
  origin_head_sha TEXT,
  dirty_file_count_at_creation INTEGER,
  applied_commit_sha TEXT,
  delivered_snapshot_hash TEXT,
  deliverable_kind TEXT NOT NULL DEFAULT 'changes',
  source_ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,
  dispatch_id TEXT,
  dispatch_item TEXT,
  report_uri TEXT,
  origin_conversation TEXT,
  artifact_directory TEXT,
  last_dispatch_id TEXT,
  execution_confirmed INTEGER NOT NULL DEFAULT 0,
  delivery_is_current INTEGER NOT NULL DEFAULT 0,
  coding_guidelines TEXT,
  codex_thread_speed TEXT NOT NULL DEFAULT 'inherit',
  merge_base_sha TEXT,
  merge_result_sha TEXT,
  cleanup_error TEXT
);

CREATE TABLE relay_runtime (
  id INTEGER PRIMARY KEY CHECK(id=1),
  heartbeat TEXT,
  launcher_error TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);

CREATE TABLE command_evidence (
  event_id INTEGER PRIMARY KEY REFERENCES ticket_events(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES ticket_runs(run_id) ON DELETE CASCADE,
  command TEXT NOT NULL,
  exit_code INTEGER,
  output_excerpt TEXT NOT NULL DEFAULT ''
);

CREATE INDEX idx_ticket_runs_ticket_status
  ON ticket_runs(ticket_id, status);

CREATE INDEX idx_ticket_followups_ticket_status
  ON ticket_followups(ticket_id, status);

CREATE INDEX idx_completion_due
  ON completion_notifications(delivery_state, next_due_at);

CREATE INDEX idx_ticket_events_ticket_id
  ON ticket_events(ticket_id, id DESC);

CREATE UNIQUE INDEX idx_run_dispatch ON ticket_runs(ticket_id, dispatch_id);

CREATE UNIQUE INDEX idx_followup_dispatch ON ticket_followups(ticket_id, dispatch_id);

CREATE INDEX idx_run_request ON ticket_runs(dispatch_id) WHERE dispatch_id IS NOT NULL;

CREATE INDEX idx_followup_request ON ticket_followups(dispatch_id) WHERE dispatch_id IS NOT NULL;

CREATE UNIQUE INDEX idx_dispatch_item ON tickets(dispatch_id, dispatch_item);
`;
