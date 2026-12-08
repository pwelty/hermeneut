-- Projects an admin has chosen to ignore from the UI. Durable operational state: survives index rebuilds and
-- config regeneration (project ids are stable slugs). Ignoring never touches the project folder.
CREATE TABLE ignored_projects(project TEXT PRIMARY KEY, ignored_by TEXT NOT NULL, ignored_at TEXT NOT NULL);
