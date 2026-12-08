-- Read-only view of the full-text index's vocabulary (term, documents containing it, occurrences). Derived from fts
-- on every read, so it never needs rebuilding. Type-ahead uses it to complete the word being typed and to correct typos.
CREATE VIRTUAL TABLE fts_vocab USING fts5vocab(fts, 'row');
