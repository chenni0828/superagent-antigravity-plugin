import { DEFAULT_CODING_GUIDELINES } from "../registry/defaults.js";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

export class SuperAgentDatabase {
  public readonly db: DatabaseSync;
  public readonly dataDir: string;
  public readonly dbPath: string;
  public readonly logsDir: string;
  public readonly patchesDir: string;
  private closed = false;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.logsDir = path.join(this.dataDir, "logs");
    this.patchesDir = path.join(this.dataDir, "patches");
    fs.mkdirSync(this.logsDir, { recursive: true });
    fs.mkdirSync(this.patchesDir, { recursive: true });

    this.dbPath = path.join(this.dataDir, "superagent.db");
    this.db = new DatabaseSync(this.dbPath);
    this.db.function("unicode_lower", { deterministic: true }, value => String(value).toLowerCase());
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
    `);
    try {
      this.migrate();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private migrate(): void {
    this.db.exec("PRAGMA foreign_keys = OFF");
    try {
      this.withTransaction(() => {
        const version = Number(this.db.prepare("PRAGMA user_version").get()!.user_version);
        if (version > 4) throw new Error(`不支持的数据库版本 ${version}`);
        if (version === 4) return;
        if (version === 0) {
          this.upgradeLegacySchema();
          this.migrateLifecycle();
        }
        if (version < 2) {
          if (this.db.prepare("PRAGMA table_info(tickets)").all().some(row => row.name === "gemini_model_tier")) {
            this.db.exec("ALTER TABLE tickets DROP COLUMN gemini_model_tier");
          }
          this.ensureColumn("tickets", "coding_guidelines", "TEXT");
          this.db.prepare(`UPDATE tickets SET coding_guidelines=CASE WHEN strict_anti_defensive=1 THEN ? ELSE '' END
            WHERE deliverable_kind='changes' AND coding_guidelines IS NULL`).run(DEFAULT_CODING_GUIDELINES);
          this.db.exec("UPDATE ticket_followups SET status='delivered' WHERE status='consumed'");
        }
        if (version < 3) this.db.exec(`
          UPDATE ticket_runs SET wait_strategy='host' WHERE engine='gemini_subagent' AND wait_strategy!='host';
          UPDATE ticket_followups SET wait_strategy='host' WHERE wait_strategy!='host'
            AND ticket_id IN (SELECT id FROM tickets WHERE engine='gemini_subagent');
        `);
        this.ensureColumn("tickets", "codex_thread_speed", "TEXT NOT NULL DEFAULT 'inherit'");
        if (this.db.prepare("PRAGMA foreign_key_check").get()) throw new Error("工单迁移外键校验失败");
        this.db.exec("PRAGMA user_version = 4");
      });
    } finally {
      this.db.exec("PRAGMA foreign_keys = ON");
    }
  }

  private upgradeLegacySchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kv_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tickets (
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
        gemini_model_tier TEXT,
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
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ticket_runs (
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
        ended_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_ticket_runs_ticket_status
        ON ticket_runs(ticket_id, status);

      CREATE TABLE IF NOT EXISTS ticket_followups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        prompt TEXT NOT NULL,
        source TEXT NOT NULL,
        reasoning_effort TEXT,
        allow_subagents INTEGER,
        model TEXT,
        status TEXT NOT NULL DEFAULT 'queued',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_ticket_followups_ticket_status
        ON ticket_followups(ticket_id, status);

      CREATE TABLE IF NOT EXISTS completion_notifications (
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
      CREATE INDEX IF NOT EXISTS idx_completion_due
        ON completion_notifications(delivery_state, next_due_at);

      CREATE TABLE IF NOT EXISTS ticket_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        run_id TEXT,
        level TEXT NOT NULL,
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_ticket_events_ticket_id
        ON ticket_events(ticket_id, id DESC);

      CREATE TABLE IF NOT EXISTS dispatches (
        id TEXT PRIMARY KEY,
        message TEXT NOT NULL,
        target_ticket_id TEXT,
        preferred_profile_id TEXT,
        reasoning_effort TEXT,
        allow_subagents INTEGER,
        workspace_root TEXT,
        created_at TEXT NOT NULL
      );
    `);

    this.ensureColumn("tickets", "baseline_mode", "TEXT NOT NULL DEFAULT 'head'");
    this.ensureColumn("tickets", "baseline_ref", "TEXT");
    if (this.ensureColumn("tickets", "origin_head_sha", "TEXT")) {
      this.db.exec("UPDATE tickets SET origin_head_sha = base_commit_sha");
    }
    this.ensureColumn("tickets", "dirty_file_count_at_creation", "INTEGER");
    this.ensureColumn("tickets", "applied_commit_sha", "TEXT");
    this.ensureColumn("tickets", "delivered_snapshot_hash", "TEXT");
    this.ensureColumn("tickets", "deliverable_kind", "TEXT NOT NULL DEFAULT 'changes'");
    this.ensureColumn("tickets", "source_ticket_id", "TEXT REFERENCES tickets(id)");
    this.ensureColumn("tickets", "dispatch_id", "TEXT");
    this.ensureColumn("tickets", "dispatch_item", "TEXT");
    this.ensureColumn("tickets", "report_uri", "TEXT");
    this.ensureColumn("tickets", "origin_conversation", "TEXT");
    this.ensureColumn("tickets", "artifact_directory", "TEXT");
    this.ensureColumn("tickets", "last_dispatch_id", "TEXT");
    this.ensureColumn("tickets", "execution_confirmed", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("ticket_runs", "dispatch_id", "TEXT");
    this.ensureColumn("ticket_runs", "verification_summary", "TEXT");
    this.ensureColumn("ticket_followups", "dispatch_id", "TEXT");
    this.ensureColumn("ticket_followups", "run_id", "TEXT");
    this.ensureColumn("ticket_followups", "delivery_error", "TEXT");
    if (this.ensureColumn("ticket_followups", "updated_at", "TEXT")) {
      this.db.exec("UPDATE ticket_followups SET updated_at = created_at");
    }
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_dispatch_item ON tickets(dispatch_id, dispatch_item);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_run_dispatch ON ticket_runs(ticket_id, dispatch_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_followup_dispatch ON ticket_followups(ticket_id, dispatch_id);
      CREATE INDEX IF NOT EXISTS idx_run_request ON ticket_runs(dispatch_id) WHERE dispatch_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_followup_request ON ticket_followups(dispatch_id) WHERE dispatch_id IS NOT NULL;
    `);
    this.ensureColumn("tickets", "sandbox_mode", "TEXT");
    this.ensureColumn("ticket_runs", "sandbox_mode", "TEXT");
    if (this.ensureColumn("tickets", "strict_anti_defensive", "INTEGER NOT NULL DEFAULT 0")) {
      this.db.exec("UPDATE tickets SET strict_anti_defensive = 1 WHERE engine = 'codex_cli'");
    }
    this.ensureColumn("tickets", "gemini_subagent_id", "TEXT");
    this.ensureColumn("tickets", "gemini_subagent_state", "TEXT NOT NULL DEFAULT 'none'");
    this.ensureColumn("tickets", "gemini_model_tier", "TEXT");
    this.ensureColumn("tickets", "gemini_workspace_mode", "TEXT");

  }

  private migrateLifecycle(): void {
    const schema = this.db.prepare("SELECT sql FROM sqlite_schema WHERE name='tickets'").get()!;
    const indexes = this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND tbl_name='tickets' AND sql IS NOT NULL").all();
    const columns = this.db.prepare("PRAGMA table_info(tickets)").all().map(row => '"' + String(row.name).replaceAll('"', '""') + '"').join(", ");
    const count = this.db.prepare("SELECT COUNT(*) AS n FROM tickets").get()!.n;
    const rebuilt = String(schema.sql).replace(/^CREATE TABLE "?(?:tickets)"?/i, "CREATE TABLE tickets_new")
      .replace(/source_ticket_id\s+TEXT REFERENCES tickets\(id\)(?: ON DELETE SET NULL)?/i, "source_ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL");
    this.db.exec(rebuilt);
    this.db.exec(`INSERT INTO tickets_new (${columns}) SELECT ${columns} FROM tickets`);
    if (this.db.prepare("SELECT COUNT(*) AS n FROM tickets_new").get()!.n !== count) throw new Error("工单迁移行数不符");
    this.db.exec("DROP TABLE tickets; ALTER TABLE tickets_new RENAME TO tickets");
    for (const index of indexes) this.db.exec(String(index.sql));
    if (!this.db.prepare("PRAGMA foreign_key_list(tickets)").all().some(row =>
      row.from === "source_ticket_id" && row.on_delete === "SET NULL")) throw new Error("来源工单外键迁移失败");

    this.db.exec(`
      ALTER TABLE tickets ADD COLUMN delivery_is_current INTEGER NOT NULL DEFAULT 0;
      UPDATE tickets SET delivery_is_current = 1 WHERE delivered_commit_sha IS NOT NULL AND delivered_branch IS NOT NULL AND status IN ('ready','archived')
        AND COALESCE((SELECT kind FROM ticket_events WHERE ticket_id=tickets.id AND kind IN ('ticket_delivered','run_started')
          ORDER BY id DESC LIMIT 1), 'ticket_delivered') = 'ticket_delivered';

      UPDATE tickets SET review_note=COALESCE(review_note || char(10),'') || '历史交付记录缺少分支，请复核交付提交。'
        WHERE delivered_commit_sha IS NOT NULL AND delivered_branch IS NULL AND status IN ('ready','archived');

      INSERT INTO kv_settings(key,value_json,updated_at)
        SELECT 'ticket_seq', COALESCE(MAX(CAST(substr(id,3) AS INTEGER)),0), CURRENT_TIMESTAMP FROM tickets
        WHERE id GLOB 'T-[0-9]*' AND substr(id,3) NOT GLOB '*[^0-9]*'
        ON CONFLICT(key) DO UPDATE SET value_json=MAX(CAST(value_json AS INTEGER), CAST(excluded.value_json AS INTEGER));

      ALTER TABLE ticket_runs ADD COLUMN wait_strategy TEXT NOT NULL DEFAULT 'waiter';
      ALTER TABLE ticket_followups ADD COLUMN wait_strategy TEXT NOT NULL DEFAULT 'waiter';
      CREATE TABLE relay_runtime (id INTEGER PRIMARY KEY CHECK(id=1), heartbeat TEXT, launcher_error TEXT,
        failures INTEGER NOT NULL DEFAULT 0, last_error TEXT);
      INSERT INTO relay_runtime(id) VALUES(1);
      INSERT INTO kv_settings SELECT 'relay_migration_notice','true',CURRENT_TIMESTAMP FROM kv_settings
        WHERE key='superagent_config' AND json_type(value_json,'$.autoRelayOnComplete') IS NULL
        AND json_extract(value_json,'$.autoNotifyOnComplete')=1 AND COALESCE(json_extract(value_json,'$.sidecarNotifyEnabled'),0)=0;
      UPDATE kv_settings SET value_json=json_remove(json_set(value_json,'$.autoRelayOnComplete',
        json(CASE WHEN COALESCE(json_extract(value_json,'$.autoRelayOnComplete'),json_extract(value_json,'$.sidecarNotifyEnabled'),0)=1
        THEN 'true' ELSE 'false' END)), '$.autoNotifyOnComplete','$.sidecarNotifyEnabled') WHERE key='superagent_config';
    `);
    const relayEnabled = this.db.prepare(`SELECT json_extract(value_json,'$.autoRelayOnComplete') AS enabled
      FROM kv_settings WHERE key='superagent_config'`).get()?.enabled === 1;
    if (relayEnabled) {
      this.db.exec(`
        UPDATE ticket_runs SET wait_strategy='sidecar' WHERE engine='codex_cli' AND EXISTS (
          SELECT 1 FROM tickets t WHERE t.id=ticket_runs.ticket_id AND t.origin_conversation IS NOT NULL AND (
            (t.status='running' AND t.active_run_id=ticket_runs.run_id)
            OR (t.status!='archived' AND (t.status!='stopped' OR (
              SELECT kind FROM ticket_events WHERE ticket_id=t.id AND (run_id=ticket_runs.run_id OR run_id IS NULL)
                AND kind IN ('orphan_recovered','ticket_stopped') ORDER BY id DESC LIMIT 1
            )='orphan_recovered') AND ticket_runs.run_id=(
              SELECT run_id FROM ticket_runs WHERE ticket_id=t.id ORDER BY started_at DESC,rowid DESC LIMIT 1
            ) AND EXISTS (
              SELECT 1 FROM completion_notifications n WHERE n.ticket_id=t.id AND n.run_id=ticket_runs.run_id
                AND n.delivery_state IN ('pending','sending','failed') AND n.status=t.status
                AND n.conversation_id=t.origin_conversation AND n.created_at>strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day')
            ))
          )
        );
        UPDATE ticket_followups SET wait_strategy='sidecar' WHERE status='queued' AND ticket_id IN (
          SELECT id FROM tickets WHERE engine='codex_cli' AND origin_conversation IS NOT NULL AND status NOT IN ('archived','stopped')
        );
      `);
    }
    this.db.exec(`UPDATE completion_notifications SET delivery_state='withdrawn', lease_until=NULL
      WHERE delivery_state IN ('pending','sending') AND NOT EXISTS (
        SELECT 1 FROM ticket_runs r WHERE r.run_id=completion_notifications.run_id
          AND r.ticket_id=completion_notifications.ticket_id AND r.wait_strategy='sidecar'
      )`);
  }

  private ensureColumn(table: string, column: string, colType: string): boolean {
    const cols = this.db
      .prepare(`PRAGMA table_info(${table})`)
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${colType}`);
      return true;
    }
    return false;
  }

  public withTransaction<T>(fn: () => T, mode: "IMMEDIATE" | "DEFERRED" = "IMMEDIATE"): T {
    this.db.exec(`BEGIN ${mode}`);
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure when connection already aborted.
      }
      throw err;
    }
  }

  public isOpen(): boolean {
    return !this.closed;
  }

  public close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.db.close();
  }
}
