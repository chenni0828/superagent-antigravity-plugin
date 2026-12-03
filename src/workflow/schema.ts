export const workflowSchema = `
  CREATE TABLE IF NOT EXISTS workflow_integrations (
    flow TEXT PRIMARY KEY REFERENCES workflows(id), base_sha TEXT NOT NULL, tip_sha TEXT NOT NULL,
    worktree_path TEXT NOT NULL, branch TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active',
    main_sha TEXT, cleanup_error TEXT, needs_main TEXT, accept_quote TEXT, accept_version INTEGER
  );
  CREATE TABLE IF NOT EXISTS workflows (
    id TEXT PRIMARY KEY, conversation TEXT NOT NULL, workspace TEXT NOT NULL, goal TEXT NOT NULL,
    mode TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'planning', version INTEGER NOT NULL DEFAULT 0,
    question TEXT, last_input TEXT, created_at TEXT NOT NULL, items TEXT NOT NULL DEFAULT '[]',
    replan_after INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX IF NOT EXISTS workflow_active_scope ON workflows(conversation, workspace) WHERE state!='completed';
  CREATE TABLE IF NOT EXISTS workflow_versions (
    flow TEXT NOT NULL REFERENCES workflows(id), version INTEGER NOT NULL, items TEXT NOT NULL,
    reason TEXT NOT NULL, PRIMARY KEY(flow,version)
  );
  CREATE TABLE IF NOT EXISTS workflow_assignments (
    id TEXT PRIMARY KEY, flow TEXT NOT NULL REFERENCES workflows(id), item TEXT NOT NULL, revision INTEGER NOT NULL,
    purpose TEXT NOT NULL, profile TEXT NOT NULL, base_sha TEXT NOT NULL, work_run TEXT, candidate TEXT, snapshot TEXT,
    released INTEGER NOT NULL DEFAULT 0, retired INTEGER NOT NULL DEFAULT 0, note TEXT,
    report_uri TEXT, evidence_pages INTEGER NOT NULL DEFAULT 0, verification TEXT, checks_json TEXT NOT NULL DEFAULT '[]',
    release_event INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS workflow_current_assignment ON workflow_assignments(flow,item,revision,purpose) WHERE retired=0;
  CREATE TABLE IF NOT EXISTS workflow_evidence (
    assignment TEXT NOT NULL REFERENCES workflow_assignments(id), page INTEGER NOT NULL, body TEXT NOT NULL,
    token TEXT NOT NULL, PRIMARY KEY(assignment,page)
  );
  CREATE TABLE IF NOT EXISTS workflow_events (
    id INTEGER PRIMARY KEY, flow TEXT NOT NULL REFERENCES workflows(id), kind TEXT NOT NULL,
    message TEXT NOT NULL, created_at TEXT NOT NULL, model TEXT
  );
  CREATE INDEX IF NOT EXISTS workflow_event_lookup ON workflow_events(flow,id);
  CREATE TABLE IF NOT EXISTS workflow_command_trees (
    event_id INTEGER PRIMARY KEY REFERENCES command_evidence(event_id) ON DELETE CASCADE, tree_sha TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS workflow_main_slots (
    repository TEXT PRIMARY KEY, assignment TEXT NOT NULL UNIQUE REFERENCES workflow_assignments(id),
    owner_pid INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS workflow_slot_settled AFTER UPDATE OF retired,released ON workflow_assignments
    WHEN NEW.retired=1 OR NEW.released=1 BEGIN
      DELETE FROM workflow_main_slots WHERE assignment=NEW.id;
    END;
  CREATE TRIGGER IF NOT EXISTS workflow_slot_terminal AFTER UPDATE OF status ON tickets
    WHEN NEW.status IN ('stopped','failed','out_of_scope') OR
      (NEW.status='archived' AND NEW.deliverable_kind='changes' AND NEW.applied_commit_sha IS NOT NULL) BEGIN
      DELETE FROM workflow_main_slots WHERE assignment IN (
        SELECT work.id FROM workflow_assignments work JOIN workflow_assignments changed
        ON work.flow=changed.flow AND work.item=changed.item AND work.revision=changed.revision
        WHERE work.purpose='work' AND changed.retired=0 AND changed.id=NEW.dispatch_id AND changed.item=NEW.dispatch_item
      );
    END;
  CREATE TRIGGER IF NOT EXISTS workflow_slot_before_run BEFORE INSERT ON ticket_runs
    WHEN EXISTS(SELECT 1 FROM tickets t JOIN workflow_assignments a ON a.id=t.dispatch_id AND a.item=t.dispatch_item
      WHERE t.id=NEW.ticket_id AND t.deliverable_kind='changes' AND a.purpose='work' AND NOT EXISTS(
        SELECT 1 FROM workflow_main_slots slot WHERE slot.assignment=a.id)) BEGIN
      SELECT RAISE(ABORT,'仓库写入阶段名额已释放，请由原对话重新派发。');
    END;
`;
