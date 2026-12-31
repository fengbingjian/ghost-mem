# Changelog

## Unreleased

- Clarified lookup order in startup context, client instructions and MCP descriptions. Reuse sufficient context and check local files first for missing core details.

- Shortened user-level Agent instructions to one paragraph. Project guides and MCP initialization retain the six detailed instructions.

- Startup context now applies relevant project rules within the current authorization and prompts for further reading only when portable entries are omitted.

- Startup hooks and local plugins now include complete portable core memory bodies within the existing output budget. Added DeepSeek Harness with per-agent MCP isolation. Re-run setup for connected clients to install the new adapters.

- Global defaults now take priority in the index. Overflow and machine-local global entries use separate `global/` and `local/global.md` paths. Run `ghostmem sync` to refresh existing projections.

- Task search retains object words in focused follow-ups and combines separate keyword and phrase rankings. Shared instructions guide agents to refine follow-up queries when details are missing.
- Added task-oriented recall to CLI, MCP and Web search. Claude Code can inject relevant portable project rules and procedures when a prompt is submitted. Re-run `ghostmem init --agents claude` to register the new hook.

- Eligible memory searches now retry empty results with keyword groups and BM25 ranking. The retry keeps CJK phrases together, filters common English function words and protects technical identifiers. Use `match: "strict"` in MCP or `--match strict` in the CLI to require every term. The Web search test shows the actual query.

- Mixed external documents now appear under both global and project headings with up to five title hints per scope. The default inline limit is six entries per document. Agents check project rules before workflows and reuse sufficient context without repeating searches.

- Project indexes now show global defaults, project exceptions, groups, direct read-only links and local files in order. Short documents appear inline by priority and external paths include title keywords. Sync refreshes managed indexes even when memory revisions stay the same.
- Hook injection queries only portable memories across all sources. Global and project guides and MCP initialization share six instructions in English and Chinese. Project guides add only project and group names. The guides now explain when to search locally, how to query past conversations, and when to save durable knowledge or temporary follow-ups. They distinguish user confirmation of a memory from authorization to perform a task.

- Manual project maintenance now checks potentially outdated or conflicting facts against a single authorized repository on demand. Disable lookup per run with `inspectRepository: false`. Scheduled maintenance stays snapshot-only. Proposals mask host paths and credentials, and review blocks redacted fields.

Initial release of GhostMem `0.1.0`.

- Local SQLite storage with WAL and FTS5, multilingual search, a compact project index, durable core memories, episodic notes, session summaries and redacted conversation archives.
- Seven exact core category IDs, optional topics and tags, and four built-in Chinese templates with live references from global, group and project scopes.
- Project and group isolation, one-way read-only project links, and machine-local visibility for private notes, automatic summaries and transcripts.
- Git-aware registration and worktree support, bounded Markdown projections, live injection, and recovery for interrupted file operations.
- Six stdio MCP tools and setup for ten clients (including ZCode). Global and project instructions guide agents through recall and updates. `scopes.core_approval` governs both core saves and revisions.
- Bilingual system instructions share one source across global/project guidance and MCP initialization: read projected `.memory/` files locally first, never edit them directly, write through GhostMem MCP, and leave archival/deletion to the user.
- Validated configuration sections for `background_agent`, `imports`, and `maintenance`, plus six SQLite schema-1 tables for automation runs, import sessions/proposals, maintenance proposals, schedules and cursors. Version-1 databases missing required tables are rejected.
- Shared transactional core save, revision and archive primitives, and a five-provider read-only background AgentRunner foundation with isolated environments, fail-closed capability preflight, strict JSON contracts and process-group timeout/cancellation.
- Bulk document import with managed staging, verified chunk uploads, pasted text, coverage reports, editable drafts and atomic human approval. Settings select the background CLI, model, timeout and default directory.
- Background agents receive only allowlisted environment variables and must pass subcommand-specific safety checks. Directory imports exclude the GhostMem state tree.
- The automation worker schedules scans independently of daemon lease renewal. Interrupted model calls count toward the budget and require a new scan to retry.
- Pending maintenance proposals now support read-only codebase investigations with pi, Claude and OpenCode. Related proposals and follow-ups share a private native session. Review verified evidence and prefill a draft for human confirmation, including in local `--no-auth` mode.
- Maintenance preserves unresolved conflicts across scans and applies the same eligibility checks to the review list and batch approval.
- Scheduled and manual maintenance groups redacted local snapshots for read-only agent exploration. Review numbered merges, updates, archives and conflicts by run, with local duplicate detection and safe batch approval for disjoint metadata changes.
- Ignore all remaining proposals in a run with one version-checked transaction that leaves memories, history and projections intact.
- Capture hooks, incremental transcript processing, local heuristic proposals, manual review, `ghostmem flush` and an optional background daemon.
- A local Web dashboard with authenticated sessions, search testing, memory review, project and group management, agent setup and configurable policies.
- Portable workspace transfer with `ghostmem export --all`, read-only import previews and explicit consent for new project links. Full same-machine backups include the database, configuration, machine identity and manifest.
- SQLite schema, projection renderer, `WorkspaceBundle` and backup manifest each use format version `1`.
