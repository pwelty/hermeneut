# Configuration contract

[README](../README.md) · [Source example](../examples/sources.yaml) · [Views example](../examples/views.yaml)

## Projects mode settings

Projects mode (`npm start`, and the Docker example) needs no YAML. It walks one or more folders of project
folders and is tuned with environment variables, all optional. The defaults suit most machines. In Docker they go in the
`.env` next to `compose.yaml` (in the author's Tailscale setup, `shared/.env`, which the copier reads too). The core
`compose.yaml` passes on the settings listed in `.env.example`; to change another one, such as
`HERMENEUT_EMBEDDED_WORKER` or `HERMENEUT_READOPT_SECONDS`, add it to the service's `environment`.

| Variable | Default | What it does |
|---|---|---|
| `HERMENEUT_ROOTS` | `~/Projects` | Folders whose immediate subfolders are projects, separated by `:` (`;` on Windows). `--root` on the command line, repeatable, wins over it. In Docker the root is the copy of the share. |
| `HERMENEUT_FILE_TYPES` | `md,html,txt` | File types read, at any depth. Any of `md`, `markdown`, `html`, `htm`, `txt`. |
| `HERMENEUT_SKIP_DIRS` | `node_modules, bower_components, vendor, dist, build, build-*, out, public, target, _site, coverage, htmlcov, playwright-report, test-results, venv, __pycache__, site-packages, SourcePackages, DerivedData, i18n` | Folder names (globs allowed) skipped at any depth: build output, dependencies, virtualenvs, test reports. Names only; use `HERMENEUT_EXCLUDE` for paths. |
| `HERMENEUT_EXCLUDE` | `**/requirements*.txt, **/robots.txt, **/CMakeLists.txt, **/LICENSE.txt, **/llms.txt` | Globs, relative to each project, for files left out everywhere. Text files that are tool inputs rather than documents. |
| `HERMENEUT_SKIP_PROJECTS` | `*.zip` | Top-level folders under a root that aren't projects (globs on the folder name). |
| `HERMENEUT_SKIP_WORKTREES` | `true` | Skip git worktrees (a folder whose `.git` is a file) at the top level and one level down: they repeat the docs of the checkout they came from. |
| `HERMENEUT_READOPT_SECONDS` | `120` | How often the list of projects is re-read while serving; `0` turns it off. |
| `HERMENEUT_EMBEDDED_WORKER` | `0` | Projects mode runs scans in a second process, so the web pages, readiness check and metrics keep answering while big folders are read. `1` runs them inside the web process instead (one process, but replies can wait for a scan). |
| `HERMENEUT_PROJECTS_DIR` | `var/projects` | Where projects mode keeps its generated config and index. |

Lists are comma separated. A list replaces the default; one starting with `+` is added to it, and `none` empties it.
So `HERMENEUT_SKIP_DIRS=+tmp,scratch` keeps the defaults and skips two more, and `HERMENEUT_FILE_TYPES=md` reads
Markdown only. A bad value stops start-up with a message naming the variable.

```sh
HERMENEUT_SKIP_DIRS=+drafts HERMENEUT_FILE_TYPES=md,txt npm start -- --root ~/Projects --root ~/Work
```

Whatever the settings say, hidden files and folders, `.env*`, and `secrets/` and `credentials/` folders are never
read. Per project, two files at its root refine this: `hermeneut-exclude.txt` keeps the project out entirely, and a
`hermeneut.conf` adds or removes files (format under *Sources schema* below). For anything finer, such as Git sources
or several sources per project, write `config/sources.yaml` yourself and run the server directly.

## Freshness

Hermeneut shows when each folder was last synced (its last successful scan) on the Sources page, under the heading
of a page narrowed to one project or source, in the sidebar (hover a project) and on each document. Behind the
copier add-on (`HERMENEUT_MIRROR_STAMP`), the Sources page also says when the share was last copied, and a folder
counts as synced no later than that copy.

A document whose file hasn't changed in `HERMENEUT_STALE_DAYS` days (default `180`) is marked **stale** in results
and on its page, can be filtered with `freshness=stale` (or `fresh`) and sorted with `changed_asc` / `changed_desc`.
`0` turns stale marking off; anything but a whole number from 0 to 36500 stops start-up with a message. The age
comes from the file's modification time, so it works for folder sources (both modes); Git sources have no per-file
time and are never marked stale. Saved views can carry `freshness: stale` in their filters.

## Files and authority

Use YAML as the single first-release configuration format. Safe parse; reject duplicate/unknown keys, custom tags, alias expansion bombs, invalid types and unresolved secret references without printing secret values. Configuration has `schema_version: 1`; future versions require explicit migration. JSON Schema or equivalent runtime schema must be shipped with the app, with example validation tests and friendly file/field/line errors.

- `config/sources.yaml`: workspace/project/source roots, eligibility and capability/push policy. Admin/operator maintained. No web path field can expand host access beyond this file.
- `config/views.yaml`: shared queries, filters, navigation and presentation defaults. UI changes are persisted atomically back to this file, not only to database settings.
- `themes/<id>/theme.yaml`, token CSS and registered HTML templates: trusted project-owned presentation assets. Full templates are code reviewed/deployed; everyday tokens/layout selections can change without a build.
- Environment/restricted secret files: credentials and origin/identity settings. Config names credential references, never credentials.

All file mutations use an expected content hash, per-file lock and atomic same-directory replacement. A UI save whose config changed externally returns conflict, retaining the proposed settings. Invalid externally edited config leaves the last valid generation active and shows an admin error; initial boot with invalid config fails readiness. Source access revocation is immediate when a valid config is activated; stale index bytes are not still served under old grants.

Source credentials, private origins, paths, view queries and corpus data may be sensitive. Examples contain no real credentials; actual files are versioned only in an appropriately private project repository. Do not automatically commit configuration or push the Hermeneut repo on every setting change; expose saved-file versus committed-file status. Configuration Git history is independent of source-document commits.

## Sources schema

Top level: `schema_version` integer 1; `workspace` stable slug; `scan` object; `projects` list; `discovery` optional object. IDs match `[a-z0-9][a-z0-9-]{0,63}`, unique within their namespace; source IDs unique across workspace. Labels are nonempty strings. Paths are normalized relative POSIX paths inside a registered root, never absolute/parent traversal/NUL. Include/exclude use documented minimatch-style globs, dotfiles excluded by default, exclusion wins. A root-level `README.md` must match `**/*.md` consistently with nested Markdown. Test these semantics.

`scan`: `interval_seconds` integer 30–86400 default 300; `concurrency` 1–4 default 2; `max_text_bytes` default 2097152; `max_asset_bytes` default 10485760; `max_documents_per_source` default 50000. Positive bounded integers, never unbounded defaults.

`discovery`: `roots` absolute allowlisted host directories, `enabled` boolean default false, `max_depth` default 2. Discovery enumerates candidate project directories/repositories only, reports current registrations, and requires explicit admin adoption into config. It does not index candidates, recursively sweep home directories, move files, generate document metadata, or assume one repo equals one project.

Each project: `id`, `label`, `sources` nonempty list. Each source: `id`, `label`, `kind` enum `git|folder`, `enabled` boolean default true; `include` nonempty list; `exclude` list; `formats` list drawn from `markdown|html|text`; `metadata` object; `html` object; `assets` object; `write` object.

Git source requires `remote`, `branch`, optional `subdir` default empty, `credential_ref` (name only), `checkout` absolute project-owned managed path. An explicit branch is mandatory; never guess remote default. Allowed production remotes are administrator-approved SSH/HTTPS origins; local-path remotes are permitted only in isolated test mode. Validate the actual remote/ref before enabling. Managed checkout must not point at a user's working directory or nested active repository. `remote` identifies the original upstream, not a new Hermeneut content repository.

Folder source requires `root` absolute existing allowlisted directory; `credential_ref`, `remote`, `branch`, `checkout` prohibited. Runtime must have only the required read/write mount. Registering a folder is deliberate exposure of matching files, including uncommitted ones; source UI labels filesystem observation and does not claim remote synchronization.

Folder sources may set `project_conf: true` (default false; projects mode sets it). The scan then also reads `hermeneut.conf` at the folder's root on every pass, so editing it needs no restart or regenerated config. Format: one minimatch glob per line, relative to the folder; `#` starts a comment; a line starting with `!` adds an exclude, any other line adds an include; a trailing `/` means the whole folder (`notes/` is `notes/**`). The conf extends the source's own rules: its includes are added to `include`, its `!` lines to `exclude`, and exclusion still wins, so `!website/public/**` also narrows the default rule (projects mode: every file of `HERMENEUT_FILE_TYPES` at any depth outside `HERMENEUT_SKIP_DIRS`, see *Projects mode settings*) and `!**` alone drops the project. Hidden folders, secret patterns, `formats` and the byte and document limits still apply. Absolute or `..` lines, files over 16 KB and more than 200 rules are ignored and counted as `conf-invalid` scan errors. `hermeneut-exclude.txt` takes precedence over the conf. Example for a project with notes everywhere and a Hugo site:

```
**/*.md
**/*.txt
work-log/idea-constellations/*.html
!website/public/**
!website/resources/**
!website/themes/**
!website/layouts/**
```

`metadata`: `markdown_frontmatter` boolean default true; `title_key` default `title`; `tags_key` default `tags`; `categories_key` default `categories`; `date_keys` explicit string list default empty; `html_meta` optional mapping from `tags|categories|date` to an exact HTML meta name. HTML tag/category values use one value per matching meta element unless `html_meta_delimiter` (one of `,` `;` `|`) is set, in which case each element is split on it. `text_headers` boolean default true reads the plain-text header block (see SPEC) for `title_key`, `tags_key`, `categories_key` and `date_keys`; tags and categories there are comma separated. Frontmatter native dates must be parsed and displayed with original value available; invalid dates remain unparsed diagnostics.

`html`: `source_patterns` list default empty; `generated_patterns` list default `['**/*.html','**/*.htm']`; `source_links` optional map of generated relative path to exact original relative source path within this source. Generated patterns take precedence on overlap, producing a config warning. To enable source HTML editing, explicitly narrow generated patterns. Mappings support navigation, not source metadata or inferred generator behavior.

`assets`: `include` list default empty; `extensions` defaults `png,jpg,jpeg,gif,webp,avif`; no SVG/HTML assets; enforce configured byte limits. Relative assets outside source subdir/root are unavailable, not fetched from arbitrary host paths or internet.

`write`: `enabled` default false; `mode` enum `direct|branch|folder-cooperative|disabled`; `push_effects` string required for enabled Git writes describing known downstream publication/deployment effects or explicit “unknown—writes disabled”; `branch_prefix` default `hermeneut/` for branch mode; `folder_lock_contract` default false. Git direct pushes only configured branch; branch mode creates operation-specific branch and returns review-required state without changing the target branch. No automatic PR creation required. Folder writes require mode `folder-cooperative` and true lock contract; otherwise configuration is rejected. Credentials and OS permissions remain additional constraints. Exclude secret-bearing patterns such as `.env*`, private keys and credential directories even when broad includes are present; custom exemptions require explicit admin policy, not document content.

## Views and presentation schema

Top level `schema_version: 1`, `workspace` matching source config, `default_theme`, `themes` allowlisted theme IDs, `appearance`, `defaults`, `views`, `navigation`.

`appearance` is a map keyed by allowed theme ID, with each value containing optional `tokens` (validated against the theme token contract below), `layout`, `results` and `density` using the defaults enums. It stores shared UI/API overrides in `config/views.yaml`, never rewrites a theme manifest. Resolution: bundled/trusted theme manifest → shared `appearance[theme_id]` overrides → optional current-browser theme/density preference. View-specific layout/result choices override the shared layout/results for that view; personal preferences cannot change shared colors or document data. Reset a theme removes only that theme’s shared override object after confirmation, restoring its manifest values; it does not erase views or personal preferences. Save/reset uses the expected hash of `config/views.yaml`. Token colors use hex RGB/RGBA only; font stacks select registered bundled/system font IDs, not arbitrary CSS.

`defaults`: `layout` enum `library|reading`; `results` enum `list|cards|table`; `density` enum `compact|comfortable`; `sort` enum `relevance|title|path|observed_desc|native_date_desc|changed_desc|changed_asc` (the last two by when the file last changed; see *Freshness*). `native_date_desc` requires `date_field` alongside `sort` in the defaults or view object; this names one configured native date key, not an observation field. A view inherits the default selector only if it omits its own. Missing dates sort last. Sorting never converts observation time into a native date.

Each view: `id`, `label`, `query` string (empty permitted), `filters` object, `sort`, `layout`, `results`, `group_by` enum `none|project|source|tag|category`. Filters: arrays `projects`, `sources`, `tags`, `categories`, `formats` (`markdown|html|text`); optional `missing` array of `title|tags|categories|date`; optional `freshness` (`stale|fresh`); optional `path_prefix`; optional native date `date_field`, `date_from`, `date_to` ISO dates. OR within a filter array, AND between filter dimensions; tag/category multi-selection uses OR. No arbitrary SQL, scripts, fixed member document IDs, or per-document annotations.

Navigation entries require `id` (the same slug syntax as source IDs) and `label`, and exactly one of `view` (existing view ID) or `dynamic_group` (`project|source|tag|category`). Optional `parent` names another navigation entry with `dynamic_group`; no cycles, unknown parent IDs or duplicate IDs. Reject both/neither target fields. Native groups appear/disappear as accessible corpus changes. Empty groups are hidden; configured empty saved views remain visible with an empty-state explanation. Labels describe navigation, not classifications. Personal theme/density overrides may live in browser preference storage; shared state remains in this file.

A theme manifest names ID, display label, supported registered shell/result templates and a token map. Allowed tokens: background/surface/text/muted/accent/border/success/warning/danger/band/highlight colors (band is the header rule, highlight the sun accent), body/heading/mono font stacks from locally available/bundled fonts, base font size 12–24px, line height 1.2–2.2, content width 40–100rem, spacing scale 0.75–1.5, radius 0–16px. Validate types/ranges; no arbitrary CSS URL/script injection. Advanced CSS/template changes are normal trusted project changes, not an untrusted UI upload. Add a new registered template with a documented props contract and browser acceptance.
