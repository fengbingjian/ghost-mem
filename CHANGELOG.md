# Changelog

## Unreleased

Initial release of GhostMem `0.1.0`.

- Local SQLite storage with WAL and FTS5, multilingual search, a compact project index, durable core memories, episodic notes, session summaries and redacted conversation archives.
- Seven exact core category IDs, optional topics and tags, and four built-in Chinese templates with live references from global, group and project scopes.
- Project and group isolation, one-way read-only project links, and machine-local visibility for private notes, automatic summaries and transcripts.
- Git-aware registration and worktree support, bounded Markdown projections, live injection, and recovery for interrupted file operations.
- Six stdio MCP tools and setup for nine clients. Global and project instructions guide agents through recall and updates. `scopes.core_approval` governs both core saves and revisions.
- Capture hooks, incremental transcript processing, local heuristic proposals, manual review, `ghostmem flush` and an optional background daemon.
- A local Web dashboard with authenticated sessions, search testing, memory review, project and group management, agent setup and configurable policies.
- Portable workspace transfer with `ghostmem export --all`, read-only import previews and explicit consent for new project links. Full same-machine backups include the database, configuration, machine identity and manifest.
- SQLite schema, projection renderer, `WorkspaceBundle` and backup manifest each use format version `1`.
