# Changelog

What changed in Hermeneut, newest first, written for the people who run and use it.

## Unreleased

- Documentation brought up to date with 1.5.0: the web process and scanner as two processes, a map of the code, the
  freshness filter and sorts, which settings Docker's `.env` passes on, and which releases change the database. The
  Docker instructions now check out `production`, which is always the latest release.
- `AGENTS.md` now covers picking the project up cold: what to read, how to test, how releases go out, and what's easy
  to get wrong.

## 1.5.0 (2026-12-18)

- Searches are about 2.5 times quicker on a large library, and hold up other requests for that much less time. The
  counts beside the results (projects, formats, tags, freshness) used to run the search again for each list; they
  now share one. Stale counts per source read a new index instead of every document.
- Upgrading adds that index (migration `004_documents_mtime.sql`); it is built in a few seconds at start-up.

## 1.4.0 (2026-12-18)

- Hermeneut keeps answering while it rescans your folders. Scans used to run inside the web process, so with many
  projects every page, search, readiness check and metrics scrape could wait several seconds each rescan cycle. In
  projects mode (including Docker) the scanner now runs as its own process; set `HERMENEUT_EMBEDDED_WORKER=1` to keep
  one process. Where the worker does run inside the web process, it now lets requests through between scans.
- New metric `hermeneut_event_loop_stall_seconds`: the longest the web process couldn't answer in the last minute.
- `npm run stall` compares responsiveness with the worker inside and outside the web process, on a generated corpus.

## 1.3.0 (2026-12-10)

- Freshness: the Sources page, the sidebar, the top of a project's page and each document now say when the folder
  was last synced ("4 minutes ago"). Behind the copier, the Sources page also shows when the share was last copied.
- Stale documents: files not changed in 180 days are marked **stale** in results and on their page, counted per
  source, and can be listed with the Freshness facet (`freshness=stale`) and sorted oldest first (`changed_asc`).
  Set the age with `HERMENEUT_STALE_DAYS` (`0` turns it off). Results now show when each file last changed.

## 1.2.0 (2026-12-09)

- Docker: `compose.yaml` now runs folder mode over one folder on the machine (`HERMENEUT_FOLDER` in `.env`, see
  `.env.example`), the same thing `npm start` does. It replaces the older recipe for a hand-written
  `config/sources.yaml`, which `npm run server` still runs.
- Folder mode takes every option from the environment as well as the command line: `HERMENEUT_PORT`,
  `HERMENEUT_AUTH_MODE`, `HERMENEUT_ADMIN` and `HERMENEUT_ORIGIN`.
- Releases, not pushes to `main`, are what deploy: the `production` branch now follows the latest published release.
  autodeploy holds a release that changes the database until you install it with
  `autodeploy deploy hermeneut <sha> migrate`.
- `docs/DEPLOY.md` is now the core install first, then how the author runs his own copy (Tailscale sidecar, copier,
  automatic updates, off-site backups, monitoring) as add-ons. The Tailscale example reuses the core service.

## 1.1.0 (2026-12-09)

- Quick search: a search box in the header of every page (⌘K / Ctrl K or `/`) shows results as you type, with the
  matched words marked, tags and projects that match, typo tolerance and keyboard navigation. Built on Algolia's
  open-source Autocomplete library and Hermeneut's own index; nothing is sent anywhere.
- The Search page retries a query that finds nothing with the nearest spellings, and says so.
- Search is much faster on large documents: a common word over a 10,000-document library went from seconds to
  tens of milliseconds, because excerpts are now cut only for the page shown.
- `npm start` now runs Hermeneut over your folders (what `npm run projects` did, which still works). The server for
  a hand-written `config/sources.yaml` is `npm run server`.

## 1.0.0 (2026-12-08)

The first public release. Hermeneut was built and used as a private project from November 2026; this summarises
where it arrived.

### What's in it
- Projects mode: every folder under one or more roots becomes a project, with its Markdown, HTML and plain-text files
  indexed at any depth (minus build output and dependencies). New folders are adopted within minutes,
  `hermeneut-exclude.txt` keeps a project out, and a `hermeneut.conf` adds or trims files. An admin can also ignore a
  project from the app.
- What projects mode walks is yours to set, with environment variables and no config file: the roots
  (`HERMENEUT_ROOTS` or repeated `--root`), file types (`HERMENEUT_FILE_TYPES`), folders skipped at any depth
  (`HERMENEUT_SKIP_DIRS`), files left out (`HERMENEUT_EXCLUDE`), top-level folders that aren't projects
  (`HERMENEUT_SKIP_PROJECTS`) and git worktrees (`HERMENEUT_SKIP_WORKTREES`). Lists replace the default, or add to
  it with a leading `+`. The Docker copier follows the same settings. The defaults are what Hermeneut did before.
- Folder and Git sources, configured in `config/sources.yaml`. Git sources can be edited in the browser, with each save
  committed and pushed back to the original repository, directly or on a review branch, with receipts and conflict
  handling.
- Full-text search with phrases, `OR` and exclusions; filters and facets by project, source, tag, category and
  format; sorting, grouping, paging; saved views and configurable navigation.
- Tags read only from the files: Markdown front matter, HTML meta keywords, and a `Tags:` first line in text files.
- Two themes, light and dark, with colours, type, layout and density adjustable in the app.
- Roles (reader, editor, admin), per-source grants, scoped and revocable agent tokens, and an audit log.
- A versioned JSON API with an OpenAPI description, built for AI agents: coverage and inaccessible sources are
  reported, so an agent knows when it hasn't seen everything.
- A health endpoint, Prometheus-style metrics, and online backup and restore with checksums.
- An optional example deployment (Docker Compose, Tailscale sign-in, a read-only Samba copier, monitoring rules and
  pull-based automatic deploys) in `deploy/` and `docs/DEPLOY.md`. How you host Hermeneut is up to you.

### Housekeeping
- minimatch updated to 11.0.12 for a low-severity advisory (GHSA-3924-r96c-gp9w); `npm audit` is clean.
- Projects mode prints what it reads and skips when it starts.
- The Docker deployment's default network is 10.233.0.0/28; set `HERMENEUT_SUBNET` in `.env` if that clashes on your
  host. An installation already running keeps its network: `up.sh` writes its current subnet to `.env` once.
