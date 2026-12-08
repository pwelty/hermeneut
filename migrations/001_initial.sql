-- Durable operational state (survives index rebuild) and derived index tables.
CREATE TABLE workspaces(id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
CREATE TABLE actors(id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK(kind IN ('human','agent')), display TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE memberships(workspace TEXT NOT NULL REFERENCES workspaces(id), actor TEXT NOT NULL REFERENCES actors(id), role TEXT NOT NULL CHECK(role IN ('reader','editor','admin')), created_at TEXT NOT NULL, PRIMARY KEY(workspace, actor));
CREATE TABLE source_grants(workspace TEXT NOT NULL, actor TEXT NOT NULL REFERENCES actors(id), source TEXT NOT NULL, access TEXT NOT NULL CHECK(access IN ('read','write')), created_at TEXT NOT NULL, PRIMARY KEY(workspace, actor, source));
CREATE TABLE api_tokens(id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, actor TEXT NOT NULL REFERENCES actors(id), workspace TEXT NOT NULL, scopes TEXT NOT NULL, sources TEXT, label TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT);
CREATE TABLE audit(id INTEGER PRIMARY KEY, at TEXT NOT NULL, administrator TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL);
CREATE TABLE source_state(source TEXT PRIMARY KEY, content_epoch INTEGER NOT NULL DEFAULT 0, policy_hash TEXT, status TEXT NOT NULL DEFAULT 'never_scanned', revision TEXT, generation INTEGER NOT NULL DEFAULT 0, last_attempt TEXT, last_success TEXT, last_error TEXT);
CREATE TABLE scan_runs(id INTEGER PRIMARY KEY, source TEXT NOT NULL, config_hash TEXT NOT NULL, epoch INTEGER NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, revision TEXT, discovered INTEGER DEFAULT 0, indexed INTEGER DEFAULT 0, unchanged INTEGER DEFAULT 0, excluded INTEGER DEFAULT 0, errors INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0, error_classes TEXT, status TEXT NOT NULL);
CREATE TABLE jobs(id INTEGER PRIMARY KEY, kind TEXT NOT NULL, dedupe TEXT, payload TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('queued','running','done','failed')), attempt INTEGER NOT NULL DEFAULT 0, due_at TEXT NOT NULL, lease_until TEXT, worker TEXT, receipt TEXT, created_at TEXT NOT NULL);
CREATE UNIQUE INDEX jobs_active ON jobs(dedupe) WHERE state IN ('queued','running') AND dedupe IS NOT NULL;
CREATE TABLE leases(name TEXT PRIMARY KEY, holder TEXT NOT NULL, until TEXT NOT NULL, heartbeat TEXT NOT NULL);
CREATE TABLE operations(id TEXT PRIMARY KEY, actor TEXT NOT NULL, token TEXT, workspace TEXT NOT NULL, source TEXT NOT NULL, path TEXT NOT NULL, document TEXT NOT NULL, base_version TEXT NOT NULL, base_blob TEXT, payload_hash TEXT NOT NULL, idempotency_key TEXT NOT NULL, commit_message TEXT NOT NULL, policy_hash TEXT NOT NULL, phase TEXT NOT NULL, mode TEXT NOT NULL, target_ref TEXT, parent_commit TEXT, candidate_commit TEXT, candidate_blob TEXT, verified_commit TEXT, index_receipt TEXT, failure TEXT, conflict TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(actor, idempotency_key));
CREATE TABLE operation_payloads(operation TEXT PRIMARY KEY REFERENCES operations(id), content BLOB NOT NULL, retained_until TEXT);
CREATE TABLE operation_events(id INTEGER PRIMARY KEY, operation TEXT NOT NULL, at TEXT NOT NULL, phase TEXT NOT NULL, detail TEXT);
-- Derived, rebuildable index
CREATE TABLE documents(id TEXT PRIMARY KEY, source TEXT NOT NULL, project TEXT NOT NULL, path TEXT NOT NULL, media TEXT NOT NULL, title TEXT NOT NULL, title_origin TEXT NOT NULL, headings TEXT NOT NULL, body_text TEXT NOT NULL, original BLOB NOT NULL, native TEXT NOT NULL, diagnostics TEXT NOT NULL, tags TEXT NOT NULL, categories TEXT NOT NULL, dates TEXT NOT NULL, revision TEXT, blob TEXT, hash TEXT NOT NULL, mtime TEXT, commit_time TEXT, observed_at TEXT NOT NULL, editable TEXT NOT NULL, unstable INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL, parser_version INTEGER NOT NULL, UNIQUE(source, path));
CREATE INDEX documents_source ON documents(source);
CREATE TABLE doc_facets(document TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE, kind TEXT NOT NULL, value TEXT NOT NULL, folded TEXT NOT NULL);
CREATE INDEX doc_facets_kind ON doc_facets(kind, folded);
CREATE INDEX doc_facets_doc ON doc_facets(document);
CREATE TABLE assets(source TEXT NOT NULL, path TEXT NOT NULL, mime TEXT NOT NULL, bytes BLOB NOT NULL, hash TEXT NOT NULL, generation INTEGER NOT NULL, PRIMARY KEY(source, path));
CREATE TABLE tombstones(id TEXT PRIMARY KEY, source TEXT NOT NULL, path TEXT NOT NULL, removed_at TEXT NOT NULL);
CREATE VIRTUAL TABLE fts USING fts5(title, headings, path, body, tokenize = 'unicode61 remove_diacritics 2');
CREATE TRIGGER documents_ai AFTER INSERT ON documents BEGIN
  INSERT INTO fts(rowid, title, headings, path, body) VALUES (new.rowid, new.title, new.headings, replace(replace(replace(replace(new.path,'/',' '),'-',' '),'_',' '),'.',' ') || ' ' || new.path, new.body_text);
END;
CREATE TRIGGER documents_ad AFTER DELETE ON documents BEGIN
  DELETE FROM fts WHERE rowid = old.rowid;
END;
CREATE TRIGGER documents_au AFTER UPDATE ON documents BEGIN
  DELETE FROM fts WHERE rowid = old.rowid;
  INSERT INTO fts(rowid, title, headings, path, body) VALUES (new.rowid, new.title, new.headings, replace(replace(replace(replace(new.path,'/',' '),'-',' '),'_',' '),'.',' ') || ' ' || new.path, new.body_text);
END;
