# Product requirements

[README](../README.md)

## Purpose

Material dispersed among projects is hard to encounter and understand together. Research notes, game-design files, source repositories, project instructions, and operational documentation should be accessible without someone repeatedly telling a new agent where to look. Seeing documents beside related material exposes contradictions, duplication, and stale instructions; improvements belong back in the original projects.

Hermeneut is a view and editing interface over those sources, not an authored knowledge catalog. A saved search named “Procedures to revisit” is a presentation label, not a new classification of its results. Suggestions from an agent remain proposals unless a person authorizes source edits.

## Required first-release capabilities

| ID | Requirement | Completion condition |
|---|---|---|
| R01 | Configured sources and project discovery | Multiple named sources per project; include/exclude rules; registered-root discovery preview; no automatic enrollment of unknown projects. |
| R02 | Source fidelity and metadata | Markdown, HTML and plain text (.txt) read; only source-native title/tags/categories/dates; faithful source text; no source changes during scans or rendering. |
| R03 | Maintained project-local index | Scheduled and manual incremental scans, complete rebuild, deletions/moves and source failures handled distinctly, visible coverage/freshness. |
| R04 | Published private website | Read actual content, follow protected relative links/assets, navigate project context, use stable shareable authorized URLs. |
| R05 | Robust search | Body/title/path search, phrases, AND/OR/negative terms, filters, relevance, excerpts/highlights, pagination and accurate accessible totals. |
| R06 | Cross-project views | Smart queries, save/edit/delete views, dynamic membership, source-native facets, configurable grouping/navigation. |
| R07 | Substantial customization | Colors/type/density/tokens, theme switching, layout and result templates; two distinct bundled shells; no source/content mutation. |
| R08 | Safe editing to source | Markdown and source HTML text edits, preview/diff, concurrency token, exact target, Git commit/push/readback, recoverable failure states. |
| R09 | External change visibility | Committed remote Git changes and registered folder changes discovered on subsequent successful scan; unobserved laptop work never implied current. |
| R10 | Collaborative access | Workspace membership/roles and source read/write restrictions; human and agent requests share authorization and mutation service. |
| R11 | Agent discoverability | Versioned JSON endpoints for sources/coverage/search/read/edits/operations, usable without embedded AI or a custom MCP service. |
| R12 | Honest provenance | Every result/document names project, source, path, observed revision/hash and scan time; distinguish native dates from observation timestamps. |
| R13 | Recovery and operations | Durable save receipts, no duplicate writes on retry, private deployment runbook, backup/restore and absence-alert proof. |
| R14 | No second truth layer | Index rebuild retains settings/receipts but reconstructs document facts solely from allowed sources; views/themes contain no per-document fact overrides. |

## Content and scope

Markdown (`.md`, `.markdown`) and HTML (`.html`, `.htm`) are initial textual formats. UTF-8 only; reject unsupported encoding rather than silently rewriting it. YAML frontmatter is read safely if present, never injected. Preserve unknown fields, comments, whitespace, line endings, and final-newline state during unedited round trips. An explicit text edit may intentionally change them; a renderer may not.

Initial source adapters are Git remote branches and readable local/shared folders mounted on the application host. Remote Git content uses committed branch versions; folders expose filesystem versions, including uncommitted work in a registered local checkout. They are deliberately different observation modes. Git editing is required; folder editing is optional per source only under the cooperative protocol in SOURCE-PROTOCOL. A folder without that capability remains clearly read-only, not falsely advertised as a complete Git workflow.

Generated HTML is read-only. Source config must declare source HTML patterns and generated patterns; unknown HTML defaults read-only. A generated document may point to a configured source path, but Hermeneut never guesses a generator or edits generated output. Do not index both rendered build artifacts and source automatically. Other binary formats, PDF/Office extraction, OCR, conversations, and remote application stores are future adapters. They remain part of the product's possible breadth, not supported by naming them.

The app does not create, rename, delete, or bulk reorganize source documents in the first release. Existing-document editing covers the requested first lifecycle; source additions/moves/deletions made in normal tools are discovered. No automatic repository pushes simply because a scan ran.

## Metadata rules

Extract Markdown title from explicit frontmatter `title` (string), then first H1; HTML title from document `<title>`, then first H1. Otherwise show filename with a “filename” fallback indication, not an invented title. Read native `tags`/`categories` string arrays (single string becomes one value, not a comma-splitting guess); HTML mappings must be explicit; an HTML meta value is split only on an explicitly configured delimiter (projects mode maps `<meta name="keywords">` with `,`). Plain text has one native metadata convention: a header block of `Key: value` lines that starts on line 1 and ends at the first blank line; `Tags:`/`Categories:` values there are comma separated, `Title:` and configured date keys are read the same way, keys are case-insensitive. A file that does not start with such a block has no tags. Plain text renders exactly as written. Unsupported shapes appear as diagnostics, not fabricated facts.

Only explicitly mapped native date fields are content dates. File mtime, Git commit time, and indexed-at are separate provenance fields, never relabeled “written” or “published.” Keep source spelling for display; documented search normalization may case-fold without changing stored source values. Missing values form an “unspecified” filter, not a new source tag. Config project/source names label origin, not document subject matter.

## Collaboration and the Librarian

Reader can browse/search/read permitted sources. Editor can additionally save permitted editable sources and maintain workspace views/presentation. Admin manages membership, source policy, service credentials, and deployment configuration. Being on the network alone does not authorize a particular document. Agents use revocable scoped tokens tied to an identified actor/workspace; no token can exceed that actor's current grants.

Representative Librarian work: find “how to X” documents across projects, read full texts, identify inconsistent advice and legitimate exceptions, discuss revisions, then apply authorized diffs to the actual sources. API coverage must let the agent enumerate accessible sources and all result pages, report inaccessible/stale sources, and avoid claiming “all projects” from selected hits. No background AI classification, embedded chat, automatic cross-project rewrite, or model-provider dependency is required.

## Engineering acceptance targets, not measured performance

These are adjustable qualification defaults, not individually ratified product requirements. Equivalent evidence-backed benchmark sizing/hardware may be documented without weakening robust search, coverage or source safety; never silently reduce a failing target. Qualify on a documented 2-vCPU/4-GiB Linux reference environment with 100 configured sources and 50,000 text documents, up to 1 GiB total text. Search p95 under 500 ms server-side for the committed query suite after warm-up; first usable reader response under 1 second excluding network; ordinary single-source update visible within one configured scan interval plus processing time. Measure corpus size, hardware, cold/warm behavior, scan duration, and peak memory. If targets fail, optimize or document the exact gap; do not quietly shrink the corpus or call targets measurements. Source count is a test scale, not a claim about the real estate.
