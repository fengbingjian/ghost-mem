# GhostMem architecture

`package.json` supplies the product version (`0.1.0`) through `src/version.ts` for the CLI, MCP and Web services. The dashboard reads it from the authentication or `/api/session` response. Storage, rendering, bundles and backup manifests each have an independent format version.

## Ownership and authorization

`config.yaml` defines active projects, bindings, memberships and policy. It is loaded and validated for each request. CLI writers serialize through `coordination.db`, patch the YAML document, verify its meaning and compare the previous hash before replacing the file. A syntax or schema error blocks sensitive operations. The daemon observes edits and never rewrites configuration.

`memory.db` owns historical identities, memories, transcripts, jobs, managed files and publication state. History preserves attribution, drives cleanup, and suppresses automatic re-registration after unlink. Unlinking records removal under the config coordination lock and retains the project UUID. Access is granted from the active configuration. A same-name replacement group has a distinct UUID.

SQLite schema 1 tracks locality (`portable` or `machine`) across memory layers, transcript sources, jobs and rejected fingerprints. It stores template identities and optional topics for aggregation. The server-assigned `machine.json` identity (`machine_id`, editable `label`, owner-only permissions) is registered in `machine_identities`; clients cannot supply their own machine ID in normal operation (`GHOSTMEM_MACHINE_ID` is a test isolation override). Visibility is always `locality = 'portable' OR (locality = 'machine' AND machine_id = <resolved machine>)`; sessions are always machine-scoped and automatic `session_summary` memories are always machine-local.

`src/schema.ts` initializes an empty database with `PRAGMA user_version = 1` and `meta.renderer_version = 1`. `checkVersions()` in `src/db.ts` requires both values on open and during read-only import planning. A database with `user_version = 0` and existing application tables is rejected. CLI and MCP report errors for missing, corrupt or unsupported versions. Read-only `inject` silently skips an unusable database. Import previews can plan against an empty workspace when the database is absent.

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
| L0 | Bounded project index with inline core entries or a document map, plus a summary view for live injection |
| L1 | Confirmed core rows versioned through supersession. Portable entries aggregate by category or topic under `.memory/project/` and `.memory/groups/<slug>/`. Machine-local entries aggregate into `.memory/local/project.md` and `.memory/local/groups/<slug>.md`. |
| L2 | Episodic notes and a deterministic active summary per project and session (automatic summaries are machine-local) |
| L3 | Machine-scoped denoised session turns, provenance and source cursors |

The seven core categories are `overview`, `architecture`, `conventions`, `operations`, `contracts`, `pitfalls` and `preferences`. Procedures, commands, tools, scripts and environment setup belong to `operations`. A topic defaults to null and groups knowledge by a lasting domain, feature or subsystem. Tags carry individual keywords. Whole-label diagnostics return advisory `topic_warning` values on core writes, approvals and draft previews. An explicit null clears the topic and triggers normal search and projection reconciliation, including direct links.

`coreCategory()` requires an exact ID. `categoryIds` supplies the SQLite `CHECK` for core rows and the MCP search filter. SQL uses bound equality for category filters. Core creation defaults to `conventions` and revisions preserve the category when omitted. `GET` and `POST /api/memory-taxonomy` validate supplied categories. Topic diagnostics and FTS synonyms provide suggestions and search terms only. Episodic categories remain free-form. `POST /api/memories/:id/move-scope` requires an explicit core category when moving an episodic note outside project scope. The service rejects promotion of `session_summary` entries.

Core categories include `preferences` (workflows, response style, Git and collaboration habits). With `scopes.allow_global_read` enabled, active portable global core rows embed after project entries. Machine-local global rows for the current machine render in `.memory/local/project.md`. Group-only previews use the group scope. The global-read flag participates in the projection fingerprint.

A project with 1–6 visible core entries and no topology, links, topics or current-machine entries can render a compact `index.md` within 120 lines, 4000 UTF-8 bytes and the configured limits. Other projects use a knowledge map. The shared `ProjectionPlan` supplies disk publication, Web previews, search paths and draft predictions. A draft replaces its previous row before grouping. A group-only preview retains its own scope.

The default index budget is 200 lines and 12288 UTF-8 bytes. Candidate documents must contain at most three entries and render to at most 3072 bytes as independent Markdown. Either inline limit set to zero disables selective inlining. Metadata queries use SQLite BLOB sizes to screen candidates and batch-load their bodies by ID. The planner reserves navigation and source labels, then considers preferences, other project documents, groups and linked projects. Smaller documents come first within each tier and linked sources rotate. The final Markdown counts LF, CRLF and CR line breaks. Each document is either embedded whole or external. Local files and group membership documents remain external. The summary excludes embedded entries. Optional hints use remaining space.

Disk and Web indexes can show filtered short machine titles. Hook injection uses a separate metadata-only view with portable hints, source counts and the index entry point. MCP-only injection directs users to MCP. The read-only path keeps the 300 ms deadline and checks the complete security wrapper against 120 lines and 5700 bytes. Core writes include bilingual category terms in search text, and FTS5 triggers update the index. `GET /api/projection-preview` serves the shared projection plan.

The renderer publishes `.memory/groups/<slug>/members.md` to each attached group and its standalone preview. The scope fingerprint includes group metadata and every member’s name, description, normalized repository identity, and sorted binding paths. Membership and metadata changes reconcile affected repositories through the managed-file journal. Member totals are separate from memory totals, and portable export omits the directory topology.

`memory_context` resolves the authorized project before reading its attached groups and their members. Member paths describe local bindings and confer no access to sibling project memories. MCP fences user-authored descriptions as reference data.

`candidate` is a status. Only explicit user text can trigger heuristic proposals; extraction heuristics may propose a candidate as machine-local based on path/host signals, and human review can override a new proposal's locality. A partial unique index enforces pending fingerprint uniqueness per locality/machine. Rejections retain their fingerprint and locality. `src/memory.ts` is shared by CLI, MCP and extraction.

`coreApproval()` uses `scopes.core_approval` to decide the status and approval attribution for MCP core saves and revisions. Linked and unlinked `memory_context` responses expose `policies.allow_global_read` and `policies.core_approval`. The strict `memory_update` schema accepts revision fields such as category and topic.

A write becomes a candidate whenever `needs_review` is true, `user_confirmed` is false or supplied confidence is below 0.7. Otherwise `agent` (default) activates the write, and `none` always requires review. `all` requires `user_confirmed: true` and an existing or empty topic. `preferences` also requires the `preferences` category on creation and on both sides of a revision. A topic exists when an active core row with that topic is visible in the target scope. Direct approval records `user_explicit` for confirmed writes and `agent_auto` otherwise. Heuristic proposals always enter review. Templates require human maintenance.

MCP core writes that become active attempt a best-effort `sync(db)` so projections and project-mode `AGENTS.md` refresh immediately without failing committed writes on projection conflicts. MCP tool descriptions and shared instructions require agents to keep the user's original meaning concise and avoid embellishment, speculation, or unstated rules. A human CLI approval supersedes a prior core version in the same transaction; changing locality creates an independent row rather than mutating history. CLI and UI share `src/services.ts` for overview, candidates, backup and diagnostics. Workspace export uses `src/bundle/export.ts`. FTS5 external-content tables use stable integer primary keys and insert, update and delete triggers. Quoted query tokens, CJK bigrams and single-character tokens keep punctuation and operators out of query syntax.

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

`src/init.ts` registers MCP for nine clients (Claude Code, Gemini CLI, Codex CLI, OpenCode, Pi, Antigravity, Cursor, VS Code, and Claude Desktop) and Hooks for the first three. OpenCode uses `mcp.<name>` with a local command array, Pi uses `mcpServers.<name>`, and VS Code uses `servers.<name>`. JSON and TOML edits preserve user-managed entries. The Agent Access screen applies the selected instruction mode when connecting a client. `hooks.enabled` and `hooks.agents.<id>` control Hook runtime separately from MCP registration.

`integration.instruction_mode` defaults to `global`. CLI setup accepts `ghostmem init --instructions global` or `ghostmem init --instructions project`. Global mode writes the managed guide to connected clients’ global instruction files, with one block shared by Gemini CLI and Antigravity. The guide and MCP initialization instructions explain how to use GhostMem and direct agents to read the index and follow its document references as needed. The index carries project knowledge. In `project` mode, `sync(db)` reconciles the managed `AGENTS.md` block after projection for each accessible linked binding with projection enabled. The block includes at most six active portable core preference summaries ordered by project, allowed global, then attached group. Identical bytes skip writes. New files use an independent `.git/info/exclude` block after checking sibling worktrees.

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
| `test/projection-inline.test.ts` | Compact indexes, document placement and budgets |
| `test/preference-instructions.test.ts` | Preference ordering, instruction modes and rollback |
| `test/core-approval.test.ts` | MCP saves and revisions, review triggers and policy validation |
| `test/workspace-bundle.test.ts` | Bundle privacy, validation, import planning and recovery |
| `test/integration-matrix.test.ts` | Client and workspace integration |
| `test/project-registration.test.ts` | Automatic Git registration and repository identity |
| `test/group-topology.test.ts` | Membership, project descriptions and group projections |
| `scripts/verify-opencode-workspace.mjs` | Isolated two-project round trip, OpenCode MCP connections and optional local-model tool checks |
| `ghost_mem_e2e_test` | External package installation, seven-category aggregation, workspace transfer and dashboard workflows |

Fault checkpoints are active only under `NODE_ENV=test`. Tests use disposable directories, real Git repositories, SQLite databases, independent Node processes, explicit pause/resume signals and process termination. The installation test packs the same ESM entrypoints consumed by users.
