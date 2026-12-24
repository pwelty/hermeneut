# Architecture and reuse

[README](../README.md) · [Source protocol](SOURCE-PROTOCOL.md)

## Selected direction and explicit defaults

**Direction:** **Hono + htmx** and HTML-first interaction patterns, learning from, copying, or importing suitable external libraries, platforms and framework patterns. This stack choice is settled.

**Engineering defaults:** TypeScript, Hono with server-rendered `hono/html` tagged templates, htmx for HTML transport, Node current supported LTS with `@hono/node-server`, npm lockfile, SQLite with FTS5 for project-local search and operational state, and a maintained Markdown/parser/sanitizer/editor stack. Pin exact compatible versions in the implementation lockfile after checking official documentation.
Why this shape: the service needs ordinary filesystem and Git subprocess access beside its sources, not an edge-only runtime. htmx enhances forms and result regions; a bounded editor island such as CodeMirror can own buffer/selection/undo without becoming a second application. SQLite keeps the derived index inside the project and avoids a mandatory paid service. A Postgres/search-engine substitution is allowed if measured acceptance or an actual deployment constraint earns it; preserve the source and API contracts.

No new hosting account, paid search, Redis, queue broker, vector store, AI runtime, or framework rewrite is needed by this design. Private text never goes to Algolia or any external search provider without separate approval.

## References

Official references: https://hono.dev/docs/ ; https://htmx.org/docs/ ; https://www.sqlite.org/fts5.html ; https://git-scm.com/docs . Verify relevant APIs at implementation time.

## Components and boundaries

```text
browser / authorized agent
  -> private identity boundary -> Hono routes
     -> authorization + domain services
        -> SQLite (index, memberships, jobs, receipts)
        -> source adapters -> configured roots / Git remotes
        -> validated presentation files -> server-rendered HTML + CSS
worker (same image, separate process)
  -> durable jobs -> same source adapters -> atomic index generations
```

Search and type-ahead both run on SQLite FTS5 (`src/search.ts`). The index vocabulary (`fts_vocab`, an fts5vocab view, migration 003) supplies completions and typo candidates, so there is no second index to keep in step. The counts beside the results (projects, sources, formats, tags, categories, freshness) all come from one run of the match, and stale counts per source read only an index on `documents(source, mtime)` (migration 004), never the document rows, whose text sits before `mtime`. Results are ranked and paged first, then only that page's rows are read; snippets and marks are cut in JavaScript from the first 200 KB of each page row, because FTS5's `snippet()` scores every match before sorting and takes seconds on large documents. The quick-search overlay is Algolia's Autocomplete (MIT), vendored as one file in `public/vendor/` (see its README) rather than an npm dependency, which would pull in Algolia's client libraries.

**Web process and worker.** Folder scans do their file work synchronously, so a scan inside the web process holds up every request until it finishes. Projects mode (`scripts/projects.ts`, which `npm start` and Docker run) therefore starts the web process (`src/server.ts`) and the worker (`src/cli.ts worker`) separately, over the same SQLite file, and stops both if either stops. `HERMENEUT_EMBEDDED_WORKER=1` runs the worker inside the web process instead, as `npm run dev` and `npm run demo` do; it then lets requests through between jobs. `npm run server` starts no worker unless that is set, so run `npm run worker` beside it. `hermeneut_event_loop_stall_seconds` reports the longest recent stall, and `npm run stall` compares the two arrangements on a generated corpus.

One repository, one domain implementation, one database. Where things are:

| Path | What it holds |
|---|---|
| `src/app.ts` | Every route: the website and the JSON API |
| `src/server.ts`, `src/worker.ts`, `src/cli.ts` | The web process, the job worker, the operator commands |
| `src/runtime.ts`, `src/config.ts`, `src/db.ts`, `src/auth.ts` | Start-up from the environment, YAML validation, SQLite and migrations, members, grants and tokens |
| `src/search.ts`, `src/freshness.ts` | Query grammar, ranking, facets, type-ahead; last-synced and stale rules |
| `src/indexer.ts`, `src/jobs.ts`, `src/parse.ts`, `src/sources/` | Scans, the durable job queue, metadata and rendering, the folder and Git adapters |
| `src/discovery.ts`, `src/walk.ts`, `src/projectconf.ts`, `src/ignore.ts` | Which folders are projects and what is read in them; projects an admin has ignored |
| `src/edits.ts` | Saves back to Git sources |
| `src/metrics.ts`, `src/backup.ts` | `/metrics`; online backup and restore |
| `src/ui/`, `public/`, `themes/` | HTML templates, browser files and the OpenAPI description, themes |
| `scripts/` | Projects mode, the demo, and the `bench` and `stall` measurements |
| `migrations/`, `test/`, `examples/`, `deploy/` | Database changes, tests, samples, the author's deployment add-ons |

Do not create a generic plugin framework first. Adapter interfaces cover enumerate/read/version/capabilities/save; unsupported save is explicit.

`var/` is private, gitignored, mode 0700: `hermeneut.sqlite`, managed checkouts/objects, source snapshots, operation payloads, and temporary scan staging. Runtime state stays on a local volume owned by this project, never NFS SQLite or a second authored document repository. Source credentials are restricted mounted files/env references, outside versioned config. Document bytes and index contents must not enter logs or public build artifacts.

## Data model

- `workspaces`, `actors`, `memberships`: many-to-many role assignments; one initial workspace, no single-user hardcoding.
- `source_grants`: actor/workspace/source read or write restrictions; absence denies. Workspace membership and source capability both apply. Admin changes cannot manufacture filesystem/Git rights.
- `api_tokens`: hash, actor, workspace, explicit scopes/source restrictions, expiry and revocation; never store plaintext token after one-time issuance.
- `sources`: configuration-derived ID and active config hash; connection/health status, last attempt/success, revision and generation. Content origin settings remain in config.
- `documents`: source ID + normalized relative path unique; deterministic opaque route ID, project, media type, original text snapshot, parsed text/title/native fields, version/hash, provenance, generation. These rows and FTS are entirely rebuildable.
- `scan_runs`: source, config hash, start/end, observed revision, discovered/indexed/excluded/error counts, error classes and status. No pretending skipped sources were visited.
- `jobs`: kind, deduplication key, lease/heartbeat, attempt, due time, terminal receipt. Unique active scan per source; serialize writes per source/ref, not across the entire collection.
- `operations`: actor, source/path, base version, submitted-payload hash, idempotency key, phase, candidate commit, verified remote ref/blob, failure and timestamps. Private retained edit buffer is temporary recovery state, not another published source.

Internal IDs, hashes, index timestamps, grants and operation receipts are operational metadata, not document facts. Stable document identity is SHA-256 of source ID, NUL, and normalized relative path; persist nothing into the source. Renames create a new identity; a verified Git rename can supply a derived redirect. Ambiguous rename matching must not join unrelated documents.

Use foreign keys, uniqueness, transactional migrations with checksums, bound parameters, WAL and a bounded busy timeout. One scan publishes a consistent generation transactionally; readers see old or new, not half a replacement. Index rebuild only clears derived tables/caches, not memberships, tokens, views, jobs with uncertain writes, or receipts. Do not tie source authority to a database row surviving rebuild.

## Identity administration contract

Ship a small operator CLI using the same domain authorization service, not a new admin framework. On a new database, an OS-authorized operator runs `npm run admin -- bootstrap --workspace <id> --identity <verified-login>` from the private service host. It requires explicit identity input and refuses if that workspace already has an admin. Do not enroll the first visitor or trust self-asserted identity headers. Record bootstrap attribution in the private audit journal; OS-host access is the break-glass boundary, not a web endpoint.

Provide `admin member add|role|remove`, `admin source-grant set|remove`, and `admin token issue|revoke|list` with explicit workspace/actor/source/scope parameters, plus JSON output without secrets. Ordinary administration requires an authenticated current workspace admin; the local break-glass mode requires the service OS account, explicit flag and audit reason. Refuse removal/demotion of the last admin unless a replacement is added in the same transaction. Show a newly issued token once through an interactive/restricted output path; never put it in command arguments or logs. Default token expiry is 30 days; issuer may shorten it. Listing shows token identifiers, grants, expiry and revocation, never plaintext.

Effective permission is the intersection of current workspace membership, source grant, source capability/policy and token restriction (when applicable). Reader membership caps access at read; editor allows read/write; admin adds membership/config/token administration but does not automatically read/write every source. An explicit source write grant includes read; absence of a source grant denies both. No explicit-deny override hierarchy is introduced. Token scopes only narrow the actor's current permissions. Membership removal, source-grant removal and token revocation invalidate future reads and mutations immediately at the next authorization checkpoint; they do not erase already-published source edits. Record actor, administrator, operation and before/after grant identifiers, not secret values. Include operator enrollment/recovery and agent issuance examples in the implementation runbook.

## Jobs and resource bounds

The following scheduler/worker counts, retry timings and limits are adjustable engineering defaults, not additional direct product requirements. A simpler equivalent scheduler is acceptable with the same durability, bounded concurrency, recovery and coverage proofs; document measured deviations. Default scan interval 300 seconds; startup enqueues due sources. One durable scheduler lease prevents duplicate scheduling across processes. Default two scan workers, one Git write per source/ref. Lease 120 seconds with heartbeat every 30 seconds; crashed jobs become retryable only after checking their operation phase. Scan retries at 10/60/300 seconds, then marked failed until next scheduled sweep/manual retry. Git writes follow SOURCE-PROTOCOL, never generic blind replay.

Defaults: 2 MiB text file, 10 MiB allowed image, 50,000 documents per source safety limit, 120-second Git command timeout. Limits produce visible excluded/error coverage, never silent truncation or false deletions. Use argument arrays, controlled environment, credential redaction, verified SSH hosts/TLS, disabled Git hooks and untrusted filters, no shell command construction from paths. Submodules and symlinks are excluded unless registered as their own supported sources. Source documents are untrusted data, never executable templates or agent instructions.

## Security boundary

Default private deployment: Tailscale Serve TLS terminating to an application bound only to loopback/private container network; backend cannot be accessed directly by tailnet clients. Trust injected Tailscale identity headers only from this enforced local proxy path, strip/reject user-supplied duplicates, and map exact verified login identity to an explicitly enrolled actor. Never treat an arbitrary request header as authentication. If the chosen host lacks that boundary, use a maintained OIDC integration with a configured verified issuer; do not publish a placeholder authentication bypass.

Browser mutations require same-origin checks and CSRF tokens, secure HttpOnly SameSite cookies if sessions are used, and rechecked current grants. Agent bearer tokens use identical authorization; tokens cannot override a revoked membership. Tokens are scoped to read/write/manage as granted, with expiry. Config cannot supply arbitrary request-selected remote URLs or paths. Rate limit authentication/mutations and bound input lengths. Deny by default. CORS off by default.

Sanitize rendered HTML with a maintained allowlist: no scripts/event handlers/forms/iframes/object/embed, dangerous URL protocols, or htmx attributes from documents. Strict CSP for application assets, with only narrowly necessary editor behavior. Disallow document CSS and active SVG. Serve source assets through an authorization endpoint after canonical path checks, with correct MIME/nosniff and private/no-store caching where required. External images are blocked by default to avoid tracking; external links are labeled and use safe rel attributes. Theme templates are trusted deployed code, not source document HTML or uploads.
