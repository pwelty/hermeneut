# Contributing to Hermeneut

Thanks for helping. Comments, questions, bug reports and feature requests are as welcome as code, and need nothing
but an issue. Your agent, bot or model is welcome to file them for you; I'm not precious about who does the typing.

Hermeneut reads the documentation in a folder of projects and makes it searchable and readable in one place. The
files stay the authority: Hermeneut never invents metadata for them and never writes to a folder source. Contributions
that keep it that way are the ones most likely to land.

## Before you start

- Read `README.md` for running it locally, and `docs/ARCHITECTURE.md`, `docs/SOURCE-PROTOCOL.md` and `docs/INTERFACE.md` for how
  it fits together.
- For anything bigger than a fix, open an issue first and describe the problem from the point of view of someone using
  Hermeneut. A short conversation saves a long review.
- Security problems go through `SECURITY.md`, not public issues.
- Everyone here follows `CODE_OF_CONDUCT.md`.

## The house rules

- **Sources own their content.** Tags, titles and dates come from the files themselves. No hidden IDs, generated front
  matter, inferred tags or a second copy of anyone's writing. The index is derived and can always be rebuilt.
- **Read-only means read-only.** Folder sources are never written to. Saves to Git sources go through
  `docs/SOURCE-PROTOCOL.md`: exact target, expected version, commit and push as separate, reported states.
- **Honest answers.** Search and the API say when something wasn't seen (a stale or unreadable source), and a
  receipt reports what actually happened, partial failures included.
- **Plain words.** Error messages and labels are written for the person using the app, and say what happened and what
  to do next.
- **Small dependencies, pinned.** Add a dependency only when it earns its place; pin an exact version.
- **Tests with the change.** `npm test` and `npm run typecheck` must stay green. Tests use disposable folders, Git
  remotes and databases, never real ones. New behaviour gets a test (`test/`), driven through the website or the API
  the way a person or an agent would.

## AI-assisted contributions are welcome

Much of Hermeneut was written with an AI coding assistant, and contributions made the same way are welcome on the same
terms as any other:

- A person stands behind every pull request: you, not your agent, sign the CLA and answer for the change.
- You are the author. Read and understand every line you submit, and be ready to explain and change it in review.
- Run the tests yourself and say in the pull request what you checked by hand.
- Say in the pull request that an assistant helped (a line such as "Written with help from Claude" is enough). It
  changes nothing about review; it helps reviewers know where to look harder.
- Don't submit code or text copied from sources whose licence doesn't allow it, whatever produced it.

## Pull requests

- One change per pull request, with a description of what a person using Hermeneut will notice.
- Keep commits focused; the message says what changed and why.
- Update the docs your change makes untrue (`README.md`, `docs/`), and add a line under “Unreleased” in
  `CHANGELOG.md` saying what a person using Hermeneut will notice.

## Licence

Hermeneut is licensed under the GNU Affero General Public License, version 3 or later (see `LICENSE`), and there are no
plans for a paid version.

Issues, comments and ideas need no agreement. Before your first pull request is merged, you sign the contributor licence agreement in `CLA.md`, once: a bot comments
on the pull request with the sentence to post. You keep the copyright in your work. The agreement lets the maintainer
also license contributions under other terms, so Hermeneut's licensing options stay open, and it includes the usual
promises that the work is yours to give.
