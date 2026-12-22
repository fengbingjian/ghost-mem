# GhostMem

**English** | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/fengbingjian/ghost-mem/actions/workflows/ci.yml/badge.svg)](https://github.com/fengbingjian/ghost-mem/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >=24](https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen.svg)](https://nodejs.org/)

Git-zero-intrusion, cross-project layered memory for coding agents. GhostMem stores confirmed project rules, searchable session summaries, and redacted conversation transcripts in local SQLite (WAL + FTS5). Agents can read projected read-only Markdown inside your repository or query six MCP tools, while humans review proposed long-term rules via CLI.

## Features

- **Layered Memory (L0–L3)**:
  - **L0**: Compact navigation index (`.memory/index.md` and live `ghostmem inject`)
  - **L1 (`core`)**: Confirmed long-term rules, architecture constraints, and contracts projected into `.memory/project/` and `.memory/groups/<slug>/`
  - **L2 (`episodic`)**: Deterministic session summaries and tactical debugging notes searchable via MCP
  - **L3 (`transcript`)**: Incrementally archived, denoised, secret-redacted conversation logs
- **Project + Group Scopes**: Keep project memory isolated while sharing cross-repo contracts, glossaries, and pitfalls via Groups. Nested Git repositories and submodules stay isolated by default; worktrees are handled natively.
- **Git Zero-Intrusion**: Uses repo-local `.git/info/exclude` (root-anchored, worktree-safe) and optional `.ignore` / `.rgignore` so `git status` stays clean and pre-existing user files are never overwritten or hidden.
- **MCP + Agent Hooks**: Six stdio MCP tools with strict workspace `AccessBoundary` isolation, plus lightweight capture hooks (`dist/hook-entry.js` without loading SQLite/MCP) and fenced `SessionStart` injection.
- **Zero-Daemon Resilient**: Optional lightweight background daemon (`ghostmem daemon`), while CLI, MCP, hooks, and manual `ghostmem flush` work completely without the daemon.

## Installation & Quick Start

Requirements: **macOS or Linux**, **Node.js >= 24.0.0**, **npm**, and **Git** (with worktree support).

```sh
# Install from source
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

### Git Modes & Projection Safety

`link` defaults to `full`. Use `--mode mcp-only` to leave the repository completely untouched.

- **`full`**: Projects read-only Markdown into `.memory/`, writes root-anchored rules into local `info/exclude`, and—when safe—creates a GhostMem-owned `.ignore` (or ripgrep-only `.rgignore`) so search tools can index `.memory/`.
- **`projection-only`**: Projects `.memory/` and updates local `info/exclude`, skipping the search override file.
- **`mcp-only`**: Writes zero files into the repository; memories work through MCP and hooks only.

Tracked paths, pre-existing unknown files, symlinks, and conflicts in sibling worktrees never get clobbered—they force a safer mode or block publication. Check `stderr` and `ghostmem status`. Never edit projected Markdown directly; modified files are preserved and block reconciliation until moved aside before running `ghostmem sync`.

### Multi-Project Group Sharing & Worktrees

```sh
ghostmem group create platform
ghostmem group add platform --project payments
ghostmem add --group platform --title 'API' --content 'Keep v1 compatible.'
ghostmem link /path/to/another-worktree --project payments
ghostmem group remove platform --project payments
ghostmem unlink /path/to/another-worktree
```

Projects and groups have immutable UUIDv7 identities. Re-linking a previously unlinked directory with `--project NAME_OR_ID` preserves its memory and session history. Use `group rename OLD NEW`, `group list`, or `group delete NAME`. Recreating a deleted group with the same name mints a fresh UUID and never inherits old memories. Nested Git repositories require separate authorization; an unbound worktree of a linked repo can inherit read access and only receives projected files after an explicit `ghostmem link`.

## Agent Clients & MCP Setup

```sh
ghostmem init --agents claude,gemini,codex --dry-run
ghostmem init --agents claude,gemini,codex
ghostmem init --agents claude,gemini,codex --uninstall
```

`init` without `--agents` selects all three. Always preview with `--dry-run` first. JSON settings must be strict JSON (JSONC with comments is refused and left untouched). Setup never runs automatically on `npm install`. Registered hooks use absolute paths, so re-run `init` if you move Node or the package. Use `--with-global-instructions` to add a marked block to Codex `AGENTS.md`, and `--experimental-hooks` to opt into Codex hooks.

| Client | v0.1 Coverage |
| --- | --- |
| **Claude Code** | Fixtures tested for user MCP settings, plain fenced `SessionStart`, and silent `Stop`, `PreCompact`, and `SessionEnd` with project JSONL transcripts |
| **Gemini CLI** | Fixtures tested for MCP, JSON `SessionStart` (`additionalContext`), and `{}` capture responses (`AfterAgent`, `PreCompress`, `SessionEnd`). Worker accepts `~/.gemini/tmp/**/chats/*.json` snapshots; missing transcript paths degrade to manual `ingest` |
| **Codex CLI** | MCP TOML fixture tested. Native hooks are experimental (`--experimental-hooks`). Manual `ghostmem ingest` available |
| **Cursor / VS Code / Generic MCP** | Standard stdio MCP configuration below; protocol tested via the official MCP SDK |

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

- To search archived conversations, pass `layers: ["transcript"]` to `memory_search`, then pass `session_id` (and optional `turn_start` / `turn_end`) to `memory_read`.
- MCP authorization boundary resolves in strict order: startup pin (`--project UUID`, `--cwd PATH`, `GHOSTMEM_PROJECT`, `GHOSTMEM_CWD`) → client MCP roots → reliably linked launch directory → restricted mode (diagnostics only). Passing an arbitrary `cwd` argument can only narrow within the granted boundary and cannot access other projects.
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

MCP saves of project `episodic` memories become active immediately. `core` changes normally create `candidate` proposals for human CLI review. You can opt into direct project core creation via `ghostmem config set scopes.allow_mcp_direct_project_core true`, while Group and Global core proposals always require human approval. `memory_review` over MCP is read-only.

## Local Data, Operations & Security Model

`~/.ghostmem/config.yaml` is the single source of truth for active projects, directory bindings, group memberships, and policies. Manage it directly or via `ghostmem config show`, `validate`, `get <key>`, and `set <key> <value>`. Manual edits take effect immediately for new MCP/CLI/hook requests; when the daemon is stopped, run `ghostmem sync` to reconcile physical `.memory/` files. `ghostmem inject` always queries live state rather than trusting stale files on disk.

- `ghostmem doctor --rebuild` rebuilds both FTS5 indexes and verifies SQLite integrity.
- `ghostmem backup [new-directory]` saves an online SQLite snapshot and `config.yaml` (omits pending inbox files; keep backups private).
- `ghostmem export [new-file]` exports the current project's memories, sessions, and denoised turns as JSON.

**Security boundaries**: GhostMem is a single-user local tool. Another process running under the same OS user can read `~/.ghostmem/memory.db` directly or change file permissions; `0444` on `.memory/` files guards against accidental edits rather than enforcing OS-level isolation. Secret masking is best-effort—do not intentionally ingest credentials. Prompt fences mark recalled memory as untrusted reference data. SQLite WAL with `synchronous=NORMAL` survives process crashes; sudden OS power loss can roll back the latest un-checkpointed transaction.

## Documentation & License

- [Architecture](./docs/ARCHITECTURE.md)
- [Roadmap](./docs/ROADMAP.md)
- [Contributing](./CONTRIBUTING.md)
- [Changelog](./CHANGELOG.md)
- [MIT License](./LICENSE)
