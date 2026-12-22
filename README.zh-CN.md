# GhostMem

[English](./README.md) | **简体中文**

[![CI](https://github.com/fengbingjian/ghost-mem/actions/workflows/ci.yml/badge.svg)](https://github.com/fengbingjian/ghost-mem/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >=24](https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen.svg)](https://nodejs.org/)

面向 Coding Agent 的 **Git 零侵入、跨项目分层记忆系统**。GhostMem 将已确认的项目规则、可检索的会话摘要以及去噪脱敏后的历史对话统一保存在本地 SQLite（WAL + FTS5）中：Agent 既可以直接读取投影到项目目录中的只读 Markdown 文件，也可以通过 6 个 MCP 工具按需分层检索与写入；关键长期规则的晋升由人类在 CLI 中审核把关。

## 核心特性

- **四层记忆架构（L0–L3）**：
  - **L0（导航索引）**：精简总览索引（`.memory/index.md` 与 `ghostmem inject` 实时注入）
  - **L1（`core` 核心记忆）**：经确认的长期架构约束、接口契约与避坑经验，自动投影至项目内只读目录 `.memory/project/` 与 `.memory/groups/<slug>/`
  - **L2（`episodic` 情景记忆）**：按会话自动生成的确定性摘要与阶段性排查记录，仅保存在 SQLite 中通过 MCP 检索，不污染代码仓
  - **L3（`transcript` 去噪对话记录）**：增量归档、去除冗余工具输出并做密钥脱敏后的对话历史，支持按会话与轮次范围回溯
- **单项目隔离 + 多项目 Group 共享**：项目间默认严格隔离，前后端或微服务关联仓库可通过 Group 共享契约与术语；未注册的嵌套 Git 仓库与 submodule 不会越权继承父目录记忆，原生支持 Git worktree。
- **真正安全的 Git 零侵入**：通过仓库本地 `.git/info/exclude`（根锚定规则、多 worktree 安全并集）与可选 `.ignore` / `.rgignore` 实现 `git status` 零污染，绝不覆盖或隐藏用户已有的本地文件。
- **多 Agent Hook + MCP 集成**：提供 6 个标准 stdio MCP 工具与严格的连接级 `AccessBoundary` 权限隔离；独立轻量 Hook 捕获入口（`dist/hook-entry.js` 不加载 SQLite/MCP/CLI）与带防注入围栏的 `SessionStart` 注入。
- **无 Daemon 同样完整可用**：提供可选轻量后台守护进程（`ghostmem daemon`），停止 Daemon 时 CLI、MCP、Hook 捕获与手动 `ghostmem flush` 全部正常工作。

## 安装与快速开始

运行环境要求：**macOS 或 Linux**、**Node.js >= 24.0.0**、**npm**、以及支持 worktree 的 **Git**。

```sh
# 从源码构建并全局安装
git clone https://github.com/fengbingjian/ghost-mem.git
cd ghost-mem
npm ci && npm run build
npm install -g .
```

> 如需隔离试用，可在运行命令前设置环境变量 `GHOSTMEM_HOME` 指向一个空的私有目录。

```sh
cd /path/to/project
ghostmem doctor
ghostmem link --project payments
ghostmem add --title '金额规范' --content '所有金额字段统一使用整数分（cents），禁止使用浮点数。'
ghostmem search 金额
ghostmem inject
ghostmem review
```

### Git 链接模式与文件安全

`link` 默认使用 `full` 模式；如果希望仓库目录完全不落任何文件，可使用 `--mode mcp-only`。

- **`full`**：生成 `.memory/` 只读投影，在本地 `info/exclude` 中维护根锚定忽略规则，并在确认安全的前提下创建归属 GhostMem 的 `.ignore`（或仅对 ripgrep 生效的 `.rgignore`），使搜索工具能够检索 `.memory/`。
- **`projection-only`**：生成 `.memory/` 投影并维护本地 `info/exclude`，跳过搜索覆盖文件。
- **`mcp-only`**：不在仓库内写入任何文件，仅通过 MCP 与 Hook 使用记忆。

遇到 Git 已跟踪路径、用户已有的未托管文件（包括未跟踪 `.ignore`）、符号链接或同仓库其他 worktree 冲突时，GhostMem 不会覆盖或隐藏用户文件，而是自动降级到更安全模式或中止发布并给出提示（可查看 `stderr` 与 `ghostmem status`）。请勿直接手工修改投影生成的 Markdown 文件；被修改的文件会被安全保留，移走后执行 `ghostmem sync` 即可恢复同步。

### 多项目 Group 共享与 Worktree

```sh
ghostmem group create platform
ghostmem group add platform --project payments
ghostmem add --group platform --title '接口兼容' --content '保持 v1 接口字段向后兼容。'
ghostmem link /path/to/another-worktree --project payments
ghostmem group remove platform --project payments
ghostmem unlink /path/to/another-worktree
```

Project 与 Group 均采用不可变 UUIDv7 身份标识。对曾解绑的目录使用 `--project NAME_OR_ID` 重新链接即可无缝保留历史记忆与会话归属。支持 `group rename OLD NEW`、`group list` 与 `group delete NAME`；删除后重新创建同名 Group 会分配全新的 UUID，绝不会错误继承旧 Group 的历史记忆。嵌套 Git 仓库需单独授权；已注册仓库的未绑定 worktree 可继承只读访问，显式执行 `ghostmem link` 后才生成本地投影文件。

## 客户端接入与 MCP 配置

```sh
ghostmem init --agents claude,gemini,codex --dry-run
ghostmem init --agents claude,gemini,codex
ghostmem init --agents claude,gemini,codex --uninstall
```

不传 `--agents` 时默认选择全部三类客户端。建议先用 `--dry-run` 预览变更。JSON 配置文件需为严格 JSON（含注释的 JSONC 会被拒绝并原样保留）。`npm install` 阶段不会自动修改任何客户端配置。Hook 中写入的是绝对路径，移动 Node 或安装位置后请重新执行 `init`。可使用 `--with-global-instructions` 向 Codex 的 `AGENTS.md` 追加带标记的引导块，使用 `--experimental-hooks` 启用实验性 Codex Hooks。

| 客户端 | v0.1 支持情况 |
| --- | --- |
| **Claude Code** | 已通过协议样本测试：用户级 MCP 配置、纯文本防注入围栏 `SessionStart`，以及静默 `Stop` / `PreCompact` / `SessionEnd`（增量解析项目 JSONL 对话日志） |
| **Gemini CLI** | 已通过协议样本测试：MCP 配置、JSON 格式 `SessionStart`（`additionalContext`）及 `{}` 捕获响应（`AfterAgent` / `PreCompress` / `SessionEnd`）。Worker 支持 `~/.gemini/tmp/**/chats/*.json` 快照，缺少 `transcript_path` 时自动降级提示手动 `ingest` |
| **Codex CLI** | 已通过 MCP TOML 样本测试；原生 Hooks 为实验性支持（`--experimental-hooks`）；支持手动 `ghostmem ingest` |
| **Cursor / VS Code / 通用 MCP** | 使用下方标准 stdio MCP 配置；已基于官方 MCP SDK 验证协议 |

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

### MCP 工具集

GhostMem 通过 stdio 暴露 6 个 MCP 工具：`memory_context`、`memory_search`、`memory_read`、`memory_save`、`memory_update`、`memory_review`。

- 检索历史对话时，在 `memory_search` 中传入 `layers: ["transcript"]`，再用 `memory_read` 传入 `session_id`（以及可选的 `turn_start` / `turn_end` 范围）读取去噪轮次。
- MCP 连接授权边界严格按优先级判定：启动显式绑定（`--project UUID`、`--cwd PATH`、`GHOSTMEM_PROJECT`、`GHOSTMEM_CWD`）→ 客户端提供的 MCP roots → 可靠已绑定的启动目录 → 受限模式（仅允许诊断信息）。工具调用中传入的 `cwd` 只能在已授权边界内收敛，无法伪造目录越权访问其他项目。
- `--allow-global-admin` 仅限可信的全局管理会话显式开启。

## 对话归档、异步提取与人工审核

```sh
ghostmem ingest /path/to/log.jsonl --source claude-code --session-id session1
ghostmem sessions list
ghostmem sessions show SESSION_ID
ghostmem review --approve CANDIDATE_ID
ghostmem review --reject CANDIDATE_ID
ghostmem list
ghostmem show MEMORY_ID
ghostmem update MEMORY_ID --content '修订后的内容'
ghostmem archive MEMORY_ID
```

手动 `ingest` 支持 JSONL、Snapshot JSON 与 Markdown 格式。捕获 Hook 仅向 `~/.ghostmem/inbox/` 原子写入白名单字段的 UUIDv7 信封，不打开 SQLite。执行 `ghostmem flush` 可同步处理待办队列（`Stop` 等事件会自动安排最多两次延迟 3 秒的补读，以应对客户端异步落盘延迟）。如需后台持续处理，可通过 `ghostmem daemon start` / `status` / `stop` 管理可选轻量守护进程（排障可使用 `daemon start --foreground`）。

通过 MCP 写入的项目级 `episodic` 记忆会立即生效；`core` 长期规则默认以 `candidate` 状态进入审核队列，由人类通过 CLI 审核批准。如需允许 MCP 直接写入项目级 `core` 记忆，可显式配置 `ghostmem config set scopes.allow_mcp_direct_project_core true`；Group 与 Global 级核心规则始终需要人工 CLI 确认。MCP 的 `memory_review` 为只读列表接口。

## 本地数据管理与安全边界

`~/.ghostmem/config.yaml` 是活动项目、目录绑定、Group 成员关系与策略配置的唯一真源，支持手工编辑或通过 `ghostmem config show` / `validate` / `get <key>` / `set <key> <value>` 管理。手工编辑配置对新请求立即生效；若 Daemon 未运行，请执行 `ghostmem sync` 清理或同步本地 `.memory/` 文件。`ghostmem inject` 始终实时查询当前有效配置与数据库，不信任可能过期的磁盘索引文件。

- `ghostmem doctor --rebuild`：重建两张 FTS5 索引并校验 SQLite 完整性。
- `ghostmem backup [new-directory]`：保存 SQLite 在线快照与 `config.yaml`（不含待处理 inbox 事件，请妥善保管备份隐私）。
- `ghostmem export [new-file]`：将当前项目的记忆、会话与去噪对话导出为 JSON。

**安全说明**：GhostMem 是本地单用户工具。同一操作系统用户下的恶意进程仍可直接读取 `~/.ghostmem/memory.db` 或修改文件权限；`.memory/` 的 `0444` 只读权限用于防误改，并非操作系统级强制隔离。敏感信息脱敏为尽力而为机制，请避免主动导入明文凭据。防注入围栏用于向模型标注不可信参考数据。SQLite `WAL + synchronous=NORMAL` 可可靠抵御进程崩溃，但突发断电可能回滚最近尚未 checkpoint 的事务。

## 相关文档与开源协议

- [架构设计（英文）](./docs/ARCHITECTURE.md)
- [开发路线图（英文）](./docs/ROADMAP.md)
- [贡献指南（英文）](./CONTRIBUTING.md)
- [变更日志（英文）](./CHANGELOG.md)
- [MIT 开源协议](./LICENSE)
