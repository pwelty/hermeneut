# Website, search, views, and agent interface

[README](../README.md)

## Screens and interactions

**Library `/`:** source/project navigation at left, global search and selected view at top, results and reader in the main area. Default to useful content, not an administration dashboard. Empty first run explains source registration; empty query results retain filters and offer clearing them. A compact coverage indicator exposes stale/unavailable sources without dominating reading.

**Search `/search`:** query, filters, sort, result mode and page in the URL. Browser Back restores query/page/selection. Show title/fallback, origin project/source/path, relevant excerpt, native tags when present and freshness. Selecting a result opens the actual document. Results can be list/cards/table; no invented summaries. Facets (projects, sources, tags, categories, formats, freshness) and counts are computed only over authorized eligible documents.

**Quick search (every page):** a search box in the header, opened by click, ⌘K / Ctrl K or `/`, shows results as you type in an overlay: up to seven documents (title and a short excerpt with the matched words marked, then project and path), tags and projects that start with the last word, and a link to every result on the Search page. Arrow keys move, Enter opens, Esc closes. The word being typed matches the words it could become (the most common index terms starting with it; a one-letter word matches titles, headings and paths only); a word the index doesn't know, or barely knows, also matches its nearest spellings (one typo from 4 letters, two from 8, first letter fixed), and the overlay says so. Documents whose title has every word come first, then bm25. The UI is Algolia's open-source Autocomplete library (MIT, `public/vendor/`, no Algolia service); data comes from `GET /search/suggest?q=`, JSON under the same session and source permissions as the website. Without JavaScript the box is absent and `/search` works as before.

**Document `/documents/:id`:** readable typography, breadcrumbs, headings/TOC, source link, provenance/freshness, edit capability/reason and optional source-text toggle. Resolve included relative document links to authenticated internal routes preserving fragment anchors. Links to excluded/unregistered destinations are labeled unavailable/source-only; do not expose hidden content through link previews. Images resolve through protected asset routes; missing assets have meaningful fallback text. Escaped code blocks and tables work; unsupported extensions show readable fallback, not broken executable content.

**Ignoring a project (admins):** a project row in the sidebar offers a context menu by right-click, the keyboard context-menu key, a long-press on touch screens, or a visible ⋯ button (always shown on coarse pointers). *Ignore this project* hides it workspace-wide and stops its scans; the choice lives in Hermeneut's database, never in the project. A one-shot notice offers Undo, and Sources lists ignored projects with Restore. Without JavaScript, Sources has an *Ignore project* button per source row.

**Editor `/documents/:id/edit`:** source text, optional sanitized preview, diff, explicit save and cancel, operation status. A bounded CodeMirror-like component may supply syntax highlighting/undo; a textarea fallback supports basic editing. Warn before navigation with unsaved buffer. On transient failure preserve the buffer in the current page and durable operation record after explicit submission; do not persist private drafts indefinitely in browser local storage. Conflict screen offers base/current/submitted diff, download draft, reload-and-reapply, and cancel. No “force overwrite” control.

**Views `/views`:** create from current query, name, preview live membership, modify query/filters/group/sort/layout/result template, save/delete with config hash. Deleting a view never deletes documents. A new source tag updates dynamic grouping on next scan; no tag-management form writes metadata. Shared view definitions remain in `config/views.yaml`.

**Appearance `/appearance`:** theme switcher, semantic color tokens, typography, density, reading width and available shell/result templates. Preview before saving shared defaults; reset restores bundled theme values, not source data. Two required bundled treatments: `library-light` (compact two-pane discovery/library) and `reading-dark` (wide reading emphasis and collapsible navigation). They must differ in layout as well as palette. User-local overrides need not change shared defaults. Full custom templates are trusted repository code; explain where to extend them.

**Sources `/sources`:** permitted source list, observed mode/revision, when each source last synced (relative, exact time on hover; a failing source also shows its last attempt), documents and how many are stale, counts and omissions; admin-only registration/config diagnostics, scan/rebuild controls and write-policy review. Never expose credentials. Explain why an editable source is temporarily unavailable. A failed source is not an empty successful source.

**Operation `/operations/:id`:** durable status, exact target/ref, submitted diff/hash, actor and timestamps, commit/remote verification, index freshness, safe retry or recovery actions. A spinner is not a receipt. User can return after a restart or client disconnect.

## Search contract

Implement FTS5-backed body/title/path search, weighting title above headings/path above body with a stable document-ID tie-break. Store normalized search text separately from original bytes. Support Unicode words, case-insensitive matching, quoted phrases, unquoted terms joined by AND, explicit uppercase OR, and `-term` exclusion. Grammar: OR separates conjunctions; conjunction is whitespace-separated terms/phrases; minus negates a term/phrase; escaped quote/backslash supported inside quotes. Parentheses and arbitrary query-language field expressions are not v1 syntax; reject unsupported/malformed syntax with a friendly error, never pass raw user text as SQL/FTS syntax. Filters are separate structured parameters. Empty query browses, using title sort if relevance is meaningless. On the Search page (not the agent API), a query that matches nothing is retried once with the nearest spellings of words the index doesn't know, and the page says which words it replaced.

Prefix matching is explicit terminal `*` on a word (minimum two characters before wildcard). Literal punctuation in paths gets a separately normalized path match; exact path/title should rank above incidental body matches. Tokenized phrases are not byte-substring promises. No semantic/model search requirement. Typo suggestions are an optional enhancement only after exact/phrase/path relevance passes; never substitute fuzziness for basic correctness.

Default page size 25, allowed 10–100; bounded query length 1000 characters. Return total matching accessible documents and `has_more` consistently; page beyond end returns empty data with the same total. Cross-source results retain duplicate origins, not guessed deduplication. Excerpts are bounded source-derived snippets with escaped markup and highlights; never generated prose. Date filters distinguish content-native dates from `observed_at`. Standard sort/group settings are specified in CONFIGURATION.

Fixtures must include known-answer searches spanning different project names, duplicated instructions, missing metadata, punctuation/non-English text, stale sources and inaccessible documents. Exact title/path results should be in the first three for the fixture suite; each mandatory query has a committed expected relevant set. Record measured rank/recall and latency. A giant OR query returning everything is not useful-search acceptance.

## HTTP and HTML contracts

GET routes are read-only. Browser POST mutations return redirect/full HTML when not enhanced, or the smallest complete authoritative partial when htmx-enhanced. Stable region IDs, loading indicators, focus restoration and accessible status messages are required. Search is debounced about 250 ms and cancels superseded requests so late responses cannot replace newer results. Do not replace a dirty editor buffer with polling updates. Explicitly test no-JS browse/search/basic edit; rich preview and advanced token preview may require JS and say so.

All API paths below are under `/api/v1`; JSON responses identify `schema_version: 1` and request ID. Lists return `items`, `total`, `page`, `page_size`, `has_more`; search also returns coverage and applied query. All endpoints authorize at call time, not only at token creation.

| Method/path | Request and behavior |
|---|---|
| GET `/sources` | Paginated accessible source registry plus observation mode, capability and coverage; never credentials or hidden roots. |
| GET `/search` | `q`, filter arrays, `freshness` (`stale` or `fresh`), sort, page/page_size; same semantics/results as browser. |
| GET `/documents/:id` | Source text, media type, source-native metadata with extraction provenance, origin/path, observed revision/hash, freshness, version token and capability. Option `rendered=true` returns sanitized HTML too. |
| POST `/documents/:id/edits` | JSON `expected_version`, `content`, `commit_message`, `idempotency_key`; 202 accepted with operation URL, or validation/conflict response. No-op returns 200 unchanged. |
| GET `/operations/:id` | Current state and authorized recovery/commit/verification details; retained content only to authorized actor/editor. |
| POST `/operations/:id/retry` | Same intended payload; reconciles state before any side effect; new authorization check. |
| POST `/sources/:id/scans` | Admin; enqueue deduplicated source scan, return job ID. |
| POST `/rebuilds` | Admin; new derived-index generation, no source writes. |
| GET/POST `/views` | Read/create shared view with expected config hash on mutation. |
| PUT/DELETE `/views/:id` | Authorized editor/admin, expected config hash; definitions only. |
| PUT `/appearance` | Authorized editor/admin; expected config hash and validated token/layout changes. |

HTTP 400 malformed input; 401 unauthenticated; 403 forbidden operation on known permitted source; 404 missing or nonvisible document/source to prevent existence leaks; 409 stale version/idempotency/config conflict; 413 too large; 422 unsupported syntax/format/policy; 429 rate limit; 503 required dependency unavailable. Errors have stable `code`, safe `message`, `request_id`, and optional authorized `operation_id`/conflict versions. Async failures appear in operation state, never converted to HTTP 200 “saved.” No arbitrary path/remote/command parameter accepted from a document edit request.

Provide an OpenAPI document and copy-and-run curl examples using environment-held tokens, with no inline real credentials. A CLI wrapper is optional; an MCP server is deferred. Agent consumers can fully paginate and inspect coverage without browsing a UI or knowing the filesystem layout.

## Accessibility and browser acceptance

Semantic headings/landmarks, labeled inputs, visible focus, sufficient contrast in every bundled theme, keyboard-operable navigation/dialogs/editor, error summary and live save status. Verify desktop and 390px layouts: collapse navigation rather than horizontal page overflow; code tables may scroll within their own region. Verify no console/page errors or failed expected requests, actual persisted changes, Back behavior and focus after partial replacement. Theme replacement must not lose unsaved edits, permission controls or source IDs.
