# GhostMem

**English** | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/fengbingjian/ghost-mem/actions/workflows/ci.yml/badge.svg)](https://github.com/fengbingjian/ghost-mem/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >=24](https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen.svg)](https://nodejs.org/)

Git-zero-intrusion, cross-project layered memory for coding agents. GhostMem stores confirmed project rules, searchable session summaries, and redacted conversation transcripts in local SQLite (WAL + FTS5). Agents can read projected read-only Markdown inside your repository or query six MCP tools, while humans can review candidates in the CLI or Web dashboard.

## Features

- **Layered Memory (L0–L3)**:
  - **L0**: Compact navigation index (`.memory/index.md`)
  - **L1 (`core`)**: Confirmed long-term rules, architecture constraints, and contracts projected into `.memory/project/` and `.memory/groups/<slug>/`
  - **L2 (`episodic`)**: Deterministic session summaries and tactical debugging notes searchable via MCP
  - **L3 (`transcript`)**: Incrementally archived, denoised, secret-redacted conversation logs
- **Project + Group Scopes**: Keep project memory isolated while sharing cross-repo contracts, glossaries, and pitfalls via Groups. Nested Git repositories and submodules stay isolated by default; worktrees are handled natively.
- **Git Zero-Intrusion**: Uses repo-local `.git/info/exclude` (root-anchored, worktree-safe) and optional `.ignore` / `.rgignore` so `git status` stays clean and pre-existing user files are never overwritten or hidden.
- **Shared Public Templates**: Reusable L1 memory packs referenced live by global, group, or project scopes (`ghostmem template ...`, `ghostmem add --template`). Four built-in Chinese presets (frontend, backend, API design, engineering basics) embed in the referencing scope’s category and topic documents. Edits update projections, injection and MCP.
- **11 clients**. GhostMem provides six stdio MCP tools with project-scoped access. Supported startup hooks and plugins supply core memory bodies. Claude Code, Gemini CLI and Codex CLI also support lightweight transcript capture.
- **Zero-Daemon Resilient**: Optional lightweight background daemon (`ghostmem daemon`), while CLI, MCP, hooks, and manual `ghostmem flush` work completely without the daemon.
- **Portable + Machine-Local Memory**: Every memory combines a scope with an orthogonal `portable` or `machine` locality; a hardened standalone local dashboard (`ghostmem ui`) groups navigation into Overview, Memory Center (Memories, Search Test, Review, Public Templates, Sessions), Workspace (Projects, Groups), and System (Agent Access, Settings).

## Installation & Quick Start

Requirements: **macOS or Linux**, **Node.js >= 24.0.0**, **npm**, and **Git** (with worktree support).

### Direct Install (No Build Required)

Recommended global install from npm:

```sh
npm install -g ghostmem
```

Temporary trial without installing:

```sh
npx -y ghostmem --help
npx -y ghostmem mcp
```

> For Hook setups, prefer the global `npm install -g ghostmem` installation so the registered absolute executable path stays stable and startup stays fast.

Install directly from a GitHub Release tarball (no clone or build needed):

```sh
npm install -g https://github.com/fengbingjian/ghost-mem/releases/latest/download/ghostmem-latest.tgz
```

### From Source (Contributors or Unreleased Changes)

```sh
git clone https://github.com/fengbingjian/ghost-mem.git
cd ghost-mem
npm ci && npm run build
npm install -g .
```

> For an isolated trial, set `GHOSTMEM_HOME` to an empty private directory before running commands.

```sh
cd /path/to/project
ghostmem doctor
ghostmem link --project payments
ghostmem add --title 'Amounts' --content 'Store amounts in integer cents.'
ghostmem search cents
ghostmem inject
ghostmem review
```

### Automatic Git repository registration

Once a coding agent is connected, its first GhostMem MCP call from a new Git checkout registers the Git root, including when the agent launches from a subdirectory. The default `full` mode projects `.memory/` with repository-local Git exclusions. `mcp-only` keeps the checkout untouched. Change the default in **系统 > 系统设置** or with `ghostmem config set integration.auto_register_mode mcp-only`. Disable automatic registration with `ghostmem config set integration.auto_register false`.

Registration uses the MCP connection’s launch directory, explicit `--cwd` / `GHOSTMEM_CWD`, or advertised roots. Empty roots revoke access when roots are the connection’s source of authority. `ghostmem unlink` suppresses automatic registration for that directory until you link it again. Linked worktrees and checkouts with the same normalized `origin` can share a project UUID. The stored identity uses the lowercase host and repository path (for example, `github.com/org/repo`) and omits URL credentials.

### Git Modes & Projection Safety

`link` defaults to `full`. Use `--mode mcp-only` to leave the repository completely untouched.

- **`full`**: Projects read-only Markdown into `.memory/`, writes root-anchored rules into local `info/exclude`, and—when safe—creates a GhostMem-owned `.ignore` (or ripgrep-only `.rgignore`) so search tools can index `.memory/`.
- **`projection-only`**: Projects `.memory/` and updates local `info/exclude`, skipping the search override file.
- **`mcp-only`**: Writes zero files into the repository; use MCP for memory access.

### Index Model & Projection Structure

GhostMem's index has one entry point per project, `.memory/index.md`, backed by per-scope documents under `.memory/`. SQLite stays the source of truth; projected files are read-only and accompanied by `.memory/.manifest.json` (`version: 1`, `binding_id`, and file hashes) for ownership checks and reconciliation.

```text
.memory/
├── index.md                         # L0: scope sections with inline entries and document paths
├── global/
│   ├── <category>.md
│   └── topics/<topic-slug>.md
├── project/
│   ├── preferences.md               # one file per category
│   ├── overview.md | architecture.md | conventions.md | operations.md | contracts.md | pitfalls.md
│   └── topics/<topic-slug>.md       # domain topic documents
├── groups/<group-slug>/
│   ├── members.md                   # group members, responsibilities, repo identities, local bindings
│   ├── <category>.md
│   └── topics/<topic-slug>.md
├── links/<name>-<hash>/             # one-way read-only linked source
│   ├── <category>.md
│   └── topics/<topic-slug>.md
├── local/
│   ├── global.md                    # current-machine global memories
│   ├── project.md                   # current-machine project memories
│   ├── groups/<group-slug>.md
│   └── links/<name>-<hash>.md
└── .manifest.json
```

Only non-empty documents are written; `members.md` is generated for every attached group. Topic and linked-directory slugs are lowercase ASCII; non-ASCII, colliding, or reserved topic names fall back to `topic-<hash>`, and linked directories use the normalized project name plus a hash prefix. Machine-local rows never merge into portable documents. Linked directories carry only one hop of the source project's own active portable core memories—no groups, templates, sessions, or transitive links.

**Routing.** Each active core memory has one scope and one locality. Own-project entries route to `project/`, group-scope entries to `groups/<slug>/`; portable entries without a topic go to `<scope>/<category>.md`, and those with one go to `<scope>/topics/<slug>.md`. Machine-local entries aggregate into the single `local/` file for their scope and are grouped by category or topic inside that file. Referenced public templates embed into the referencing scope's documents (group references take precedence over project references; global templates apply only when `scopes.allow_global_read` is enabled). Global portable entries and globally referenced templates use `global/` when external. Current-machine global entries go to `local/global.md`. Linked entries carry read-only markers and source metadata.

**Index modes.** Projection selects one of three layouts for `index.md`:

- **compact** — 1–6 visible core memories with no topics, groups, links or current-machine entries can fit entirely in `index.md` within 120 lines, 4000 UTF-8 bytes and the configured limits. A project with no memories or other scopes starts with its name.
- **hybrid** — With selective inlining enabled, complete global documents get first use of the index budget. GhostMem then considers project, group and linked documents within the per-document limits. Linked sources take turns. Within each scope, the strict order is preferences, conventions, operations, pitfalls, overview, architecture, contracts, then topics. Within the same category, smaller documents come first, with ties resolved by path.
- **split** — External files hold all entries when no document fits or either selective inline limit is zero. Local files and `members.md` always stay external.

The index shows global defaults, current project, groups, direct read-only links and local files in that order. Project exceptions take precedence. The project name uses a level-one heading, scopes use level two and content buckets use level three. Short entries use bold titles in a list. Longer entries retain their Markdown under bold titles. Global and project entries have separate documents and independent inline decisions.

Search, previews and draft predictions use the same plan. The canonical path for an embedded entry is `index.md`. External rows show a path, a readable label and up to five title hints per scope as space permits. The limits are `projection.index_max_lines` (40–500, default 200) and `projection.index_max_bytes` (2048–32768, default 12288). GhostMem reserves paths before keywords and signals omitted documents. Workspace bundles preserve the receiving machine's policy.

`ghostmem inject` reads active portable core entries from the database. Startup injection selects current project preferences and conventions first, then authorized global defaults, groups and templates. Entries fit as whole bodies. The startup message points to the index or `memory_search` only when portable entries are omitted. Direct links provide navigation only. Automatic injection skips `mcp-only` bindings. Manual injection shows an MCP notice there. The read-only lookup has a 300 ms budget and the fenced output fits within 120 lines and 5700 bytes.

Claude Code also recalls up to two project rules and two procedures on `UserPromptSubmit`. Run `ghostmem init --agents claude` again to register this hook on existing installs. It reads the prompt locally, looks up active portable core entries in the current project and skips oversized entries. It skips `mcp-only` bindings and respects the existing hook switches. Use MCP for missing details or past conversations.

Tracked paths, pre-existing unknown files, symlinks, and conflicts in sibling worktrees never get clobbered—they force a safer mode or block publication. Check `stderr` and `ghostmem status`. Never edit projected Markdown directly; modified files are preserved and block reconciliation until moved aside before running `ghostmem sync`.

### Multi-Project Group Sharing & Worktrees

```sh
ghostmem group create platform --description 'The web and mobile clients share the payments API.'
ghostmem project edit payments --description 'Owns checkout, settlement, and payment webhooks.'
ghostmem group add platform --project payments
ghostmem add --group platform --title 'API' --content 'Keep v1 compatible.'
ghostmem link /path/to/another-worktree --project payments
ghostmem group remove platform --project payments
ghostmem unlink /path/to/another-worktree
```

Projects and groups have immutable UUIDv7 identities. Re-linking a previously unlinked directory with `--project NAME_OR_ID` preserves its memory and session history. Use `group rename OLD NEW`, `group list`, or `group delete NAME`. Recreating a deleted group with the same name mints a fresh UUID and never inherits old memories. Nested Git repositories require separate authorization. A worktree of a linked repository can receive its own projection after automatic registration or `ghostmem link`.

Each group's `.memory/groups/<slug>/members.md` opens its section in the index and file preview. It shows the group relationship, each member's responsibilities, normalized repository address when available, and local binding paths. Project views put the current project first. MCP-only projects can discover the same topology through `memory_context`, which returns groups attached to the authorized project. Portable exports omit binding paths.

Use `group edit --description`, `link --description`, or the Workspace group and project detail screens to maintain descriptions. Pass an empty description to clear it.

## One-Way Project Memory Links

Use a project link when a project needs read-only access to another registered project's active core memories. For example, `web → payments` lets `web` read the portable core memories and the current machine's local core memories owned by `payments`. The link grants no access to the source project's conversations, episodic notes, history, attached groups or templates, or other projects it references.

```sh
ghostmem project link-memory payments --project web
ghostmem project list-links --project web
ghostmem project list-links --incoming --project payments
ghostmem search checkout --project web --scopes linked
ghostmem project unlink-memory payments --cwd /path/to/web
```

Projects can link using names or UUIDs, including projects that have no directory binding. In **项目目录 → 项目详情 → 项目引用**, select existing projects to receive core memories from them or share core memories with them. Both actions support selecting multiple existing projects. Use the same page to preview linked documents or revoke a link. Unbinding a directory preserves the project and its references. `ghostmem project delete NAME` previews project removal and the affected links. Apply that removal with `--apply CONFIG_HASH` from the preview.

MCP search includes direct links by default. Use `scopes: ['linked']` to search only linked projects. Results retain the original project ID and include the source name and a read-only flag. ID reads use the same access rules. Linked content appears in `.memory/index.md` or in external documents under `.memory/links/<name>-<hash>/`. Machine-local linked memories use `.memory/local/links/<name>-<hash>.md`. The source project remains responsible for edits. Revoking a link takes effect on the next request. GhostMem reports any user-edited, tracked, or unavailable projection files that cannot be cleaned automatically.

Workspace export carries logical links and portable memories. Preview the exposure with `ghostmem import FILE --dry-run`. A new link requires `--allow-project-links` or the separate Web confirmation, including when it exposes machine-local memories already present in the target workspace. For a hash-bound CLI apply, preview with both `--dry-run --allow-project-links`, then apply using `--allow-project-links --expected-plan-hash HASH`. The bundle validates core entries against the seven core category IDs. Import previews show topic suggestions and preserve the supplied topics.

## Shared Public Memory Templates

```sh
ghostmem template presets
ghostmem template install frontend
ghostmem template create 'Code Review' --slug code-review --description 'Shared review rules'
ghostmem template attach frontend --project payments
ghostmem template attach frontend --group platform
ghostmem template attach frontend --global
ghostmem add --template frontend --title 'State boundaries' --content 'Keep server state in the query cache.'
ghostmem template detach frontend --project payments
```

Template memories are L1 `core` rows scoped to the template (portable or machine-local). Group references embed entries in the group’s documents. Direct project references take precedence over global references. Group references take precedence over both. The Markdown labels template sources. Renaming a template updates those labels. Detaching it removes its entries, and deleting it clears its references. `template create/rename/delete` and `attach/detach` are also available in **记忆中心 > 公共模板** with optimistic config-hash checks.

Built-in Chinese presets (`ghostmem template presets` / `template install <slug|all>`):

| Preset | Contents |
| --- | --- |
| `frontend` · 前端开发规范 | State/data-flow isolation, component boundaries, async request and error handling |
| `backend` · 后端服务规范 | Input validation/error model, database transactions and idempotency, log redaction/observability |
| `api-design` · API 设计契约 | Unified responses/error codes, versioning and pagination, auth and idempotency headers |
| `engineering-basics` · 通用工程与 Git 规范 | Change scope/small commits, automated verification gates, secrets and config safety |

## Agent Clients & MCP Setup

Open **系统 > Agent 接入** in `ghostmem ui`.

1. **Choose one instruction mode.** `global` (recommended and default) adds a short guide to each connected Agent’s global instruction file, leaving project files untouched. `project` maintains a marked block in the root `AGENTS.md` of every linked project with projection enabled. It adds the project and group names to the six shared instructions used by global guides and MCP initialization. GhostMem rewrites the block only when its bytes change and adds new `AGENTS.md` files to Git’s local exclude list when safe across worktrees. Both modes use the same bilingual source: agents read `.memory/index.md` when startup context is missing or incomplete, check project preferences and conventions before workflows, and reuse sufficient context without repeating searches, use `memory_search` when local results are insufficient or the project is `mcp-only`, specify `layers: ["transcript"]` for past conversations, and use GhostMem MCP for all saves and revisions, and never create, edit or delete `.memory/` files directly. Archival and deletion remain explicit user actions in the CLI or Web dashboard.
2. **Turn on access for the Agents you use.** GhostMem configures MCP, supported Hooks, and the selected instructions. Cursor and Claude Desktop receive the built-in MCP guidance in global mode. Turning access off removes GhostMem’s entries. Gemini CLI and Antigravity keep their shared instruction block while either remains connected.

The CLI uses the same `integration.instruction_mode` setting. Omit `--agents` to select Claude Code, Gemini CLI, and Codex CLI, or use `all` for all eleven. Setup accepts strict JSON and uses absolute paths for Hooks. Use `ghostmem init --instructions global` or `ghostmem init --instructions project` to select the instruction mode during setup.

```sh
ghostmem config get integration.instruction_mode
ghostmem config set integration.instruction_mode project  # or global
ghostmem init --agents opencode,pi --dry-run
ghostmem init --agents opencode,pi
ghostmem init --agents opencode --uninstall
ghostmem init --backups
ghostmem init --rollback <backupId>
```

Setup, removal, and instruction changes save the affected files under `~/.ghostmem/client-backups/` (or `$GHOSTMEM_HOME/client-backups`). A mode switch groups the setting and instruction files into one rollback. Rollback restores original bytes and permissions and removes files that the operation created.

| Agent / MCP Client | Integration |
| --- | --- |
| **Claude Code** | MCP user settings, fenced `SessionStart` and `UserPromptSubmit` injection, silent `Stop` / `PreCompact` / `SessionEnd` capture with project JSONL transcripts |
| **Gemini CLI** | MCP, JSON `SessionStart` (`additionalContext`), `{}` capture responses (`AfterAgent` / `PreCompress` / `SessionEnd`); accepts `~/.gemini/tmp/**/chats/*.json` snapshots and degrades to manual `ingest` when transcript paths are missing |
| **Codex CLI** | MCP in TOML, `SessionStart` injection and experimental capture hooks. Use `--experimental-hooks` with an explicit instruction mode. Review and trust the installed hook in Codex via `/hooks`. |
| **OpenCode** | MCP in `opencode.json` and `plugins/ghostmem.js` for OpenCode 2 session context. |
| **Pi** | MCP in `~/.pi/agent/mcp.json` and `extensions/ghostmem.js` for each rebuilt system prompt. Respects `PI_CODING_AGENT_DIR`. |
| **ZCode** | MCP and `hooks.events.SessionStart` in one edit to `~/.zcode/cli/config.json`. Respects `ZCODE_HOME`. |
| **Antigravity (`agy`)** | MCP in `~/.gemini/config/mcp_config.json` and a startup plugin in `plugins/ghostmem/`. |
| **Cursor** | MCP in `~/.cursor/mcp.json` and `sessionStart` in `hooks.json`. |
| **VS Code** | MCP in VS Code User `mcp.json` and a GitHub Copilot hook in `~/.copilot/hooks/ghostmem.json`. Use `ghostmem init --agents vscode --copilot-hooks` to opt in to the shared VS Code and Copilot CLI hook. |
| **Claude Desktop** | MCP and project instructions. |
| **DeepSeek Harness** | `ghostmem init --agents dsh` installs a Cordis plugin. Each main agent mounts an independent MCP server and receives context for its session directory. |

DeepSeek Harness reuses an installed profile. For a new installation it selects `desktop` when available and otherwise selects `web`. Set `GHOSTMEM_DSH_PROFILE` to choose a profile and `DSH_HOME` to set the root. Restart the client after installation. Re-run `ghostmem init --agents <alias>` to upgrade existing integrations.

Use `hooks.agents.<id>` in **系统 > Agent 接入** or the CLI to control injection. `hooks.enabled` controls all hooks. MCP remains available independently.

```sh
ghostmem config set hooks.agents.claude-code false
ghostmem config set hooks.agents.gemini-cli true
```

```json
{
  "mcpServers": {
    "ghostmem": {
      "command": "ghostmem",
      "args": ["mcp", "--cwd", "/absolute/path/to/project"]
    }
  }
}
```

### MCP Tools

GhostMem exposes six stdio MCP tools: `memory_context`, `memory_search`, `memory_read`, `memory_save`, `memory_update`, and `memory_review`.

For linked and unlinked projects, `memory_context` reports `policies.allow_global_read` and `policies.core_approval`. `memory_search` accepts the seven core category IDs as filters. Use `memory_update` with the memory ID and the fields to revise, such as `category` or `topic`.

- `memory_search` and `ghostmem search` first require every term. After zero hits, eligible queries retry with any keyword group and rank by BM25 within the same filters. Separate CJK phrases with spaces or punctuation. Each CJK run keeps its ordered bigrams together. Queries without CJK need at least three words. The retry drops common English function words and requires two distinct groups including a word. Explicit FTS operators, command flags, absolute paths, recognized versions and error codes keep strict matching. Use `match: "strict"` or `--match strict` to require every term. The Web search test shows the executed FTS query.
- Use `match: "task"` or `ghostmem search "check deployment permissions" --match task` for a request or a focused follow-up. The task mode ranks up to 64 distinct keywords with BM25 and interleaves rules, procedures, background and selected history within the result limit. It skips common words and standalone numbers. Short follow-ups retain object words such as `calendar` when paired with a specific keyword. Up to eight adjacent English phrases are ranked separately and can promote keyword matches. Search for a missing detail using the known entity and the detail. Refine the keywords if needed and verify the source before acting. Use `strict` for all-term matching.
- To search archived conversations, pass `layers: ["transcript"]` to `memory_search`, then pass `session_id` (and optional `turn_start` / `turn_end`) to `memory_read`.
- MCP authorization boundary resolves in strict order: startup pin (`--project UUID`, `--cwd PATH`, `GHOSTMEM_PROJECT`, `GHOSTMEM_CWD`) → advertised MCP roots → launch directory → restricted mode (diagnostics only). Passing an arbitrary `cwd` argument can only narrow within the granted boundary and cannot access other projects.
- `--allow-global-admin` enables cross-project access for trusted administrative sessions only.

## Capture, Async Pipeline & Review

```sh
ghostmem ingest /path/to/log.jsonl --source claude-code --session-id session1
ghostmem sessions list
ghostmem sessions show SESSION_ID
ghostmem review --approve CANDIDATE_ID
ghostmem review --reject CANDIDATE_ID
ghostmem list
ghostmem show MEMORY_ID
ghostmem update MEMORY_ID --content 'Revised content'
ghostmem archive MEMORY_ID
```

Manual `ingest` supports JSONL, snapshot JSON, and Markdown. Capture hooks write small whitelisted UUIDv7 envelopes to `~/.ghostmem/inbox/` without loading SQLite. Run `ghostmem flush` to process due work on demand (Stop events schedule up to two delayed follow-up reads at +3s intervals to handle async transcript flushes). For continuous background processing, manage the optional lightweight daemon with `ghostmem daemon start`, `status`, and `stop` (or `daemon start --foreground` for diagnostics).

Project `episodic` memories saved through MCP become active immediately. For core saves and revisions, set `scopes.core_approval` in System Settings or run `ghostmem config set scopes.core_approval preferences`. The same rules apply to `memory_save` and `memory_update`.

| Mode | When core writes become active immediately |
| --- | --- |
| `agent` (default) | The write can take effect without explicit user confirmation. |
| `all` | The user explicitly confirmed the write (`user_confirmed: true`) and it introduces no new topic. |
| `preferences` | The same conditions as `all` apply, and the category is `preferences`. For revisions, both categories must be `preferences`. |
| `none` | Every core write requires review. |

In every mode, `needs_review: true`, `user_confirmed: false`, or `confidence < 0.7` sends the write to human review. A topic is new when the target scope has no visible active core memory with that topic. Active writes record `user_explicit` for explicit confirmation or `agent_auto` otherwise and trigger projection sync. Heuristic proposals always enter review as `candidate`. Humans maintain templates. MCP `memory_review` lists candidates for review. Agents should preserve the user's meaning concisely.

## Local Data, Operations & Security Model

`~/.ghostmem/config.yaml` is the single source of truth for active projects, directory bindings, group memberships, and policies. Manage it directly or via `ghostmem config show`, `validate`, `get <key>`, and `set <key> <value>`. Manual edits take effect immediately for new MCP/CLI/hook requests; when the daemon is stopped, run `ghostmem sync` to reconcile physical `.memory/` files. `ghostmem inject` always queries live state rather than trusting stale files on disk.

Use `ghostmem --version` to check the product version. SQLite requires `user_version = 1`, `renderer_version = 1`, and all required schema-1 tables. The CLI and MCP reject databases with mismatched versions or missing tables; `ghostmem inject` silently skips them.

`background_agent` validates provider selection (`auto`, `pi`, `claude`, `codex`, `opencode`, `gemini`), optional model syntax and a 30–3600 second timeout. `imports.default_directory` accepts an empty value or an existing canonical directory that is neither `/` nor `GHOSTMEM_HOME`. `maintenance` validates interval, scope mode and existing unique project/group IDs; update its coupled fields atomically with `ghostmem config set maintenance '<JSON object>'`. All three sections are readable with `ghostmem config get <key>` and validated through the same shared API as the Web UI.

- `ghostmem doctor --rebuild` rebuilds both FTS5 indexes and verifies SQLite integrity.
- `ghostmem backup [directory]` creates a full same-machine backup with an online `memory.db` snapshot, `config.yaml`, `machine.json` and `manifest.json` (`version: 1`). Keep it private. Pending inbox events stay outside the backup.
- Use `ghostmem export --all` to write a portable workspace bundle to stdout. Add a new filename to save it on disk.

**Security boundaries**: GhostMem is a single-user local tool. Another process running under the same OS user can read `~/.ghostmem/memory.db` directly or change file permissions; `0444` on `.memory/` files guards against accidental edits rather than enforcing OS-level isolation. Secret masking is best-effort—do not intentionally ingest credentials. Prompt fences delimit memory. Apply relevant rules and preferences within the authorization given for the current task. SQLite WAL with `synchronous=NORMAL` survives process crashes; sudden OS power loss can roll back the latest un-checkpointed transaction.

## Machine-Local Memory (`locality: portable | machine`)

GhostMem treats **scope** (`project` / `group` / `global`) and **locality** (`portable` / `machine`) as orthogonal dimensions. Every memory has exactly one scope and one locality:

- **`portable`** (default for manual writes): eligible for cross-machine sharing and workspace export, with no machine ID binding.
- **`machine`**: bound server-side to the identity in `~/.ghostmem/machine.json` (`machine_id` plus an editable `label`). Only processes resolving to that same machine ID can list, search, read, project, or review it. L3 transcripts, transcript sources, extraction jobs, and automatic L2 `session_summary` memories are always machine-local.

```sh
ghostmem machine show
ghostmem machine label mac-studio-a
ghostmem add --cwd /path/to/repo --title 'External drive' \
  --content 'Use /Volumes/example/datasets for large datasets.' \
  --tier core --locality machine
```

Use `--locality machine` to create a machine-local memory. Each machine sees only its own local entries in `.memory/local/project.md` and `.memory/local/groups/<slug>.md`. Portable core memories aggregate into seven categories (`overview`, `architecture`, `conventions`, `operations`, `contracts`, `pitfalls`, `preferences`) or into `topics/` when `--topic` is set. `preferences` covers workflow, response style, and Git and collaboration habits. When `scopes.allow_global_read` is enabled, portable global core memories appear first in the index or in separate `global/` files. Current-machine global core memories appear in `.memory/local/global.md`. Group previews retain their own scope. `ghostmem search` supports `--category` and `--topic`, and `.memory/index.md` prioritizes preferences and conventions.

Core writes require an exact, case-sensitive category ID without surrounding whitespace. Omitting `category` on creation selects `conventions`. Omitting it on update preserves the current category. Project `episodic` notes can use free-form categories such as `debug`. Moving one to a non-project scope promotes it to core and requires an explicit core category. Automatic `session_summary` entries cannot be promoted this way.

Choose a category by knowledge type. Use `operations` for procedures, release and maintenance runbooks, commands, tools, environment setup and scripts. Leave `topic` empty by default. Use it for a lasting domain, feature or subsystem such as `payment`, `auth` or `servers`, and use tags for loose keywords. Labels such as `decisions`, `rules`, `playbooks` and `project-map` trigger a suggestion on writes and import previews. The dashboard lets you apply the suggested category and clear the topic, or save the original value.

**Heuristic extraction and review**: during `ingest` and hook-driven extraction, candidate text containing local signals (for example `/Volumes/`, `/private/`, `/var/folders/`, `/tmp/`, Windows drive letters, `本机` / `这台机器` / `此设备`, or `localhost:<port>` / `127.0.0.1:<port>` / `[::1]:<port>`) is proposed as machine-local; automatic summaries and L3 transcripts are always machine-local. For a new proposal, human review can override the proposed locality with `ghostmem review --approve <id> --locality portable|machine`; revision proposals inherit the original locality. `ghostmem update <id> --locality portable|machine` (and the dashboard's Copy locality action) creates an independent memory instead of silently changing an existing row's locality. Heuristics only classify extraction candidates: **portable is a data-model/locality guarantee, and GhostMem does not claim to detect paths or machine-specific details that a user or agent explicitly writes into portable free text.** Review overrides are the backstop.

### Moving a workspace

`config.yaml` reserves `workspace: { id: default, name: default }`. Each installation uses one workspace. The workspace ID is reported by `doctor` and MCP `memory_context`.

```sh
ghostmem export --all workspace.json
ghostmem import workspace.json --dry-run
ghostmem import workspace.json --on-conflict skip
```

`WorkspaceBundle v1` (`bundle_version: 1`) contains logical projects, groups, templates, references and active portable notes and rules. Every project includes a `linked_projects` array, even when empty. The bundle excludes directory bindings, machine IDs, machine-local memories, automatic summaries and transcripts. Export and import reject detectable credentials and local paths. CLI and Web exports share a 16 MiB UTF-8 limit. Use the CLI for imports that exceed the 1 MiB Web request limit. The CLI accepts bundles up to 16 MiB.

Import adds memberships and template references, preserves target bindings and policies, and makes no data changes on an identical repeat. New projects can bind on first MCP use by matching their Git origin, or with `ghostmem link <path> --project <id>`. Use `--on-conflict update` to reconcile eligible same-ID memories and entity metadata. Different workspace IDs require `--allow-cross-workspace`.

## Local Web Dashboard (`ghostmem ui`)

```sh
ghostmem ui [--host 127.0.0.1] [--port 37777] [--no-open] [--no-auth] [--allow-root <dir>...]
# Optional trusted-LAN access (explicit opt-in):
ghostmem ui --host 0.0.0.0
```

`ghostmem ui` starts a standalone local dashboard process with its own lifecycle (it does not add a `daemon --ui` mode; closing the UI does not stop the daemon, and stopping the daemon does not close the UI). It listens on `127.0.0.1` and enforces token/session authentication by default (`ui.auth: true`); `--host 0.0.0.0` (trusted LANs only) and `--no-auth` / `ghostmem config set ui.auth false` (disables token/session/CSRF auth for trusted personal machines; override with `--auth`) are explicit opt-ins that print warnings on startup. `--port 0` selects an ephemeral port, `--no-open` suppresses browser launch, and repeatable `--allow-root <dir>` restricts which directories can be linked from the dashboard (already linked project bindings remain allowed). The terminal prints a one-time launch URL such as `http://127.0.0.1:37777/#token=...` (or a plain URL when auth is disabled).

Use the managed UI commands to keep one dashboard running per GhostMem home.

```sh
ghostmem ui start --port 37777 --no-open
ghostmem ui status
ghostmem ui restart --no-open
ghostmem ui stop
```

`ui start` runs in the background and returns JSON. Repeated starts return the existing status with `alreadyRunning: true`. For a fresh authenticated start, use the one-time `launch` URL in the response. `ui status` lists the URLs and log path without credentials. `ui restart` keeps the active host, bound port, authentication setting, and allowed roots unless you pass overrides. Use `--port 0` to request a new ephemeral port or `--auth` / `--no-auth` to change the authentication setting. `ui start --foreground` keeps the managed process attached. The bare `ghostmem ui` command still runs independently in the foreground.

The sidebar follows the product menu: **Overview** directly at the top, then **记忆中心 (Memory Center)** with **记忆库 (Memories)**, **搜索测试 (Memory Search Test)**, **待审核 (Review)**, **记忆整理 (Maintenance)**, **批量导入 (Bulk Import)**, **公共模板 (Public Templates)**, and **对话归档 (Sessions)**; **工作区 (Workspace)** with **项目目录 (Projects)** and **项目分组 (Groups)**; and **系统 (System)** with **Agent 接入 (Agent Access)** and **系统设置 (Settings)**. Breadcrumbs use the same group > item names.

1. **概览 / Overview**: daemon state, inbox depth, project/group counts, pending candidates, visible memories, jobs, and projection status.
2. **记忆中心 > 记忆库 / Memories**: a top-level origin segmented control switches between **全部 (All)**, **手动设置 (Manual — user-authored)**, and **程序添加 (Automatic — Agent MCP writes plus automatic extraction, project/group scopes only)**. Scope filters cover All / Global / Group / Project (public templates live in **公共模板** and can be referenced from **记忆库**), alongside category, topic, project, tier, locality, status, and full-text search. Rows and the detail drawer metadata show source badges (`manual` → 手动, `mcp` → MCP 写入, `heuristic` → 自动提取, `import` → 导入); `GET /api/memories?origin=manual|auto` backs the filter and rejects unknown values with `400`.
3. **记忆中心 > 搜索测试 / Memory Search Test**. Run a read-only `memory_search` from a selected project’s MCP perspective or the workspace admin view. Filter layers, scopes, category, and topic, choose full text or compact output, and inspect FTS terms, duration, projection paths, and raw results. Transcript search is available from a project perspective.
4. **记忆中心 > 待审核 / Review**: review candidates, approve/reject them, choose `portable`/`machine` locality, target scope, category, and topic for new proposals, and keep the sidebar pending-count badge current.
5. **记忆中心 > 批量导入 / Bulk Import**. Choose a target and scan the default directory, another allowed directory or a managed folder. Drag files into the folder, upload documents or paste text. Check the coverage report and similar memories, edit drafts and confirm a batch to refresh projections. Scans send redacted excerpts to the selected model. Directory scans exclude GhostMem state, including other sessions' uploads. Managed folders expire after seven days. If a model call is interrupted during import or maintenance, the coverage report identifies the batch. Start a new scan to retry.

**记忆中心 > 记忆整理 / Maintenance**. Start a review now, select a project from its detail page, or schedule all scopes or selected projects and groups. GhostMem detects exact duplicates locally and creates a temporary redacted snapshot directory per scope, locality and tier. The background agent can search the index and read individual numbered entries on demand. Its native tools run with provider-specific read-only settings. The working directory alone does not restrict reads of absolute host paths.

Manual maintenance enables on-demand source checks for project groups by default. Clear the checkbox or send `inspectRepository: false` to `POST /api/maintenance/run` for snapshot-only review. Scheduled runs and global, group and template scopes always use snapshots. GhostMem checks for exactly one real project directory inside the UI's allowed roots and checks the binding again before dispatch. Missing, inaccessible or ambiguous bindings fall back to snapshots. A late authorization change during dispatch stops the call. If a run is already active, the response sets `reused` and reports that run's `inspectRepository` setting.

The agent starts in the snapshot, reads the memories first and may consult a few relevant files to check conflicting or potentially outdated facts. The configured model may receive source excerpts. Sensitive files and projections are excluded by prompt instructions. OpenCode restricts external directory access to the authorized project, Claude uses `--add-dir` and Pi supports absolute reads. On macOS, GhostMem protects the project against writes when `sandbox-exec` is available. Read-only tools and prompt instructions provide limited isolation. The coverage flag `repoInspected` indicates that lookup was enabled for the group.

**AI codebase advisory**. Open **AI 调研代码库** on a pending maintenance proposal, choose an authorized local project binding and optionally ask a question. The agent reads the real repository directly with read-only tools. GhostMem keeps prompts and temporary credentials outside the repository and checks evidence paths, line ranges and file fingerprints. Tool restrictions are provider-level controls. The selected model may receive code excerpts.

Pi, Claude and OpenCode can reuse a private native session across proposals and follow-ups in the same run, binding, provider and model. Each proposal has its own report history. Reset clears the shared context and all its reports. Pi codebase advisory requires macOS with executable `/usr/bin/sandbox-exec` to prevent repository writes. On Linux or without this protection, explicit Pi advisory requests fail with `unsafe_provider` and `auto` skips Pi in favor of Claude or OpenCode. Pi still supports bulk import and snapshot maintenance. Codex and Gemini fail closed for advisory requests. **按建议预填并审阅** opens a draft for human confirmation. Advisory requests work with local `--no-auth` and still enforce origin and directory restrictions.

**Background CLI support**. Bulk import uses tool-free `stdin` with pi, Claude, Codex, OpenCode and Gemini. Maintenance uses `explore-readonly` with pi, Claude and OpenCode only. Auto selection skips Codex and Gemini for maintenance. Explicit selection fails before dispatch because Codex read-only mode does not establish a shell ban and Gemini's exclusive file-tool allowlist remains unverified.

Review each run's summary and numbered operations. Edit and confirm merges or updates, archive entries with their history intact, or compare conflicts side by side and choose a resolution. Only non-competing metadata changes qualify for safe batch approval. **全部忽略 / Ignore all** dismisses one run's remaining proposals without changing memories, history or projections. In project focus, only a run originally scoped to that project alone offers Ignore all. Switch to all scopes for mixed runs. A run with only stale or invisible proposals can still be cleared.
6. **记忆中心 > 公共模板 / Public Templates**: install the four built-in presets, create/edit/delete templates, manage global/group/project references, and maintain template L1 memories.
7. **记忆中心 > 对话归档 / Sessions (L3)**: inspect current-machine sessions, denoised turns, and their summary; other machines' sessions and evidence are never returned.
8. **工作区 > 项目目录 / Projects**: link/unlink directories within allowed roots (defaults to the user's home directory when `--allow-root` is omitted, while blocking GhostMem's own state directory), inspect bindings and projections, and browse the aggregated `.memory/` file tree with rendered/raw Markdown preview. Projection previews use `GET /api/projection-preview`.
9. **工作区 > 项目分组 / Groups**: create/rename/delete groups, manage member projects and template references, and preview aggregated group memory documents in a file tree.
10. **系统 > Agent 接入 / Agent Access**. Choose the instruction mode, connect any of the ten clients, preview configuration, control Hooks, and restore backups.
11. **系统 > 系统设置 / Settings**. Select a background CLI, model, timeout and default import directory. Edit policies and the machine label, download the workspace bundle, preview and confirm imports, or create a full backup. `GET /api/export?scope=workspace` downloads `ghostmem-workspace-v1.json`.

**Security boundary**:

- **Loopback by default + exact Host/Origin**: binds `127.0.0.1` and accepts only `Host: 127.0.0.1:<port>` by default. With explicit `--host 0.0.0.0`, accepted Host headers extend only to `localhost:<port>` and the machine's LAN IPs; arbitrary Host/Origin values still return `403`. State-changing `POST`/`PATCH`/`DELETE` requests require the exact matching Origin (`403` otherwise), `Content-Type: application/json` (`415` otherwise), and bodies are capped at 1 MiB.
- **One-time fragment bootstrap token**: the launch URL carries a random token in the URL fragment (`#token=...`), valid for 120 seconds. The fragment is never sent in HTTP requests and is removed from browser history immediately with `history.replaceState`. `POST /api/auth/bootstrap` exchanges it once; replaying the same token returns `401`.
- **Cookie + in-memory session proof + CSRF**: bootstrap sets an `HttpOnly; SameSite=Strict` cookie and returns `sessionProof` and `csrfToken` that live only in page JavaScript memory. Authenticated API calls require both the cookie and `X-GhostMem-Session: <sessionProof>` (cookie alone returns `401`); state-changing requests also require `X-GhostMem-CSRF: <csrfToken>` (missing or wrong returns `403`). A page refresh loses the in-memory proof and cookie-only recovery is intentionally disabled: restart the foreground UI or run `ghostmem ui restart` for a managed instance to obtain a fresh one-time launch URL and re-authenticate. Restarting the server invalidates both the token and all sessions.
- **Strict CSP and safe rendering**: HTML/JS/CSS responses send `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`, plus `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`. The frontend has no inline scripts, does not use `innerHTML`, and renders values with DOM text APIs. Workspace import accepts only validated JSON bundles and requires a current preview before applying.

The workspace bundle tests are in `test/workspace-bundle.test.ts`. After building, run `node scripts/verify-opencode-workspace.mjs` to check two real OpenCode MCP connections and write `artifacts/verification.json`. The script also checks tool execution when an isolated local model is available.

## Documentation & License

- [Architecture](./docs/ARCHITECTURE.md)
- [Roadmap](./docs/ROADMAP.md)
- [Contributing](./CONTRIBUTING.md)
- [Changelog](./CHANGELOG.md)
- [MIT License](./LICENSE)
