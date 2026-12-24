# Hermeneut

A private website for reading and searching your documents, however you organize them. Point it at a folder and each
folder inside it becomes a collection: a project, a repository, a client, a course, a year, whatever you keep apart.
Hermeneut finds every Markdown, HTML and plain-text file in them, indexes them, and gives you one place to search,
browse, read and save views across the lot. Your files stay where they are and stay the authority: Hermeneut never
adds metadata to them, and when it reads plain folders it never writes to them at all.

Because it works on folders, it's a natural fit for a directory of projects and repos, which is what it was first
built for. It works just as well for any other way you file things.

![Searching for "how to" across five made-up projects](docs/screenshots/search.png)

- **One search over everything.** Phrases, `OR`, `-exclusions`, and filters by project, tag, category, format and
  freshness, with the matching words highlighted. Every result says which project and file it came from.
- **Your metadata, not ours.** Tags and dates come only from the files themselves: Markdown front matter, HTML
  `<meta name="keywords">`, or a `Tags: a, b` first line in a text file. Nothing is inferred or invented.
- **Folders come and go by themselves.** Each folder under the root shows up on its own (the app calls them
  projects). A new folder is picked up within a couple of minutes; a `hermeneut-exclude.txt` keeps one out; a
  `hermeneut.conf` adds or trims files.
- **Made for AI agents too.** A versioned JSON API with scoped, revocable tokens lets an agent enumerate sources, page
  through every result and read whole documents, and it reports what the agent couldn't see.

## A look around

Every screenshot is the sample folder in `examples/projects`: a garden notebook, a bike shop, a novel, a small audio
tool and a home network, all made up.

| | |
|---|---|
| ![The library: projects, tags and views down the side](docs/screenshots/library.png) | ![A document in the dark reading theme, with where it came from](docs/screenshots/document-dark.png) |
| The library: projects, source tags and saved views down the side, results in a list, cards or a table. | Reading a document, with its origin, tags and freshness. Two themes, and the colours, type and layout are yours to change. |

## What it does

- **Sources:** folders (read-only) and Git repositories. Git sources can also be edited in the browser: each save is
  a commit pushed back to the original repository, directly or on a review branch, with a receipt and honest conflict
  handling. Folder sources are never written to.
- **Folder mode:** `npm start -- --root ~/Documents` turns every folder under one or more roots into a collection
  (a "project" in the app) with one read-only source, and re-adopts the folder list every two minutes while it runs.
  What it reads is set with a few environment variables.
- **Search:** SQLite full-text search with phrases, `OR`, exclusions, facets, sorting, grouping and paging.
- **Views:** save any search as a view; build the navigation from views, projects and tags.
- **Appearance:** two themes (light library, dark reading), with colours, fonts, sizes, widths and density adjustable
  in the app and stored in `config/views.yaml`.
- **People and agents:** reader, editor and admin roles, per-source grants, agent tokens with scopes, and an audit log.
  Sign-in comes from a trusted proxy (Tailscale) or, on your own computer, is simply you.
- **Plays well with your own tooling:** a health endpoint, Prometheus-style metrics, and an online backup and restore
  command, for whatever hosting, monitoring and backup setup you already use.

## What it doesn't do yet

- No hosted version and no public-internet sign-in: it runs on your computer or on a server you run.
- No editing of folder sources, and no creating, renaming or deleting files from the browser.
- No semantic or AI search, and no built-in assistant: bring your own agent through the API.
- Formats are Markdown, HTML and plain text only.

## Try it

Needs Node 22.18 or later and `git`.

```sh
git clone https://github.com/pwelty/hermeneut.git && cd hermeneut
npm ci
npm start -- --root examples/projects   # http://127.0.0.1:3000
```

Then point it at your own folder: `npm start -- --root ~/Documents` (repeat `--root` for more than one). It
binds to `127.0.0.1` and signs you in as yourself. Its index lives in `var/projects`; nothing is written to the
projects.

### Choosing what it reads

Out of the box it reads `.md`, `.html` and `.txt` files at any depth, and skips build and dependency folders
(`node_modules`, `vendor`, `dist`, `build`, `public`, `venv` and the like), git worktrees and hidden folders. Change
that with environment variables, no config file needed:

```sh
HERMENEUT_FILE_TYPES=md \
HERMENEUT_SKIP_DIRS=+drafts,scratch \
npm start -- --root ~/Projects --root ~/Work
```

| Setting | Default |
|---|---|
| `HERMENEUT_ROOTS` (or `--root`) | `~/Projects` |
| `HERMENEUT_FILE_TYPES` | `md,html,txt` |
| `HERMENEUT_SKIP_DIRS` | build, dependency and test-report folders |
| `HERMENEUT_EXCLUDE` | tool-input text files such as `requirements*.txt` and `robots.txt` |
| `HERMENEUT_SKIP_PROJECTS` | `*.zip` |
| `HERMENEUT_SKIP_WORKTREES` | `true` |

A list replaces the default, a list starting with `+` adds to it, and `none` empties it. Inside a project, a
`hermeneut-exclude.txt` at its root keeps it out, and a `hermeneut.conf` adds or trims files. The full reference is in
[docs/CONFIGURATION.md](docs/CONFIGURATION.md#projects-mode-settings); Docker takes the same settings in its `.env`.

`npm run demo` starts a different sample with Git sources you can edit in the browser (disposable copies in
`var/demo`).

### On a server

`compose.yaml` runs the same thing in Docker over a folder on the machine: copy `.env.example` to `.env`, set
`HERMENEUT_FOLDER`, and `docker compose up -d --build`. [docs/DEPLOY.md](docs/DEPLOY.md) covers sign-in for other
people, backups and updating to new releases, and then how I run my own copy: on my tailnet as its own machine,
reading projects from another server, updating itself to each release, backed up nightly and watched in Grafana. Those
are add-ons on top of the same install, there to copy or ignore.

## Develop

```sh
npm ci
npm test              # integration tests against disposable Git remotes and folders
npm run typecheck
npm run test:browser  # real-Chromium journeys (needs Playwright)
npm run dev           # web server with an embedded worker and dev sign-in
```

TypeScript run directly by Node (no build step), Hono with server-rendered HTML and htmx, SQLite with FTS5 from Node's
built-in `node:sqlite`. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) maps the code.

### Commands

| Command | Purpose |
|---|---|
| `npm run server` | Web process for a hand-written `config/sources.yaml`. Binds 127.0.0.1; `HERMENEUT_EMBEDDED_WORKER=1` runs jobs in-process; otherwise run `npm run worker` beside it. |
| `npm run worker` | Durable worker: scans every `interval_seconds`, edit jobs, recovery at start. |
| `npm run config:validate [files]` | Check `config/sources.yaml` and `config/views.yaml`, with file, field and line in each error. |
| `npm run bench` / `npm run stall` | Measure search speed, and how well pages answer during scans, on generated documents. |
| `npm run scan -- [--source id]` / `npm run rebuild` | Scan now; rebuild the derived index. |
| `npm run admin -- bootstrap --identity you@example.com` | First admin for an empty workspace. |
| `npm run admin -- member add --as ADMIN --identity X --role reader\|editor\|admin [--agent]` | Membership; also `member role`, `member remove`. |
| `npm run admin -- token issue --as ADMIN --identity X --scopes read,write [--sources a,b] [--days 30]` | Agent token, printed once; also `token list`, `token revoke`. |
| `node src/cli.ts backup --out DIR` / `restore --from DIR --into EMPTY_DIR` | Online backup with a checksummed manifest; isolated restore. |

### Agents

```sh
curl -sH "Authorization: Bearer $HERMENEUT_TOKEN" "$HERMENEUT_ORIGIN/api/v1/sources"
curl -sH "Authorization: Bearer $HERMENEUT_TOKEN" "$HERMENEUT_ORIGIN/api/v1/search?q=%22how+to%22+OR+runbook&page_size=100"
curl -sH "Authorization: Bearer $HERMENEUT_TOKEN" "$HERMENEUT_ORIGIN/api/v1/documents/$ID"
```

The OpenAPI description is at `/api/v1/openapi.json`. Search results report `total`, `has_more` and per-source
`coverage`, so an agent can tell when it hasn't seen everything. Edits to Git sources go through
`POST /api/v1/documents/{id}/edits` with the version you read, and return an operation to follow.

## Contributing

Every kind of contribution is welcome, and you don't need to write code to help:

- **Comments, questions, bug reports and feature requests:** open an issue or join one. Telling me what broke or what
  you wish Hermeneut did is as useful as a pull request. It's fine if your agent, bot or model files them for you.
- **Pull requests:** small and focused is best, one change at a time, with the tests passing. For anything bigger
  than a fix, open an issue first so we can talk it through.
- **AI-assisted work is welcome.** Much of Hermeneut was written with an AI coding assistant. Use one if you like;
  just understand what you submit and say in the pull request that an assistant helped.

Only code needs paperwork: on your first pull request a bot asks you to sign the contributor licence agreement
(`CLA.md`) with a one-line comment. You keep the copyright in your work. `CONTRIBUTING.md` has the house rules, and
everyone here follows `CODE_OF_CONDUCT.md`. Security problems go through `SECURITY.md`, not public issues.

## Documentation

- [docs/SPEC.md](docs/SPEC.md): what Hermeneut is for, and the requirements it was built to.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how it is built.
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md): projects mode settings, `sources.yaml`, `views.yaml`, themes and
  `hermeneut.conf`, with examples in [`examples/`](examples/).
- [docs/INTERFACE.md](docs/INTERFACE.md): the screens, search grammar and the agent API.
- [docs/SOURCE-PROTOCOL.md](docs/SOURCE-PROTOCOL.md): how scans and saves back to Git work, and what can go wrong.
- [docs/DECISIONS.md](docs/DECISIONS.md): the choices made and why.
- [docs/DEPLOY.md](docs/DEPLOY.md) and [docs/MONITORING.md](docs/MONITORING.md): running it on a server, updates and
  releases, and how I run mine.
- [CHANGELOG.md](CHANGELOG.md): what changed.

## About the author

I'm Paul Welty, a philosopher who designs and builds AI systems for organizations and writes about what it takes to
do that well. I built Hermeneut in 2026 because the documentation of my own projects was scattered across a hundred
folders and I wanted to read it, and let agents read it, as one body of work. I'm sharing it to see whether it's useful
to anyone else. More about me at [paulwelty.com](https://www.paulwelty.com).

## Licence

GNU Affero General Public License, version 3 or later. See `LICENSE`.
