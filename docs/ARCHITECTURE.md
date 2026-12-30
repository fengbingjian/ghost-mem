# GhostMem architecture

`package.json` supplies the product version (`0.1.0`) through `src/version.ts` for the CLI, MCP and Web services. The dashboard reads it from the authentication or `/api/session` response. Storage, rendering, bundles and backup manifests each have an independent format version.

## Ownership and authorization

`config.yaml` defines active projects, bindings, memberships and policy. It is loaded and validated for each request. CLI writers serialize through `coordination.db`, patch the YAML document, verify its meaning and compare the previous hash before replacing the file. A syntax or schema error blocks sensitive operations. The daemon observes edits and never rewrites configuration.

`memory.db` owns historical identities, memories, transcripts, jobs, managed files and publication state. History preserves attribution, drives cleanup, and suppresses automatic re-registration after unlink. Unlinking records removal under the config coordination lock and retains the project UUID. Access is granted from the active configuration. A same-name replacement group has a distinct UUID.

SQLite schema 1 tracks locality (`portable` or `machine`) across memory layers, transcript sources, jobs and rejected fingerprints. It stores template identities and optional topics for aggregation. The server-assigned `machine.json` identity (`machine_id`, editable `label`, owner-only permissions) is registered in `machine_identities`; clients cannot supply their own machine ID in normal operation (`GHOSTMEM_MACHINE_ID` is a test isolation override). Visibility is always `locality = 'portable' OR (locality = 'machine' AND machine_id = <resolved machine>)`; sessions are always machine-scoped and automatic `session_summary` memories are always machine-local.

`src/schema.ts` initializes an empty database with `PRAGMA user_version = 1` and `meta.renderer_version = 1`. Schema 1 also contains six automation foundation tables: `automation_runs`, `import_sessions`, `import_proposals`, `maintenance_proposals`, `automation_schedule` and `maintenance_cursors`, with their foreign-key, check and uniqueness constraints. `checkVersions()` in `src/db.ts` requires both version values and the presence of every required table on open and during read-only import planning. A database with `user_version = 0` and existing application tables is rejected. CLI and MCP report errors for missing, corrupt or unsupported versions. Read-only `inject` silently skips an unusable database. Import previews can plan against an empty workspace when the database is absent.

`src/config.ts` resolves canonical paths within a Git top-level or plain directory tree. The longest explicit match wins. A different Git top-level may inherit access when the common Git directory identifies one project. Nested repositories and submodules do not inherit based on their path prefix. `src/access.ts` bounds a connection by its pin, refreshed MCP roots, or a linked launch directory. Each request can narrow that set. Empty or failed root refreshes revoke access. A tool call outside the boundary fails before object retrieval. Object checks apply to individual memories and sessions as well as lists and searches.

With `integration.auto_register` enabled, `AccessBoundary` can enroll a Git top-level from a connection-trusted path that has never been pinned to a project. A tool `cwd` can narrow which trusted root is eligible. `src/projects.ts` reloads YAML under `coordination.db`, checks for an active binding and explicit unlink history, and reuses a worktree or matching normalized `origin` before creating a new UUID. Git remote identities are derived from local configuration and omit URL credentials, query strings, and fragments. `integration.auto_register_mode` selects `full` projection or `mcp-only`. A newly created project records `auto_registered` for display in MCP and the UI.

## One-way project memory links

`Project.linked_projects` stores direct target UUIDs. Config validation checks that targets exist, are distinct and differ from the owning project. `directLinkedProjects()` resolves one hop in UUID order, so explicit mutual links and cycles require no graph traversal. Reverse relationships are computed for administration. Removing a binding preserves project identity and relations. Logical project deletion previews the affected relations and removes all incoming references in the same YAML publication that removes the project.

`AccessBoundary` resolves the caller's project and `allowed()` authorizes its direct scopes. Search adds a separate SQL branch for the virtual `linked` scope, applying project ownership, active core status and machine visibility before ranking and limiting. ID reads check locality and direct authorization before considering a linked row. The linked result allowlist excludes session and evidence metadata, machine identity, and revision or approval fields. Session reads, writes and candidate review use direct permissions. `memory_context` reports direct source identities and visible locality counts, and lists linked taxonomy separately from the caller's totals.

The renderer routes active core rows into project, group and direct linked destinations after scope and machine filtering. Linked sources contribute only their own project memories and carry per-entry read-only metadata. External portable files use `links/<slug>-<sha256-prefix>/` and machine files use `local/links/<slug>-<sha256-prefix>.md`. The prefix starts at 12 hexadecimal characters and extends for collisions. A linked source whose documents all fit in the index retains its source heading and read-only notice.

The binding fingerprint includes the four normalized `projection` settings, renderer version, scope digest, machine and active core revision. The scope digest covers authorization and source metadata separately from layout. Changes in layout rebuild available bindings and take effect when offline directories return. WorkspaceBundle exports portable content and preserves target projection settings during import.

## Data flow

| Layer | Storage and readers |
| --- | --- |
| L0 | Bounded project index with scope sections, inline core entries, document paths and a portable hint view for live injection |
| L1 | Confirmed core rows versioned through supersession. Portable entries aggregate by category or topic under `.memory/project/` and `.memory/groups/<slug>/`. Machine-local entries aggregate into `.memory/local/project.md` and `.memory/local/groups/<slug>.md`. |
| L2 | Episodic notes and a deterministic active summary per project and session (automatic summaries are machine-local) |
| L3 | Machine-scoped denoised session turns, provenance and source cursors |

The seven core categories are `overview`, `architecture`, `conventions`, `operations`, `contracts`, `pitfalls` and `preferences`. Procedures, commands, tools, scripts and environment setup belong to `operations`. A topic defaults to null and groups knowledge by a lasting domain, feature or subsystem. Tags carry individual keywords. Whole-label diagnostics return advisory `topic_warning` values on core writes, approvals and draft previews. An explicit null clears the topic and triggers normal search and projection reconciliation, including direct links.

`coreCategory()` requires an exact ID. `categoryIds` supplies the SQLite `CHECK` for core rows and the MCP search filter. SQL uses bound equality for category filters. Core creation defaults to `conventions` and revisions preserve the category when omitted. `GET` and `POST /api/memory-taxonomy` validate supplied categories. Topic diagnostics and FTS synonyms provide suggestions and search terms only. Episodic categories remain free-form. `POST /api/memories/:id/move-scope` requires an explicit core category when moving an episodic note outside project scope. The service rejects promotion of `session_summary` entries.

Core categories include `preferences` (workflows, response style, Git and collaboration habits). With `scopes.allow_global_read` enabled, active portable global core rows embed before project entries. Machine-local global rows for the current machine render in `.memory/local/project.md`. Group-only previews use the group scope. The global-read flag participates in the projection fingerprint.

A project with 1–6 visible core entries and no topology, links, topics or current-machine entries can render a compact `index.md` within 120 lines, 4000 UTF-8 bytes and the configured limits. The same layout covers compact, hybrid and split projects. The index uses one project heading, scope sections and content buckets. Global defaults precede project exceptions, groups, direct links and local files. Mixed documents retain one canonical path and separate global and project entries. The shared `ProjectionPlan` supplies disk publication, Web previews, search paths and draft predictions. A draft replaces its previous row before grouping. A group-only preview retains its own scope.

The default index budget is 200 lines and 12288 UTF-8 bytes. Candidate documents must contain at most three entries and render to at most 3072 bytes as independent Markdown. Either inline limit set to zero disables selective inlining. Metadata queries use SQLite BLOB sizes to screen candidates and batch-load their bodies by ID. The planner reserves navigation and source labels, then considers project and global documents, groups and linked projects. The strict priority order is preferences, conventions, operations, pitfalls, overview, architecture, contracts, then topics. Within each category, documents sort by rendered size and then path. Linked sources rotate. The final Markdown counts LF, CRLF and CR line breaks. Each document is either embedded whole or external. Local files and group membership documents remain external. Optional title hints use remaining space. If paths exceed the budget, the index signals omitted documents. Sync compares managed hashes even when the memory revision is stable.

Disk and Web indexes can show filtered short machine titles. Hook injection queries portable rows only, before grouping any own, group or direct linked entries. The metadata-only view shows scope and title hints and the index entry point. MCP-only injection directs users to MCP. The read-only path keeps the 300 ms deadline and checks the complete security wrapper against 120 lines and 5700 bytes. Core writes include bilingual category terms in search text, and FTS5 triggers update the index. `GET /api/projection-preview` serves the shared projection plan.

The renderer publishes `.memory/groups/<slug>/members.md` to each attached group and its standalone preview. The scope fingerprint includes group metadata and every member’s name, description, normalized repository identity, and sorted binding paths. Membership and metadata changes reconcile affected repositories through the managed-file journal. Member totals are separate from memory totals, and portable export omits the directory topology.

`memory_context` resolves the authorized project before reading its attached groups and their members. Member paths describe local bindings and confer no access to sibling project memories. MCP fences user-authored descriptions as reference data.

`candidate` is a status. Only explicit user text can trigger heuristic proposals; extraction heuristics may propose a candidate as machine-local based on path/host signals, and human review can override a new proposal's locality. A partial unique index enforces pending fingerprint uniqueness per locality/machine. Rejections retain their fingerprint and locality. `src/memory.ts` is shared by CLI, MCP and extraction.

`coreApproval()` uses `scopes.core_approval` to decide the status and approval attribution for MCP core saves and revisions. Linked and unlinked `memory_context` responses expose `policies.allow_global_read` and `policies.core_approval`. The strict `memory_update` schema accepts revision fields such as category and topic.

A write becomes a candidate whenever `needs_review` is true, `user_confirmed` is false or supplied confidence is below 0.7. Otherwise `agent` (default) activates the write, and `none` always requires review. `all` requires `user_confirmed: true` and an existing or empty topic. `preferences` also requires the `preferences` category on creation and on both sides of a revision. A topic exists when an active core row with that topic is visible in the target scope. Direct approval records `user_explicit` for confirmed writes and `agent_auto` otherwise. Heuristic proposals always enter review. Templates require human maintenance.

`src/memory.ts` exports transactional primitives `saveCoreInTx`, `updateMemoryInTx` and `archiveMemoryInTx` for batch and maintenance callers. They require a caller-owned SQLite transaction and reuse the normal validation, redaction, supersession, config-change and FTS paths instead of duplicating them.

MCP core writes that become active attempt a best-effort `sync(db)` so projections and project-mode `AGENTS.md` refresh immediately without failing committed writes on projection conflicts. MCP tool descriptions and shared instructions require agents to keep the user's original meaning concise and avoid embellishment, speculation, or unstated rules. A human CLI approval supersedes a prior core version in the same transaction; changing locality creates an independent row rather than mutating history. CLI and UI share `src/services.ts` for overview, candidates, backup and diagnostics. Workspace export uses `src/bundle/export.ts`. FTS5 external-content tables use stable integer primary keys and insert, update and delete triggers. Quoted query tokens, CJK bigrams and single-character tokens keep punctuation and operators out of query syntax.

## Background automation foundation

`config.yaml` validates `background_agent` (provider `auto | pi | claude | codex | opencode | gemini`, optional model, timeout 30–3600 seconds), `imports.default_directory` (empty or existing canonical absolute directory, excluding `/` and `GHOSTMEM_HOME`) and `maintenance` (interval 1–720 hours; `all` requires empty selections while `selected` requires at least one existing, unique project or group UUID). `updateConfig()` and `ghostmem config set/get` share these strict schemas, including atomic `maintenance` section updates.

The adapters in `src/agent/` use an isolated owner-only `agent-runs/<run-id>/` directory, allowlisted environment variables, private authentication files and `shell: false`. Each preflight uses a separate disposable directory and checks the version and whole help tokens for the requested mode. `src/automation/queue.ts` caches detection by mode and executable identity. Automatic selection follows pi, Claude, Codex, OpenCode and Gemini in order, skipping unsupported providers. Explicit providers never fall back.

| Mode | Supported providers | Tool policy |
| --- | --- | --- |
| `stdin` (bulk import) | pi, Claude, Codex, OpenCode, Gemini | Existing tool-free import configuration |
| `explore-readonly` (maintenance) | pi, Claude, OpenCode | Native file read, search and listing tools over a sealed `work/` snapshot with optional manual project lookup |
| `advisory-readonly` (proposal review) | pi (protected macOS only), Claude, OpenCode | Read-only tools in the authorized live repository, with private native history |

Exploration rejects Codex and Gemini before preflight and dispatch. Codex read-only mode does not establish a shell ban. Gemini's exclusive allowlist semantics remain unverified. Native tool settings do not establish an OS-level read boundary. The runner records the owner PID and creation time in a private `.owner.json` for each run and probe. It reclaims dead owners and unmarked directories older than 60 seconds without following symlinks.

The runner limits import stdout to 2 MiB and maintenance events to 32 MiB, with a 512 KiB final maintenance response. It retains only the last 64 KiB of stderr. Cancellation and timeout signal the process group with SIGTERM followed by SIGKILL after three seconds. Only final assistant text enters strict JSON validation. Maintenance returns `ghostmem.maintenance.v1` with a summary and numbered merge, update, archive or conflict operations. The backend validates references against exported files and rechecks frozen versions before saving proposals.

## Bulk document import

The daemon starts a separate worker thread for `ghostmem automation work`. The UI launches a detached `--once` worker when the daemon is absent. The executor uses the `automation-executor` lease in `meta` and a per-run owner, generation and expiry. A five-second heartbeat checks both leases and cancellation. After preflight and before spawning a model process, a fenced transaction increments the call count and marks the current batch as `dispatched` in `checkpoint_json`. A second fenced transaction commits proposals, coverage and the `completed` marker together. Recovery rechecks the import manifest before continuing after completed batches. A dispatched batch without a committed result fails the run with its batch number in `coverage.interrupted`. A new scan requires an explicit request.

The authenticated `/api/import/` routes manage machine-scoped sessions. A draft reserves a run ID. Scanning selects a preflighted provider and makes the run eligible for claim. Managed staging uses a session UUID, owner-only permissions, SHA-256 verified JSON chunks and seven-day expiry. Directory scans skip the canonical GhostMem state tree and report `ghostmem_state_dir`. A staging scan reads only its verified session folder. Document filtering, redaction and heading-aware splitting precede model calls. Each call covers up to eight chunks and 32,000 characters. A run stops at 16 calls or 120 proposals. Coverage, proposals and checkpoints commit together. Review checks session and proposal versions. The selected drafts enter one immediate transaction through `saveCoreInTx`, followed by one projection sync.

## Memory maintenance

The daemon's automation worker checks `src/automation/schedule.ts` independently of lease renewal and projection polling. Unchanged schedules with no due work use a read-only check. The daemon's inbox and projection connection uses a 50 ms SQLite lock budget and retries busy work on the next loop. A configuration hash change resets the next due time. Manual and scheduled requests share an immediate transaction that returns an active run or enqueues one with a fixed scope list. The existing executor handles both kinds of work, including cancellation and lease takeover.

`src/maintenance/scan.ts` freezes active visible targets, assigns run-wide numbers in scope, locality, tier, update time and ID order, and keeps the private mapping in `checkpoint_json`. Local exact matches produce merge proposals of two to eight targets and retain a representative for semantic comparison. Each target is checked for redaction and truncation. A truncated target blocks the entire merge. The saved keeper supplies the proposed body. When the proposal budget is exhausted, the next run resumes after the last keeper using `maintenance_cursors`. Coverage records the cursor and `localDeferred`. `src/maintenance/snapshot.ts` builds a redacted `INDEX.md` and `items/Mxxx.md` files for each group. Files use mode 0400 and directories use 0500 until cleanup. Each group gets at most one call. Limits are 1,000 memories and 8 MiB per group, 256 KiB per file and 32 MiB per run. Oversized groups skip semantic exploration. The run budget is 20 calls, 100 proposals and 60 minutes. Coverage records summaries, exclusions and group progress for scheduling and recovery.

Manual `POST /api/maintenance/run` accepts `inspectRepository` (default true). The scheduler records UI allow roots and fingerprints of unique authorized project directories in the run input. Scheduled runs omit lookup. `src/maintenance/repository.ts` shares canonical directory and state exclusion checks with advisory. It requires read and search access, deduplicates aliases and merges projection exclusions. The response reports `reused` and the selected run's `inspectRepository` authorization. `scan.ts` resolves bindings again per project group. Missing, changed or ambiguous bindings use the original snapshot prompt. After preparing the snapshot and provider configuration, the runner checks authorization before the dispatch transaction and again immediately before spawning the CLI. A late change aborts dispatch.

The runner keeps `runRoot/work` as cwd and uses `exploreRepository` independently of advisory sessions. Pi reads absolute paths. Claude requires all three external directory and settings flags. OpenCode denies external directories except the literal repository and descendants. Unsupported flags or glob paths fall back to snapshot-only review. Available macOS sandbox protection denies repository writes. The prompt limits targeted reads and excludes secrets and projections. Model providers may receive source snippets. Coverage records `repoInspected` when lookup was enabled. Agent output and local duplicate proposals share a persistence filter that normalizes repository paths, masks host paths and credentials, and preserves business routes. Review rejects redacted writable fields.

`src/maintenance/api.ts` exposes authenticated run history, scopes, pending counts, coverage and proposal filters by run and kind. The dashboard groups numbered operations by run. `src/maintenance/review.ts` checks the run's authorized scopes, current visibility, status and versions before applying changes. Only matching proposals from successfully completed groups supersede earlier suggestions. Unresolved conflicts survive when omitted. Safe batch approval requires one run, exclusive targets across all pending reviews and metadata-only changes. Episodic memories must have a null topic. Invalid topic operations are skipped and counted in coverage. Core changes use the normal history and archival paths before projection sync.

Run responses include `pendingCount`, `stalePendingCount` and `pendingDigest`. The digest is SHA-256 over the JSON array of pending [id, version] pairs ordered by ID and version. `POST /api/maintenance/runs/:id/ignore-all` checks `expectedRunVersion`, `expectedPendingCount` and `expectedPendingDigest` in one immediate transaction. Any mismatch returns 409. Success ignores every pending proposal, including stale or invisible targets, and finishes the run. Single and bulk ignores skip memory writes and projection sync. Project focus offers bulk ignore only for runs scoped exclusively to that project.

### Codebase advisory

```mermaid
flowchart LR
  Card[Maintenance proposal] --> API[advisory/api.ts]
  API --> Manager[manager.ts]
  Manager --> Context[context.ts and review.ts]
  Context --> DB[(Read-only proposal and memory queries)]
  Manager --> Runner[AgentRunner and agent/session.ts]
  Runner --> Repo[Bound repository]
  Runner --> Protocol[protocol.ts]
  Protocol --> Store[store.ts and private session files]
  API --> Draft[Prefill draft]
  Draft --> Human[Human confirmation]
  Human --> Resolve[Existing resolve transaction]
```

The UI owns one asynchronous worker with five waiting slots. Card polling pauses while hidden. The seven advisory routes share Host, Origin, authentication and CSRF checks. In local `--no-auth` mode the UI obtains a per-process CSRF token from `GET /api/auth/session` and sends it on writes. The five advisory POST routes require this token and accept at most 16 KiB per JSON body. Final `/resolve` requests carrying `advisoryRef` also require the token before source verification. Manual review retains its existing request policy. Context checks active proposal versions, scope, machine visibility, explicit bindings and canonical paths under allowed roots. The protocol validates `ghostmem.advisory.v1`, redacts text and checks evidence against real files. Status uses file size, modification time and inode. Evidence checks read each file once with a 16 MiB total budget. Prefill returns the validated fields and an advisory reference. Final confirmation rechecks the reference, binding, versions and SHA-256 fingerprints before the review transaction. Advisory jobs leave SQLite and pending digests untouched.

`agent-sessions/advisory/<sessionKey>/` uses a hash of run ID, binding ID, provider and model. A shared `manifest.json` records generation, up to 12 turns, native identity, effective model and job state. When the configured model is blank, the runner resolves the CLI default and verifies the actual model against native history. A changed default selects a different session. An unverifiable model permits a report only, with no native reuse. Each `proposals/<proposalId>.json` contains the latest report and history. Private directories use 0700 and atomic files use 0600. Process and file locks serialize updates. Reset advances the generation and clears all reports and native history. Collection handles interrupted jobs, ended runs, invalid bindings, 24 hours idle, seven days maximum age and a 256 MiB total budget.

Each turn has its own `agent-runs/<turnId>/` for temporary credentials, configuration and prompts. The runner validates every matching Pi or Claude JSONL record and rejects credential keys. OpenCode 2.6.7 requires user_version 0 and restricts populated tables to the verified allowlist before taking a consistent database snapshot. Native history may contain source code read by the agent. On macOS the runner denies repository writes through sandbox-exec, including temporary project settings locks and Pi command migrations. Pi advisory requires executable `/usr/bin/sandbox-exec` on macOS. Linux and hosts without this protection return `unsafe_provider` for explicit Pi advisory and skip Pi in auto selection. Pi import and snapshot exploration remain available. Independent capability probes recheck private directory ancestry before cleanup. The worker publishes staged history and reports under the session lock and retries transient contention. Full backups select the memory database, config, machine file and backup manifest explicitly. The session and run directories stay outside backups.

## Shared public templates

`config.yaml` carries a template inventory (`templates`) plus references from global scopes, each group, and each project. Template memories are L1 `core` rows with `scope_type = 'template'` and a `template_identities` lifecycle row; they keep the orthogonal portable/machine locality and are readable through references but not writable through ordinary project MCP sessions. `src/templates.ts` defines the four built-in Chinese presets (`frontend`, `backend`, `api-design`, `engineering-basics`), while `src/projects.ts` owns config-hash-checked template create/edit/delete and reference attach/detach. Effective template IDs are resolved live from global, group, and project references. Projection embeds the entries in the referencing scope’s documents by category and topic, with group references taking precedence over project and global references. Edits update projections, `inject`, MCP search/read, and exports. Renaming updates the source label. Deletion detaches references and removes their entries through the normal reconciler.

## Capture and extraction

`dist/hook-entry.js` reads configuration and emits whitelisted UUIDv7 envelope files. The worker validates the original project and the client's transcript directory before reading. Manual ingestion is an explicit path grant. `src/worker/transcript.ts` checks identity, block hashes and a trailing anchor, holds incomplete JSONL lines and distinguishes append from rewrite. It handles snapshots and Markdown separately. Parsing, denoising and extraction are outside database write locks. A cursor conflict discards the parse and reloads the current cursor. Unchanged input produces no new extraction revision.

The ingest transaction commits turns, cursor, envelope receipt and follow-up jobs before moving an envelope. Delayed jobs have separate trigger and round keys. An active extraction job tracks desired, claimed and processed revisions. An expired worker cannot commit after losing its generation. Job output and completion share a write transaction. A later revision sends the job back to pending. Both the daemon and `flush` use `WorkerRunner`.

## Filesystem recovery

The only nested lock order is the coordination database followed by short memory database transactions. Memory uses WAL, foreign keys and `synchronous=NORMAL`. Coordination uses a rollback journal and a single daemon lease. The PID file is diagnostic. A stop request marks the lease and never kills a PID read from disk.

Layout changes publish external replacements before the index, then retire obsolete files and publish the manifest after successful checks. Access revocations remove obsolete managed content first. A blocked replacement preserves the previous layout during ordinary reconciliation. Projection targets include binding identity, directory and mode, scope membership, group metadata, renderer version and active core revision. History retains the old location during `pending_cleanup`. Reconciliation computes the latest target and checks on-disk hashes against persisted intent. Completed disk operations are accounted for before removing revoked files. Superseded writes are discarded. A missing delete target is complete. A conflict preserves user bytes. New files use exclusive hard links from staged siblings. Replacements use a hash check and atomic rename. SQLite identifies ownership. The Markdown tree and manifest grant no authority.

The Git publisher checks registered worktrees before adding root-anchored exclude rules, unions rules per common Git directory, checks user paths and reports inaccessible siblings. Unknown `.ignore` and `.rgignore` files remain user-owned. `git status` and `check-ignore` provide independent checks. Physical reconciliation after manual edits requires a daemon tick or `sync`. `inject` bypasses disk projections and re-renders under the latest authorized scope.

## Local Web Dashboard (`ghostmem ui`)

`src/ui.ts` serves `src/ui/assets/` from an independent process; it is not a daemon subcommand and its lifecycle is independent from `ghostmem daemon`. It binds `127.0.0.1` by default; the explicit `--host 0.0.0.0` option is an opt-in for trusted LANs that prints a warning and accepts Host headers for `localhost` and the machine's LAN IPs only. The startup URL carries a random one-time bootstrap token in a URL fragment (valid 120 seconds); the frontend strips it via `history.replaceState` and exchanges it once at `POST /api/auth/bootstrap` for an `HttpOnly; SameSite=Strict` cookie plus session proof and CSRF tokens held only in page memory. Authenticated business endpoints require the cookie and `X-GhostMem-Session`; mutations additionally require `X-GhostMem-CSRF`, exact `Origin` and `application/json`. The server checks that exactly one `Host` header is in the allowed exact host set, caps bodies at 1 MiB, sends strict CSP with no-store/nosniff/no-referrer headers, exposes no CORS wildcard, and the frontend renders with DOM text APIs without `innerHTML`. The sidebar and breadcrumbs group navigation as 概览 / 记忆中心 (记忆库, 搜索测试, 待审核, 公共模板, 对话归档) / 工作区 (项目目录, 项目分组) / 系统 (Agent 接入, 系统设置). System Settings exposes the `MCP 核心记忆审核策略` policy selector, and memory details label `approved_by` values (`人工审核`, `对话明确确认`, `AI 自主写入`). `GET /api/memories` accepts optional `origin=manual` (`source = 'manual'`) or `origin=auto` (`source IN ('mcp','heuristic')`), returning `400 Invalid origin filter` for unknown values; the 记忆库 UI exposes this as the top-level 全部 / 手动设置 / 程序添加 switch and shows source badges in rows and drawer metadata. Mutating UI operations reuse the same config/memory/group/template services and optimistic `expectedConfigHash` / `expectedVersion` / `expectedMachineHash` checks as the CLI, including projection-conflict reporting. Refreshing the page loses the in-memory session proof; restarting the UI issues a new launch token and invalidates existing sessions.

The project detail's 项目引用 tab uses `GET /api/projects` for configured projects, directional relationships and counts. It can add selected edges atomically through `POST /api/projects/:id/links`, and remove them through `DELETE /api/projects/:id/links/:targetId`. Both actions require the expected config hash. Search Test can filter the `linked` scope and individual linked sources. Linked search and projection previews show read-only content and omit memory management actions.

`ghostmem ui start` launches a detached `ui start --foreground` process and waits for verified readiness. Managed instances atomically publish their UUID, PID, effective settings, URLs, and start time in `$GHOSTMEM_HOME/ui.json`. Status and stop verify the PID and UUID using unauthenticated `GET /api/health` over IPv4 loopback. The endpoint uses exact Host validation, serves only the identity response, and sets `Cache-Control: no-store`. A managed UI that binds to a specific interface without IPv4 loopback serves the health endpoint separately on loopback. The one-time launch URL travels through startup IPC. The state file and `ui.log` have mode `0600` and contain only token-free URLs.

`ghostmem ui status` discards stale state. `ghostmem ui stop` signals a verified instance and waits for graceful shutdown. Cleanup compares instance ownership before removing the state file. `ghostmem ui restart` reuses the active bind host, resolved port, authentication setting, and allowed roots. Explicit CLI options override those values. Bare `ghostmem ui` keeps its independent foreground lifecycle.

## Agent client integrations

`src/init.ts` registers MCP for ten clients (Claude Code, Gemini CLI, Codex CLI, OpenCode, Pi, ZCode, Antigravity, Cursor, VS Code, and Claude Desktop) and Hooks for the first three. OpenCode uses `mcp.<name>` with a local command array, Pi uses `mcpServers.<name>`, ZCode uses nested `mcp.servers.<name>` (`stdio`) and `~/.zcode/AGENTS.md`, and VS Code uses `servers.<name>`. JSON and TOML edits preserve user-managed entries. The Agent Access screen applies the selected instruction mode when connecting a client. `hooks.enabled` and `hooks.agents.<id>` control Hook runtime separately from MCP registration.

`integration.instruction_mode` defaults to `global`. CLI setup accepts `ghostmem init --instructions global` or `ghostmem init --instructions project`. Global mode writes the managed guide to connected clients’ global instruction files, with one block shared by Gemini CLI and Antigravity. A single English/Chinese source in `src/client-instructions.ts` generates instruction snippets, project/global blocks and MCP initialization guidance: agents read local `.memory/` files first, never edit them directly, use MCP for saves/revisions and leave archival/deletion to the user. The guide distinguishes durable core knowledge from temporary episodic notes. It directs agents to `memory_search` when local results are insufficient and explicitly selects the transcript layer for past conversations. Memories provide procedural context within the current task and authorization. In `project` mode, `sync(db)` reconciles the managed `AGENTS.md` block after projection for each accessible linked binding with projection enabled. The block adds only project and group identities to the six shared instructions. Identical bytes skip writes. New files use an independent `.git/info/exclude` block after checking sibling worktrees.

The MCP `initialize` response also points clients at `.memory/index.md` and the memory tools. `POST /api/clients/mode` and CLI config changes share `setInstructionMode`, which plans the YAML and instruction file edits together under the coordination lock. `src/client-backups.ts` saves original bytes, permissions, and file presence under `client-backups/`. Rollback verifies target paths against the current whitelist, rejects symlinks, and uses atomic file replacement.

## Backup, Export and Portability

`ghostmem backup` writes a full same-machine backup with an online `memory.db` snapshot (`VACUUM INTO`), `config.yaml`, `machine.json` and `manifest.json` (`backup_kind: full`, `version: 1`). Pending inbox events stay outside the snapshot.

### Portable workspace bundles

`config.yaml` defines the workspace ID and name, both defaulting to `default`. `WorkspaceBundle v1` uses `bundle_version: 1` and a strict schema. It carries logical projects, groups, templates, references and active portable notes and rules. Each project requires a `linked_projects` array, including an empty array for a project without links. The bundle excludes bindings, machine IDs, machine-local rows, automatic summaries and transcripts. Validation checks core categories, detectable credentials and local paths. Topic warnings preserve the supplied values.

`ghostmem export --all` writes to stdout or a new file. `GET /api/export?scope=workspace` serves `ghostmem-workspace-v1.json` through `Content-Disposition`. Both use `serializeWorkspace()` and enforce a 16 MiB UTF-8 limit. CLI import accepts up to 16 MiB. Web import has a 1 MiB request limit.

Planning is read-only and matches workspace IDs, entity UUIDs, canonical Git remotes, and memory contents and metadata. After mapping all project identities, it remaps both ends of each `linked_projects` edge and merges new relationships. The plan reports each new link, whether its endpoints already exist locally, and the active portable and current-machine core memories it would expose. Creating edges requires explicit `allowProjectLinks` consent. The impact hash includes visible existing memory IDs and versions, and the plan hash binds the impact to the consent. Web import requires both the configuration hash and the preview plan hash.

Apply holds the coordination lock, re-plans inside a SQLite write transaction, and commits memory changes together with `pending_workspace_import`. It atomically publishes the prepared YAML, verifies the hash, clears the marker, and then reconciles projections. A normal open finishes a pending publication when the current YAML matches either recorded hash. A divergent file blocks recovery. Hook injection and memory writers fail closed while publication is pending.

## Verification

| Module | Coverage |
| --- | --- |
| `test/system.test.ts` | Workspace configuration, authorization and CLI behavior |
| `test/projection.test.ts` | Managed files, Git exclusions and recovery |
| `test/worker.test.ts` | Transcript parsing, cursors and job processing |
| `test/memory.test.ts` | Memory lifecycle, search and review |
| `test/clients.test.ts` | Client installation and configuration fixtures |
| `test/database-schema.test.ts` | Schema initialization, version checks and read-only injection |
| `test/machine-isolation.test.ts` | Locality, extraction, backup and projection isolation |
| `test/ui-api.test.ts` | Authentication, origin filters and concurrent edits |
| `test/ui-service.test.ts` | Dashboard lifecycle, ownership and health checks |
| `test/group-agents.test.ts` | Grouped projects, per-agent hooks and injection isolation |
| `test/client-adapters.test.ts` | MCP setup and removal for nine clients |
| `test/template-integration.test.ts` | Template references, projection and MCP integration |
| `test/project-links.test.ts` | One-hop access, projection cleanup and import consent |
| `test/taxonomy-aggregation.test.ts` | Category and topic documents, template deduplication and previews |
| `test/taxonomy-operations.test.ts` | Core category validation, operations and topic suggestions |
| `test/projection-inline.test.ts` | Scope layout, document placement, budgets, portable injection and managed index refresh |
| `test/preference-instructions.test.ts` | Preference ordering, bilingual instruction source, modes and rollback |
| `test/agent-runner.test.ts` | Five CLI adapters, isolation, selection, strict contracts, limits and cancellation |
| `test/import-service.test.ts` | Staging, scan budgets, leases, recovery, atomic review and machine isolation |
| `test/import-ui-api.test.ts` | Authenticated import routes, upload, settings and detached execution |
| `test/advisory-native.mjs` | Isolated native CLI checks with a loopback model, canary recall, project configuration traps and repository integrity |
| `test/agent-session-advisory.test.ts` | Advisory preflight, native restoration, credential isolation and repository integrity |
| `test/maintenance-advisory.test.ts` | Shared sessions, authorization, evidence, zero SQLite writes, cancellation and prefill |
| `test/maintenance-advisory.playwright.mjs` | Disposable desktop and mobile UI checks with fixture agents, history, manual confirmation and reset |
| `test/maintenance-repo-native.mjs` | Isolated Pi, OpenCode and Claude CLI checks with a local model, real file reads and repository integrity checks |
| `test/maintenance-repo-lookup.test.ts` | Manual authorization, binding changes, CLI fallback, snapshot cwd, source-based revisions and redacted fields |
| `test/maintenance-snapshot.test.ts` | Numbering, redaction, sealed directories, UTF-8 truncation, group budgets and distant comparisons |
| `test/maintenance-proposals.test.ts` | Scope visibility, duplicate detection, multi-target merges, full edits, ignore-all and projection |
| `test/maintenance-schedule.test.ts` | Scheduling, daemon leases, cancellation, checkpoint recovery and API guards |
| `test/core-approval.test.ts` | MCP saves and revisions, review triggers and policy validation |
| `test/workspace-bundle.test.ts` | Bundle privacy, validation, import planning and recovery |
| `test/integration-matrix.test.ts` | Client and workspace integration |
| `test/project-registration.test.ts` | Automatic Git registration and repository identity |
| `test/group-topology.test.ts` | Membership, project descriptions and group projections |
| `scripts/verify-opencode-workspace.mjs` | Isolated two-project round trip, OpenCode MCP connections and optional local-model tool checks |
| `ghost_mem_e2e_test` | External package installation, seven-category aggregation, workspace transfer and dashboard workflows |

Fault checkpoints are active only under `NODE_ENV=test`. Tests use disposable directories, real Git repositories, SQLite databases, independent Node processes, explicit pause/resume signals and process termination. The installation test packs the same ESM entrypoints consumed by users.
