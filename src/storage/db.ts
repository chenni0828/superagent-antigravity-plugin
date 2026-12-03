import { ticketSchema } from "./schema.js";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { workflowSchema } from "../workflow/schema.js";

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
    this.logsDir = path.join(this.dataDir, "workflows", "logs");
    this.patchesDir = path.join(this.dataDir, "workflows", "patches");
    fs.mkdirSync(this.logsDir, { recursive: true });
    fs.mkdirSync(this.patchesDir, { recursive: true });

    this.dbPath = path.join(this.dataDir, "workflows.sqlite");
    this.db = new DatabaseSync(this.dbPath);
    this.db.function("unicode_lower", { deterministic: true }, value => String(value).toLowerCase());
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
    `);
    try {
      const version = () => Number(this.db.prepare("PRAGMA user_version").get()!.user_version);
      if (version() !== 2) this.withTransaction(() => {
        const current = version();
        if (current === 2) return;
        if (current !== 0 && current !== 1) throw new Error(`不支持的流程数据库版本 ${current}`);
        if (current === 0) {
          this.db.exec(ticketSchema);
          this.db.exec("INSERT INTO relay_runtime(id) VALUES(1); INSERT INTO kv_settings VALUES('ticket_seq','0',CURRENT_TIMESTAMP);");
        }
        this.db.exec(workflowSchema);
        this.db.exec("PRAGMA user_version=2;");
      });
      this.db.exec('CREATE TABLE IF NOT EXISTS workflow_transfer_requests (source TEXT PRIMARY KEY REFERENCES workflow_assignments(id), profile TEXT NOT NULL, reason TEXT NOT NULL)');
      this.db.exec('CREATE TABLE IF NOT EXISTS workflow_handoffs (source TEXT PRIMARY KEY REFERENCES workflow_assignments(id), successor TEXT UNIQUE NOT NULL REFERENCES workflow_assignments(id), report TEXT NOT NULL)');
      this.db.exec('CREATE TABLE IF NOT EXISTS workflow_advice (run_id TEXT PRIMARY KEY REFERENCES ticket_runs(run_id), assignment TEXT NOT NULL REFERENCES workflow_assignments(id), decision TEXT NOT NULL, report TEXT NOT NULL, uri TEXT NOT NULL)');
    } catch (error) {
      this.close();
      throw error;
    }
  }

  public withTransaction<T>(fn: () => T, mode: "IMMEDIATE" | "DEFERRED" = "IMMEDIATE"): T {
    // SQLite resolves a repeated savepoint name to the innermost active savepoint.
    const nested = this.db.isTransaction;
    this.db.exec(nested ? "SAVEPOINT workflow_operation" : `BEGIN ${mode}`);
    try {
      const result = fn();
      this.db.exec(nested ? "RELEASE workflow_operation" : "COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec(nested ? "ROLLBACK TO workflow_operation; RELEASE workflow_operation" : "ROLLBACK");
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
