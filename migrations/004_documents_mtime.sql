-- Stale counts per source (shown on every search and the Sources page) read only this index instead of every
-- document row: mtime is stored after each document's text, so reading it from the table means reading the text.
CREATE INDEX documents_source_mtime ON documents(source, mtime);
