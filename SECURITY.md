# Security

## Supported versions

The `main` branch is the supported version during the MVP. There are no tagged releases yet.

## Reporting a vulnerability

Please do not open a public issue for security problems.

- Preferred: use GitHub's private vulnerability reporting on this repository
  (Security -> Report a vulnerability), or
- email `contact@orbitnorth.space` with a description, affected version/commit and a minimal
  reproduction.

You can expect an acknowledgement within a few days. We will coordinate a fix and a disclosure
window with you.

## Scope notes

Lumind runs locally. The MCP server is stdio-only and unauthenticated by design; running it as a
network service without adding auth is out of scope for this build. Do not report missing auth on a
localhost-only tool as a vulnerability - but do report anything that escapes the local boundary,
leaks memory across scopes, or lets stored content execute.
