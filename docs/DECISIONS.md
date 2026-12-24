# Decisions, provenance, and remaining boundaries

[README](../README.md)

## Product direction

- Name: **Hermeneut**. “Hemeneut” was a misspelling, and “Hermenaut” was not adopted. Domain/trademark clearance not performed.
- Published website; source-native read/search/edit; commit and push Git edits back to original sources.
- Configured locations/rules; periodically updated index maintained in this project.
- Never invent document metadata, hidden IDs, tags/categories, or independent classifications. Source facts only.
- Robust search; smart/saved views, filters, emerging structure; substantial themes/colors/layouts/templates.
- No paid-app dependency and no Obsidian. Algolia was offered as a possibility, not selected or approved for private-data upload.
- Librarian collaboration can happen through an existing desktop agent now. Built-in AI deferred.
- **Hono + htmx**, freely learning from and reusing suitable external libraries, platforms, patterns and frameworks.

## Engineering defaults

These are specification recommendations. A contributor may replace an ordinary component with a justified equivalent while preserving required behavior.

| Decision | Default and reason |
|---|---|
| Runtime/UI | TypeScript + Hono + server-rendered HTML + htmx, Node LTS for ordinary Git/filesystem access. Bounded editor component; no whole-app SPA. |
| Search/state | SQLite FTS5 and private project-local state; rebuildable search, no paid hosted dependency or private-data export. |
| Config | YAML, split source/capability config from views/presentation; safe schemas, versioning and optimistic config saves. |
| Source observation | Immutable committed remote Git branches for editable Git content; registered filesystem roots for working notes. Never silently conflate remote and dirty local versions. |
| Git safety | Managed isolated operation workspace, explicit branch, same-file optimistic conflict, non-force push and remote readback. |
| Non-Git editing | Read-only default; opt-in only under enforceable cooperative-writer lock and journal recovery. Not universal filesystem conflict safety. |
| Formats | Markdown and HTML read; Markdown and explicitly declared source HTML edit; generated HTML read-only. |
| Access | Private tailnet transport with verified identity boundary, explicit workspace/source roles; scoped revocable agent tokens. |
| Customization | Runtime token/layout choices plus trusted repository templates; two substantially different bundled shells. |
| First release exclusions | Source create/delete/rename UI, bulk transformations, arbitrary binary/document adapters, automatic local synchronization, semantic AI search, embedded Librarian, CRDT collaboration, MCP server. Preserve as future scope, not permanently forbidden ideas. |

No unresolved product choice prevents an isolated implementation using these defaults. Hono + htmx is confirmed. Operational host/URL/credentials and real-source write grants remain deployment inputs.

## Reuse and source reasoning

The rationale is the part/whole loop: wider context makes project documents newly intelligible, exposes defects, and sends improvements back. Hermeneut should make material useful, not merely enumerate paths. A second authored wiki would undermine this aim. A smart view may change how material is encountered without asserting new facts about it.

## Research leads, not verified product acceptance


The following primary pages were read during the discussion. Claims below are vendor/repository descriptions, not installation or round-trip tests:

- [Folio](https://github.com/evergreen-it-dev/folio): describes browser collaboration, Git-backed spaces including repository subfolders, and agent access. A young candidate; cross-space discovery, source preservation, and collision behavior need testing.
- [Gramax](https://github.com/Gram-ax/gramax): describes visual Markdown editing, Git integration, and documentation catalogs/portal. Cross-source search/edit behavior and metadata requirements remain unqualified.
- [OpenKnowledge](https://github.com/inkeep/open-knowledge): describes editing existing Markdown folders with agent integrations and optional Git sharing. Whole-estate federation is not established by that description.
- [DocSanctum](https://github.com/DocSanctum/doc-sanctum): describes a unified viewer/search over local folders and Git repositories, plus read/search MCP. Source write-back is not established.
- [Backstage TechDocs](https://backstage.io/docs/features/techdocs/): mature docs-like-code viewing/search attached to a developer catalog. That does not establish the required central editing experience.
- [Onyx](https://github.com/onyx-dot-app/onyx): cross-application indexing/search and agent facilities; not automatically a source-document editor. Free community versus paid enterprise boundaries require checking for any selected capability.
- [SilverBullet collaboration](https://docs.silverbullet.md/Collaboration): documents file-oriented external edits and merge/conflict handling. A different interaction model; not an implicit substitute for rejected Obsidian or proof of multi-source fit.


## Implementation decisions (first release, 2026-11-22)

Ordinary engineering choices made while building; each preserves the SPEC invariants. Revisit any of them with a normal PR.

| Decision | Choice and reason |
|---|---|
| Templates | `hono/html` tagged templates instead of `hono/jsx`. Node's built-in TypeScript type stripping (no build step) does not transform JSX; tagged templates give the same server rendering and auto-escaping. Templates live in `src/ui/templates.ts` with a `RESULT_TEMPLATES` registry. |
| Runtime | Node ≥22.18 with type stripping and `node:sqlite` (FTS5). Tested on Node 22.23 and 26; container uses `node:24-bookworm-slim`. `tsc --noEmit` is the type check. |
| Git writes | Plumbing (`hash-object`, private `GIT_INDEX_FILE`, `update-index --cacheinfo`, `commit-tree`, non-force `push <commit>:refs/heads/<branch>`) against a Hermeneut-owned **bare** cache. No working tree exists to reset, stash or add-all; file mode is preserved; hooks are disabled via `core.hooksPath=/dev/null`. |
| Push outcome | A rejection while the target tip did not move is treated as a policy refusal (`push_blocked`); a moved tip triggers one rebuild on the new tip if the file still equals the base, then a retryable conflict. Any other failure is `verification_pending`, and every retry/recovery reads the remote first so a crash after an accepted push cannot produce a second commit. |
| Editor | Plain `<textarea>` with htmx preview/diff and a dirty-buffer guard; CodeMirror deferred. Forms normalize newlines back to the document's own convention (CRLF stays CRLF). |
| Folder editing | Not offered. Folder sources are read-only and config with `write.enabled` on a folder source is rejected. |
| Identity | `tailscale` mode trusts `Tailscale-User-Login` only on a loopback connection and refuses to start on a non-loopback bind; `dev` mode is a fixed loopback identity for local use; `test` mode exists only with `HERMENEUT_TEST_MODE=1`. Browser mutations need same-origin plus a per-actor HMAC CSRF token. |
| Search ranking | FTS5 `bm25(title 10, headings 5, path 4, body 1)` with exact-title and exact-path boosts and document-ID tie-break; path text is indexed both raw and split on `/ - _ .`; `unicode61 remove_diacritics 2` folds case and diacritics. |
| views.yaml writes | UI/API saves round-trip the file through the YAML library, validate, then atomically replace. Comments in `views.yaml` are not preserved by UI saves (documented limitation); `sources.yaml` is never written by the app. |
| Personal preferences | Theme and density stored in HttpOnly cookies, not localStorage; shared values only in `views.yaml`. |
| Dependencies (all permissive) | hono 4.13.19 (MIT), @hono/node-server 2.1.11 (MIT), htmx.org 2.0.11 (0BSD), yaml 2.9.1 (ISC), marked 18.2.1 (MIT), sanitize-html 2.18.2 (MIT), htmlparser2 12.0.0 (MIT), diff 9.0.0 (BSD-3-Clause), minimatch 11.0.12 (BlueOak-1.0.0).  |
