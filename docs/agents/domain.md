# Domain docs

**Layout: single-context.** One `CONTEXT.md` (the glossary) and one `docs/adr/` at the repo root
cover every package and app.

- **Before exploring an area,** read `CONTEXT.md` and the ADRs that touch it.
- **Name a domain concept with the glossary's term** in an issue title, a refactor proposal, a
  hypothesis or a test name, never a synonym it lists to avoid. A concept it lacks means you are
  inventing language the project doesn't use (reconsider) or found a real gap (note it for
  `/domain-modeling`).
- **Flag an ADR conflict** instead of overriding it silently:

  > _Contradicts ADR-0007 (event-sourced orders) — but worth reopening because…_
