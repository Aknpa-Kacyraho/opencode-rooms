import { mkdirSync } from "node:fs"
import { dirname } from "node:path"

export interface DbLike {
  exec(sql: string): void
  prepare(sql: string): {
    run(...params: unknown[]): { changes?: number | bigint; lastInsertRowid?: number | bigint }
    get(...params: unknown[]): Record<string, unknown> | undefined
    all(...params: unknown[]): Record<string, unknown>[]
  }
  close(): void
}

async function loadDatabase(path: string): Promise<DbLike> {
  mkdirSync(dirname(path), { recursive: true })
  try {
    const mod = await import("node:sqlite")
    const Database = (mod as any).DatabaseSync
    if (Database) return new Database(path) as DbLike
  } catch {}
  try {
    const bunSqlite = "bun:sqlite"
    const mod = (await import(bunSqlite)) as any
    if (mod.Database) return new mod.Database(path) as DbLike
  } catch {}
  throw new Error("opencode-rooms: no SQLite driver available (need node:sqlite or bun:sqlite)")
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mode TEXT NOT NULL,
  objective TEXT NOT NULL DEFAULT '',
  root_manager_member_id TEXT,
  hierarchy_version INTEGER NOT NULL DEFAULT 1,
  policy_version INTEGER NOT NULL DEFAULT 1,
  max_hierarchy_depth INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  archived_at INTEGER
);

CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  runtime TEXT NOT NULL DEFAULT 'opencode',
  session_id TEXT NOT NULL,
  directory TEXT,
  project_id TEXT,
  workspace_id TEXT,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  reports_to TEXT,
  membership_epoch INTEGER NOT NULL DEFAULT 1,
  role_epoch INTEGER NOT NULL DEFAULT 1,
  capabilities TEXT NOT NULL DEFAULT '[]',
  joined_at INTEGER NOT NULL,
  left_at INTEGER
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  sender_kind TEXT NOT NULL,
  sender_member_id TEXT,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  targets TEXT NOT NULL DEFAULT '[]',
  expects_reply TEXT NOT NULL DEFAULT 'no',
  chain_id TEXT,
  parent_message_id TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  artifact_refs TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_room_created ON messages(room_id, created_at);

CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  message_id TEXT,
  member_id TEXT NOT NULL,
  target_session_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  state TEXT NOT NULL,
  external_message_id TEXT,
  chain_id TEXT,
  run_id TEXT,
  stage_id TEXT,
  stage_revision INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  stage_id TEXT,
  objective TEXT NOT NULL,
  state TEXT NOT NULL,
  max_auto_wakes INTEGER NOT NULL,
  used_wakes INTEGER NOT NULL DEFAULT 0,
  reserved_wakes INTEGER NOT NULL DEFAULT 1,
  max_chain_depth INTEGER NOT NULL DEFAULT 3,
  max_chain_wakes INTEGER NOT NULL DEFAULT 6,
  max_concurrent_wakes INTEGER NOT NULL DEFAULT 2,
  max_pending_per_session INTEGER NOT NULL DEFAULT 3,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  run_id TEXT NOT NULL,
  stage_id TEXT,
  iteration INTEGER,
  assigned_by_member_id TEXT NOT NULL,
  assigned_to_member_id TEXT NOT NULL,
  objective TEXT NOT NULL,
  acceptance_criteria TEXT NOT NULL DEFAULT '[]',
  allowed_scope TEXT NOT NULL DEFAULT '[]',
  forbidden_actions TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL,
  completion_mode TEXT NOT NULL DEFAULT 'passive',
  review_round INTEGER NOT NULL DEFAULT 0,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  chain_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  worker_member_id TEXT NOT NULL,
  manager_member_id TEXT,
  type TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  run_id TEXT NOT NULL,
  stage_id TEXT,
  stage_revision INTEGER,
  source_member_id TEXT NOT NULL,
  submitted_by_manager_id TEXT NOT NULL,
  task_ids TEXT NOT NULL DEFAULT '[]',
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  reason_for_escalation TEXT NOT NULL,
  impact_if_deferred TEXT NOT NULL,
  options TEXT NOT NULL DEFAULT '[]',
  recommended_option_id TEXT,
  blocking_scope TEXT NOT NULL DEFAULT 'none',
  state TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  test_payload TEXT
);

CREATE TABLE IF NOT EXISTS stages (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  goal TEXT NOT NULL,
  state TEXT NOT NULL,
  criteria TEXT NOT NULL DEFAULT '[]',
  iteration INTEGER NOT NULL DEFAULT 1,
  max_iterations INTEGER NOT NULL DEFAULT 5,
  revision INTEGER NOT NULL DEFAULT 1,
  auto_paused INTEGER NOT NULL DEFAULT 0,
  no_progress_count INTEGER NOT NULL DEFAULT 0,
  last_relay_fingerprint TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  accepted_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_stages_active_room
  ON stages(room_id)
  WHERE state IN ('planning','executing','reviewing','verifying','awaiting_acceptance');

CREATE TABLE IF NOT EXISTS stage_checks (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  stage_id TEXT NOT NULL REFERENCES stages(id),
  stage_revision INTEGER NOT NULL,
  iteration INTEGER NOT NULL,
  manager_member_id TEXT NOT NULL,
  verdict TEXT NOT NULL,
  criteria_results TEXT NOT NULL DEFAULT '[]',
  integration_summary TEXT NOT NULL DEFAULT '',
  tested_revision TEXT,
  artifact_refs TEXT NOT NULL DEFAULT '[]',
  remaining_issues TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_stage_checks_stage ON stage_checks(stage_id, created_at);

CREATE TABLE IF NOT EXISTS resolutions (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  request_revision INTEGER NOT NULL,
  kind TEXT NOT NULL,
  selected_option_id TEXT,
  instruction TEXT,
  resolved_by TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  publisher_member_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chain_wakes (
  chain_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  wake_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chain_id, room_id)
);

CREATE TABLE IF NOT EXISTS management_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
`

export class RoomStore {
  private inTx = false
  readonly db: DbLike

  private constructor(db: DbLike) {
    this.db = db
  }

  static async open(path: string): Promise<RoomStore> {
    const db = await loadDatabase(path)
    const store = new RoomStore(db)
    db.exec("PRAGMA busy_timeout = 5000")
    db.exec(SCHEMA)
    // Additive migrations. Multiple plugin instances may open the same DB concurrently,
    // so a duplicate-column race is harmless and ignored.
    const migrate = (table: string, column: string, ddl: string) => {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>
      if (cols.some((c) => c.name === column)) return
      try {
        db.exec(ddl)
      } catch (error) {
        if (!String(error).toLowerCase().includes("duplicate column")) throw error
      }
    }
    migrate("decisions", "test_payload", "ALTER TABLE decisions ADD COLUMN test_payload TEXT")
    migrate("deliveries", "run_id", "ALTER TABLE deliveries ADD COLUMN run_id TEXT")
    migrate("rooms", "archived_at", "ALTER TABLE rooms ADD COLUMN archived_at INTEGER")
    migrate("tasks", "stage_id", "ALTER TABLE tasks ADD COLUMN stage_id TEXT")
    migrate("tasks", "iteration", "ALTER TABLE tasks ADD COLUMN iteration INTEGER")
    migrate("runs", "stage_id", "ALTER TABLE runs ADD COLUMN stage_id TEXT")
    migrate("decisions", "stage_id", "ALTER TABLE decisions ADD COLUMN stage_id TEXT")
    migrate("decisions", "stage_revision", "ALTER TABLE decisions ADD COLUMN stage_revision INTEGER")
    migrate("deliveries", "stage_id", "ALTER TABLE deliveries ADD COLUMN stage_id TEXT")
    migrate("deliveries", "stage_revision", "ALTER TABLE deliveries ADD COLUMN stage_revision INTEGER")
    // v0.3.4: raise the old overly strict default concurrency (2) and auto-wake budget (8)
    // on existing active runs so a Manager can dispatch work to all Workers at once.
    db.exec(`
      UPDATE runs SET state = CASE
        WHEN EXISTS (SELECT 1 FROM decisions d WHERE d.run_id = runs.id AND d.state = 'pending' AND d.blocking_scope = 'room')
          THEN 'waiting_decision'
        ELSE 'running'
      END WHERE state = 'budget_exhausted';
      UPDATE runs SET max_concurrent_wakes = 12
      WHERE max_concurrent_wakes = 2 AND state IN ('running','paused','waiting_decision');
      UPDATE runs SET max_auto_wakes = 30
      WHERE max_auto_wakes = 8 AND state IN ('running','paused','waiting_decision');
      UPDATE runs SET max_pending_per_session = 12
      WHERE max_pending_per_session = 3 AND state IN ('running','paused','waiting_decision');
      -- v0.3.5: auto-wake budget pause is removed; clear stale budget alerts.
      UPDATE decisions SET state = 'cancelled', resolved_at = COALESCE(resolved_at, created_at)
      WHERE state = 'pending' AND category = 'incident' AND title = '自动唤醒预算耗尽';
    `)
    db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_stage ON tasks(stage_id, iteration)")
    return store
  }

  exec(sql: string): void {
    this.db.exec(sql)
  }

  run(sql: string, ...params: unknown[]): { changes: number; lastInsertRowid: number } {
    const r = this.db.prepare(sql).run(...params)
    return { changes: Number(r.changes ?? 0), lastInsertRowid: Number(r.lastInsertRowid ?? 0) }
  }

  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined
  }

  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
    return this.db.prepare(sql).all(...params) as T[]
  }

  transaction<T>(fn: () => T): T {
    if (this.inTx) return fn()
    this.inTx = true
    try {
      this.db.exec("BEGIN IMMEDIATE")
      const result = fn()
      this.db.exec("COMMIT")
      return result
    } catch (error) {
      try {
        this.db.exec("ROLLBACK")
      } catch {}
      throw error
    } finally {
      this.inTx = false
    }
  }

  close(): void {
    this.db.close()
  }
}
