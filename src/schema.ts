import { categoryIds } from './taxonomy.js'

export const schemaVersion = 1
export const rendererVersion = 1

export const schema = `

CREATE TABLE machine_identities (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- History-preserving persistent identities (never deleted on unlink)
CREATE TABLE project_identities (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  archived_at TEXT
);

CREATE TABLE group_identities (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  archived_at TEXT
);

CREATE TABLE template_identities (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  archived_at TEXT
);

-- Persistent binding history (for cleanup/recovery/audit ONLY — never for active auth!)
CREATE TABLE binding_history (
  binding_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project_identities(id),
  canonical_root_path TEXT NOT NULL,
  projection_dir TEXT NOT NULL,
  git_common_dir TEXT,
  last_scope_digest TEXT NOT NULL DEFAULT '',
  cleanup_status TEXT NOT NULL DEFAULT 'active' CHECK(cleanup_status IN ('active', 'pending_cleanup', 'cleaned', 'conflict')),
  removed_at TEXT,
  updated_at TEXT NOT NULL
);

-- L1 (core) & L2 (episodic) memories
CREATE TABLE memories (
  rowid_id INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  scope_type TEXT NOT NULL CHECK(scope_type IN ('global', 'group', 'project', 'template')),
  scope_id TEXT NOT NULL,
  tier TEXT NOT NULL CHECK(tier IN ('core', 'episodic') AND (scope_type <> 'template' OR tier = 'core')),
  category TEXT NOT NULL CHECK(tier <> 'core' OR category IN (${categoryIds.map((id) => `'${id}'`).join(',')})),
  memory_kind TEXT NOT NULL DEFAULT 'note',
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'manual',
  source_session_id TEXT,
  extractor_version TEXT,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  confidence REAL NOT NULL DEFAULT 1.0,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('candidate', 'active', 'superseded', 'archived', 'rejected')),
  superseded_by TEXT REFERENCES memories(id) ON DELETE SET NULL,
  supersedes_id TEXT REFERENCES memories(id) ON DELETE SET NULL,
  approved_by TEXT,
  approved_at TEXT,
  content_hash TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  search_text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  locality TEXT NOT NULL DEFAULT 'portable' CHECK(locality IN ('portable','machine')),
  machine_id TEXT CHECK((locality='portable' AND machine_id IS NULL) OR (locality='machine' AND machine_id IS NOT NULL AND length(machine_id)>0)),
  version INTEGER NOT NULL DEFAULT 1,
  topic TEXT CHECK(topic IS NULL OR (length(trim(topic)) > 0 AND length(topic) <= 64)),
  CHECK(memory_kind <> 'session_summary' OR (scope_type = 'project' AND tier = 'episodic' AND locality = 'machine'))
);
CREATE UNIQUE INDEX idx_memories_session_summary
  ON memories(scope_id, source_session_id, memory_kind)
  WHERE memory_kind = 'session_summary' AND source_session_id IS NOT NULL AND status = 'active';
CREATE INDEX idx_memories_scope_tier_status ON memories(scope_type, scope_id, tier, status);
CREATE INDEX idx_memories_fingerprint ON memories(scope_type, scope_id, fingerprint);
CREATE UNIQUE INDEX pending_candidate ON memories(scope_type,scope_id,locality,COALESCE(machine_id,''),fingerprint) WHERE status='candidate';
CREATE INDEX idx_memories_locality ON memories(locality,machine_id);

CREATE TABLE rejected_fingerprints (
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  locality TEXT NOT NULL DEFAULT 'portable' CHECK(locality IN ('portable','machine')),
  machine_key TEXT NOT NULL DEFAULT '' CHECK((locality='portable' AND machine_key='') OR (locality='machine' AND length(machine_key)>0)),
  fingerprint TEXT NOT NULL,
  rejected_at TEXT NOT NULL,
  PRIMARY KEY (scope_type, scope_id, locality, machine_key, fingerprint)
);

CREATE VIRTUAL TABLE memories_fts USING fts5(
  title,
  summary,
  search_text,
  tags,
  content='memories',
  content_rowid='rowid_id',
  tokenize='unicode61 remove_diacritics 2'
);

-- L3: Sessions, Transcript Cursors & Denoised Turns
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  source_agent TEXT NOT NULL,
  external_session_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES project_identities(id),
  machine_id TEXT NOT NULL CHECK(length(machine_id)>0),
  cwd TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  turn_count INTEGER NOT NULL DEFAULT 0,
  files_touched TEXT NOT NULL DEFAULT '[]',
  session_revision INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  last_event_at TEXT NOT NULL,
  UNIQUE(source_agent, external_session_id, project_id, machine_id)
);

CREATE TABLE transcript_sources (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  machine_id TEXT NOT NULL CHECK(length(machine_id)>0),
  source_agent TEXT NOT NULL,
  external_session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  source_path TEXT NOT NULL,
  format TEXT NOT NULL CHECK(format IN ('jsonl', 'snapshot_json', 'markdown')),
  file_identity TEXT NOT NULL DEFAULT '',   -- dev:ino + first-512B sha256
  generation INTEGER NOT NULL DEFAULT 1,
  byte_offset INTEGER NOT NULL DEFAULT 0,
  anchor_hash TEXT NOT NULL DEFAULT '',     -- sha256 of trailing 256B before byte_offset
  chunk_hashes_json TEXT NOT NULL DEFAULT '[]', -- optional periodic block hashes for mid-file rewrite check
  last_size INTEGER NOT NULL DEFAULT 0,
  cursor_version INTEGER NOT NULL DEFAULT 0, -- monotonic CAS version for concurrent workers
  sequence_json TEXT NOT NULL DEFAULT '[]', -- ordered turn IDs in last observed source
  last_observed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(source_agent, external_session_id, source_path, session_id, machine_id)
);

CREATE TABLE session_turns (
  rowid_id INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  machine_id TEXT NOT NULL CHECK(length(machine_id)>0),
  generation INTEGER NOT NULL DEFAULT 1,
  turn_index INTEGER NOT NULL,
  external_event_id TEXT,
  role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system', 'tool_summary')),
  provenance TEXT NOT NULL DEFAULT 'unknown'
    CHECK(provenance IN ('unknown', 'user_explicit', 'assistant_text', 'tool_summary', 'ghostmem_injected', 'memory_file_read', 'mcp_memory_result')),
  content TEXT NOT NULL,
  tool_summary TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL,
  search_text TEXT NOT NULL,
  ts TEXT NOT NULL,
  UNIQUE(session_id, generation, turn_index)
);

CREATE VIRTUAL TABLE session_turns_fts USING fts5(
  content,
  tool_summary,
  search_text,
  content='session_turns',
  content_rowid='rowid_id',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE processed_envelopes (
  envelope_id TEXT PRIMARY KEY,
  processed_at TEXT NOT NULL,
  envelope_hash TEXT
);

-- Monotonic target-revision async job queue
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK(type IN ('ingest_transcript', 'extract_session')),
  machine_id TEXT NOT NULL CHECK(length(machine_id)>0),
  dedupe_key TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'running', 'done', 'dead')),
  lease_owner TEXT,
  lease_until TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  desired_revision INTEGER NOT NULL DEFAULT 1,
  claimed_revision INTEGER NOT NULL DEFAULT 0,
  processed_revision INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  last_error TEXT,
  run_after TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE UNIQUE INDEX idx_jobs_active_dedupe ON jobs(dedupe_key) WHERE status IN ('pending', 'running');

-- Trusted projection state, publish intent log, managed files & git excludes
CREATE TABLE projection_state (
  binding_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  desired_fingerprint TEXT NOT NULL DEFAULT '',
  applied_fingerprint TEXT NOT NULL DEFAULT '',
  desired_revision INTEGER NOT NULL DEFAULT 0,
  applied_revision INTEGER NOT NULL DEFAULT 0,
  config_hash TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  last_error TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE projection_operations (
  op_id TEXT PRIMARY KEY,
  binding_id TEXT NOT NULL,
  target_fingerprint TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('create', 'replace', 'delete')),
  previous_hash TEXT,
  expected_hash TEXT,
  state TEXT NOT NULL CHECK(state IN ('prepared', 'applied', 'committed', 'conflict')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_proj_ops_binding_state ON projection_operations(binding_id, state);

CREATE TABLE managed_files (
  binding_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  file_kind TEXT NOT NULL CHECK(file_kind IN ('projection', 'manifest', 'ignore_override')),
  sha256 TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (binding_id, rel_path)
);

CREATE TABLE managed_git_excludes (
  common_git_dir TEXT NOT NULL,
  binding_id TEXT NOT NULL,
  rules_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (common_git_dir, binding_id)
);
CREATE INDEX idx_sessions_machine ON sessions(machine_id,project_id);
CREATE INDEX idx_jobs_machine_poll ON jobs(machine_id,status,run_after,lease_until);
INSERT INTO meta VALUES ('memory_revision','0'),('renderer_version','${rendererVersion}');
PRAGMA user_version=${schemaVersion};
`
