export const SCHEMA_VERSION = 1;

const DDL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS archives (
  id TEXT PRIMARY KEY,
  bucket TEXT NOT NULL DEFAULT 'vault',
  engine TEXT NOT NULL,
  adapter TEXT NOT NULL,
  role TEXT NOT NULL,
  session_id TEXT NOT NULL,
  cwd TEXT NOT NULL,
  title TEXT NOT NULL,
  first_message TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  pinned INTEGER NOT NULL DEFAULT 0,
  is_native_cli INTEGER NOT NULL DEFAULT 0,
  original_path TEXT NOT NULL,
  blob_rel_path TEXT NOT NULL,
  raw_bytes INTEGER NOT NULL DEFAULT 0,
  gz_bytes INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  branch_count INTEGER NOT NULL DEFAULT 1,
  parent_session_path TEXT,
  parent_conv_id TEXT,
  parent_archive_id TEXT,
  lineage_root_id TEXT NOT NULL,
  driver_session_id TEXT,
  subagent_meta_json TEXT,
  subagent_runs_count INTEGER NOT NULL DEFAULT 0,
  subagent_bundle_rel_path TEXT,
  fingerprint TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER NOT NULL,
  expires_at INTEGER,
  reason TEXT NOT NULL DEFAULT 'manual'
);

CREATE INDEX IF NOT EXISTS ix_archives_bucket_time ON archives(bucket, archived_at DESC);
CREATE INDEX IF NOT EXISTS ix_archives_cwd ON archives(bucket, cwd, archived_at DESC);
CREATE INDEX IF NOT EXISTS ix_archives_engine ON archives(bucket, engine, archived_at DESC);
CREATE INDEX IF NOT EXISTS ix_archives_role ON archives(bucket, role, archived_at DESC);
CREATE INDEX IF NOT EXISTS ix_archives_lineage ON archives(lineage_root_id);
CREATE INDEX IF NOT EXISTS ix_archives_session_id ON archives(session_id);
CREATE INDEX IF NOT EXISTS ix_archives_orig_path ON archives(original_path);

CREATE TABLE IF NOT EXISTS subagent_run_refs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  archive_id TEXT NOT NULL REFERENCES archives(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  template TEXT,
  type TEXT NOT NULL DEFAULT 'general',
  model TEXT,
  state TEXT NOT NULL DEFAULT 'done',
  prompt_preview TEXT NOT NULL DEFAULT '',
  output_preview TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0,
  finished_at INTEGER NOT NULL DEFAULT 0,
  bundle_file TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_subagent_refs_archive ON subagent_run_refs(archive_id);

CREATE TABLE IF NOT EXISTS archive_chunks (
  chunk_id INTEGER PRIMARY KEY AUTOINCREMENT,
  archive_id TEXT NOT NULL REFERENCES archives(id) ON DELETE CASCADE,
  branch_id TEXT NOT NULL DEFAULT 'main',
  is_main_branch INTEGER NOT NULL DEFAULT 1,
  turn_index INTEGER NOT NULL DEFAULT 0,
  role TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_chunks_archive ON archive_chunks(archive_id);

CREATE VIRTUAL TABLE IF NOT EXISTS archive_fts USING fts5(
  title,
  content,
  content='archive_chunks',
  content_rowid='chunk_id',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS archive_chunks_ai AFTER INSERT ON archive_chunks BEGIN
  INSERT INTO archive_fts(rowid, title, content) VALUES (new.chunk_id, new.title, new.content);
END;
CREATE TRIGGER IF NOT EXISTS archive_chunks_ad AFTER DELETE ON archive_chunks BEGIN
  INSERT INTO archive_fts(archive_fts, rowid, title, content) VALUES ('delete', old.chunk_id, old.title, old.content);
END;

CREATE TABLE IF NOT EXISTS rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  scope_cwd TEXT NOT NULL DEFAULT '*',
  engines_json TEXT NOT NULL DEFAULT '["*"]',
  target_role TEXT NOT NULL DEFAULT 'all',
  older_than_days INTEGER NOT NULL DEFAULT 30,
  max_messages INTEGER,
  keep_latest_per_project INTEGER DEFAULT 0,
  skip_pinned INTEGER NOT NULL DEFAULT 1,
  include_subagents INTEGER NOT NULL DEFAULT 1,
  last_run_at INTEGER,
  last_archived_count INTEGER NOT NULL DEFAULT 0
);
`;

export function applySchema(db) {
	db.exec(DDL);
	db.prepare("INSERT INTO meta(k, v) VALUES ('schema_version', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(
		String(SCHEMA_VERSION),
	);
	db.prepare("INSERT OR IGNORE INTO meta(k, v) VALUES ('created_at', ?)").run(String(Date.now()));
	return db;
}
