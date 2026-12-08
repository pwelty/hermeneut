# Security policy

Hermeneut reads people's private documents and decides who may see them, so security reports are welcome and taken
seriously.

## Reporting a problem

Please report vulnerabilities privately, through the repository's **Security → Report a vulnerability** form, not in a
public issue or pull request. Include what you found, how to reproduce it, and what an attacker could do with it.

You'll get an acknowledgement within a few days. Once a fix is ready I'll agree a disclosure date with you and credit
you in the release notes, unless you'd rather not be named.

## What's in scope

- Reading a document, a source or search results that a person's role and source grants don't allow, through the
  website or the API, including through result snippets, facets or counts.
- Signing in as someone else: spoofing the identity header, getting past the trusted-proxy check, or using an agent
  token beyond its scopes, sources or expiry, or after it was revoked.
- Writing to a source that should be read-only, or saving to a Git source without write access.
- Cross-site request forgery, cross-site scripting through rendered documents (Markdown or HTML), or injection.
- Reading files outside a configured source (path traversal, symlinks), or files the scan should skip (hidden folders,
  `.env`, `secrets/`).

## How Hermeneut is built to resist these

- The server binds to `127.0.0.1`. Identity comes only from a trusted proxy on loopback (Tailscale Serve) or, on your
  own computer, from the dev mode that is you; a request without it is refused.
- Every page and API call checks the person's membership and source grants; agent tokens are stored as hashes and can
  never exceed the grants of the person they belong to.
- Documents are rendered through a sanitizer, and pages send a strict Content-Security-Policy. Writes from the browser
  need a same-origin CSRF token.
- Folder sources are never written to. Scans skip hidden folders, environment files and secret folders.

## Supported versions

Security fixes go into `main`. Run the latest commit.
