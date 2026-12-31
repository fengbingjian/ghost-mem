# GhostMem

[English](./README.md) | **简体中文**

[![CI](https://github.com/fengbingjian/ghost-mem/actions/workflows/ci.yml/badge.svg)](https://github.com/fengbingjian/ghost-mem/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >=24](https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen.svg)](https://nodejs.org/)

面向 Coding Agent 的 **Git 零侵入、跨项目分层记忆系统**。GhostMem 将已确认的项目规则、可检索的会话摘要以及去噪脱敏后的历史对话统一保存在本地 SQLite（WAL + FTS5）中：Agent 既可以直接读取投影到项目目录中的只读 Markdown 文件，也可以通过 6 个 MCP 工具按需分层检索与写入；用户可在 CLI 或 Web 页面审核候选记忆。

## 核心特性

- **四层记忆架构（L0–L3）**：
  - **L0（导航索引）**：精简总览索引（`.memory/index.md`）
  - **L1（`core` 核心记忆）**：经确认的长期架构约束、接口契约与避坑经验，自动投影至项目内只读目录 `.memory/project/` 与 `.memory/groups/<slug>/`
  - **L2（`episodic` 情景记忆）**：按会话自动生成的确定性摘要与阶段性排查记录，仅保存在 SQLite 中通过 MCP 检索，不污染代码仓
  - **L3（`transcript` 去噪对话记录）**：增量归档、去除冗余工具输出并做密钥脱敏后的对话历史，支持按会话与轮次范围回溯
- **单项目隔离 + 多项目 Group 共享**：项目间默认严格隔离，前后端或微服务关联仓库可通过 Group 共享契约与术语；未注册的嵌套 Git 仓库与 submodule 不会越权继承父目录记忆，原生支持 Git worktree。
- **真正安全的 Git 零侵入**：通过仓库本地 `.git/info/exclude`（根锚定规则、多 worktree 安全并集）与可选 `.ignore` / `.rgignore` 实现 `git status` 零污染，绝不覆盖或隐藏用户已有的本地文件。
- **公共记忆模板**：可被全局、分组或项目实时引用的可复用 L1 记忆包（`ghostmem template ...`、`ghostmem add --template`）。内置 4 套中文预设（前端、后端、API 设计、通用工程与 Git），按分类或领域专题嵌入引用范围的文档，修改后同步投影、MCP 与 `inject`。
- **11 类客户端**。GhostMem 提供 6 个 stdio MCP 工具，按项目隔离权限。支持启动注入的客户端可自动加载核心记忆正文。Claude Code、Gemini CLI 和 Codex CLI 另有轻量会话捕获。
- **无 Daemon 同样完整可用**：提供可选轻量后台守护进程（`ghostmem daemon`），停止 Daemon 时 CLI、MCP、Hook 捕获与手动 `ghostmem flush` 全部正常工作。
- **Portable + 本机记忆**：每条记忆将作用域与正交的 `portable` / `machine` locality 结合；独立加固的本地管理页面（`ghostmem ui`）将菜单划分为「概览 / 记忆中心 / 工作区 / 系统」，提供搜索测试、审核、项目、模板、记忆、对话归档与配置视图。

## 安装与快速开始

运行环境要求：**macOS 或 Linux**、**Node.js >= 24.0.0**、**npm**、以及支持 worktree 的 **Git**。

### 直接安装（免编译）

推荐方式，直接从 npm 全局安装：

```sh
npm install -g ghostmem
```

临时体验，无需安装：

```sh
npx -y ghostmem --help
npx -y ghostmem mcp
```

> Hook 场景建议使用全局安装的 `ghostmem`，以保证注册的绝对路径稳定且启动更快。

从 GitHub Release tarball 直接安装（无需 clone 与编译）：

```sh
npm install -g https://github.com/fengbingjian/ghost-mem/releases/latest/download/ghostmem-latest.tgz
```

### 从源码构建安装（适合贡献者或体验未发布变更）

```sh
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

### Git 仓库自动接入

Coding Agent 接入后，首次在新 Git 仓库调用 GhostMem MCP 时会自动登记仓库根目录，从子目录启动也适用。默认 `full` 模式生成 `.memory/` 并使用 Git 本地忽略规则。可在 **系统 > 系统设置** 或通过 `ghostmem config set integration.auto_register_mode mcp-only` 改为仅 MCP 模式，仓库内不会写入文件。运行 `ghostmem config set integration.auto_register false` 可关闭自动接入。

自动接入只使用 MCP 连接的启动目录、显式 `--cwd` / `GHOSTMEM_CWD` 或客户端声明的根目录。若连接依赖 MCP roots，空列表代表撤销访问。`ghostmem unlink` 后该目录须手动重新链接。工作树与 `origin` 标识相同的检出目录可共享项目 UUID。仓库标识使用小写主机名与仓库路径，例如 `github.com/org/repo`，不会保存 URL 中的访问凭据。

### Git 链接模式与文件安全

`link` 默认使用 `full` 模式；如果希望仓库目录完全不落任何文件，可使用 `--mode mcp-only`。

- **`full`**：生成 `.memory/` 只读投影，在本地 `info/exclude` 中维护根锚定忽略规则，并在确认安全的前提下创建归属 GhostMem 的 `.ignore`（或仅对 ripgrep 生效的 `.rgignore`），使搜索工具能够检索 `.memory/`。
- **`projection-only`**：生成 `.memory/` 投影并维护本地 `info/exclude`，跳过搜索覆盖文件。
- **`mcp-only`**：不在仓库内写入任何文件，通过 MCP 使用记忆。

### 索引模型与投影结构

GhostMem 的索引以每个项目唯一的 `.memory/index.md` 为入口，背后是按作用域拆分的 `.memory/` 只读文档；SQLite 仍是唯一真源，投影目录附带 `.memory/.manifest.json`（`version: 1`、`binding_id` 与各文件内容哈希）用于归属校验与对账。

```text
.memory/
├── index.md                         # L0：按作用域展示内联正文和文档入口
├── global/
│   ├── <category>.md
│   └── topics/<topic-slug>.md
├── project/
│   ├── preferences.md               # 七个分类各一份
│   ├── overview.md | architecture.md | conventions.md | operations.md | contracts.md | pitfalls.md
│   └── topics/<topic-slug>.md       # 领域专题文档
├── groups/<group-slug>/
│   ├── members.md                   # 分组成员、职责说明、仓库标识与本地绑定
│   ├── <category>.md
│   └── topics/<topic-slug>.md
├── links/<name>-<hash>/             # 单向只读引用来源
│   ├── <category>.md
│   └── topics/<topic-slug>.md
├── local/
│   ├── global.md                    # 当前机器的全局记忆
│   ├── project.md                   # 当前机器的项目记忆
│   ├── groups/<group-slug>.md
│   └── links/<name>-<hash>.md
└── .manifest.json
```

只写出非空文档；每个已附加分组都会生成 `members.md`。主题与引用目录使用小写 ASCII slug；非 ASCII、冲突或保留名称的主题回落为 `topic-<哈希>`，引用目录名为规范化项目名加哈希前缀。本机记忆不会混入便携文档。引用目录只包含来源项目自身生效的便携核心记忆（单向一跳），不包含其分组、模板、会话或传递引用。

**路由规则。** 每条生效核心记忆同时具有一个作用域和本机/便携属性。项目自有记忆进入 `project/`，分组作用域记忆进入 `groups/<slug>/`；便携记忆无 `topic` 时写入 `<scope>/<category>.md`，有 `topic` 时写入 `<scope>/topics/<slug>.md`。本机记忆统一聚合到对应作用域的 `local/` 单文件，文件内按分类或专题分组。被引用的公共模板嵌入引用它的作用域文档（分组引用优先于项目引用；全局模板仅在开启 `scopes.allow_global_read` 时适用）。全局便携条目及全局引用的模板独立存放时使用 `global/`，当前机器的全局本机条目写入 `local/global.md`。引用条目带只读标记与来源项目信息。

**索引模式。** 投影会为 `index.md` 选择三种布局之一：

- **紧凑（compact）**：项目有 1–6 条可见核心记忆，且没有专题、分组、引用或本机条目时，可在配置预算及 120 行、4000 字节以内将全部记忆写入 `index.md`。没有记忆和其他作用域时只显示项目名。
- **混合（hybrid）**：开启选择性内联后，先按索引总预算放入完整的全局文档。再依次选择当前项目、分组和单向引用文档，分别受 `inline_doc_max_entries`（默认 6）和 `inline_doc_max_bytes`（默认 3072 B）限制，引用来源轮流分配。各作用域内严格按偏好、规范、操作、踩坑、概览、架构、契约、专题的顺序选择。同类文档先按体积从小到大排序，体积相同时按路径排序。
- **拆分（split）**：没有文档符合条件或任一选择性内联上限为 0 时，全部条目独立存放。本机文档和 `members.md` 始终独立存放。

索引依次展示全局、当前项目、分组、单向只读引用和本机。全局为默认，项目特例优先。一级标题是项目名，二级标题是作用域，三级标题用于分类、专题、引用来源和更多文档。短条目使用加粗标题和列表，长条目在加粗标题下保留原文。全局和项目条目各自决定是否内联，外置时分别使用独立路径。

搜索、预览和草稿预测共用同一份规划。内联条目的路径为 `index.md`。独立文档显示路径、可读名称及每个作用域最多五个标题提示。`projection.index_max_lines`（40–500，默认 200）和 `projection.index_max_bytes`（2048–32768 B，默认 12288 B）限制索引大小。预算紧张时先缩减关键词，省略路径时明确提示。工作区导入沿用目标机器的策略。

`ghostmem inject` 从数据库实时读取已生效的便携核心记忆。启动时优先选取当前项目的偏好和规范，再按授权补充全局默认值、分组和模板。每条正文完整保留，仅在有便携条目未展开时提示通过索引或 `memory_search` 补查。直接引用项目只展示导航信息。启动注入跳过 `mcp-only` 绑定，手动运行时显示 MCP 提示。安全围栏和提示合计最多 120 行、5700 B，查询预算为 300 ms。

Claude Code 在 `UserPromptSubmit` 时按当前请求召回最多两条项目规范和两条操作经验。已有安装可重新执行 `ghostmem init --agents claude` 注册。该 Hook 仅在本地读取请求，查询当前项目已生效的便携核心记忆，跳过超长条目和 `mcp-only` 绑定，沿用现有 Hook 开关。需要补查或读取历史对话时使用 MCP。

遇到 Git 已跟踪路径、用户已有的未托管文件（包括未跟踪 `.ignore`）、符号链接或同仓库其他 worktree 冲突时，GhostMem 不会覆盖或隐藏用户文件，而是自动降级到更安全模式或中止发布并给出提示（可查看 `stderr` 与 `ghostmem status`）。请勿直接手工修改投影生成的 Markdown 文件；被修改的文件会被安全保留，移走后执行 `ghostmem sync` 即可恢复同步。

### 多项目 Group 共享与 Worktree

```sh
ghostmem group create platform --description 'Web 和移动端共用支付接口。'
ghostmem project edit payments --description '负责结算、支付和支付回调。'
ghostmem group add platform --project payments
ghostmem add --group platform --title '接口兼容' --content '保持 v1 接口字段向后兼容。'
ghostmem link /path/to/another-worktree --project payments
ghostmem group remove platform --project payments
ghostmem unlink /path/to/another-worktree
```

Project 与 Group 均采用不可变 UUIDv7 身份标识。对曾解绑的目录使用 `--project NAME_OR_ID` 重新链接即可无缝保留历史记忆与会话归属。支持 `group rename OLD NEW`、`group list` 与 `group delete NAME`；删除后重新创建同名 Group 会分配全新的 UUID，绝不会错误继承旧 Group 的历史记忆。嵌套 Git 仓库需单独授权。工作树可以通过自动接入或 `ghostmem link` 绑定到原项目并生成独立投影。

每个分组的 `.memory/groups/<slug>/members.md` 位于索引和文件预览的分组入口，展示协作关系、成员职责、可用的规范化仓库地址及本机绑定目录。项目视图将「当前项目」置顶。MCP-only 项目可通过 `memory_context` 查看相同的拓扑，范围限于授权项目所属分组。便携导出不包含绑定目录。

可使用 `group edit --description`、`link --description` 或工作区的分组和项目详情维护说明。传入空说明可清除已有内容。

## 项目级单向记忆引用

`web → payments` 表示 `web` 可以只读使用 `payments` 自身的生效核心记忆，范围包括可移植记忆和当前机器的本机记忆。情景记忆、对话记录、候选、历史版本、来源项目的分组与模板、间接引用及其他机器的本机记忆均不共享。

```sh
ghostmem project link-memory payments --project web
ghostmem project list-links --project web
ghostmem project list-links --incoming --project payments
ghostmem search checkout --project web --scopes linked
ghostmem project unlink-memory payments --cwd /path/to/web
```

CLI 支持项目名和 UUID，尚未绑定目录的项目也可参与引用。在 **项目目录 → 项目详情 → 项目引用**，可使用「选择已有项目」接收核心记忆，或用「链接给已有项目」把当前项目的核心记忆共享给所选项目。两处均支持多选，可直接查看预览、取消引用或取消分享。解绑目录会保留项目及其引用。`ghostmem project delete NAME` 会显示删除项目涉及的关系，使用预览中的 `--apply CONFIG_HASH` 才执行删除。

MCP 默认搜索直接引用的项目，使用 `scopes: ['linked']` 可仅检索引用来源。结果保留原始项目 ID，并标记来源和只读。按记忆 ID 读取适用相同授权。引用内容在来源项目中维护，短文档可内联至 `.memory/index.md`，外置文档位于 `.memory/links/<名称>-<哈希>/`。本机引用记忆位于 `.memory/local/links/<名称>-<哈希>.md`。取消引用后，后续请求立即失去该读取授权。用户修改、被 Git 跟踪或目录当前不可访问的投影文件会报告清理冲突或待处理状态。

工作区导出保留逻辑引用关系和可移植记忆。执行 `ghostmem import FILE --dry-run` 可预览关系及其开放的核心记忆数量，包括目标工作区已经存在的本机记忆。新增关系需使用 `--allow-project-links` 或在 Web 导入中单独勾选确认。如需按预览哈希应用，先使用 `--dry-run --allow-project-links`，再以 `--allow-project-links --expected-plan-hash HASH` 应用。便携包中的核心记忆按七个标准分类 ID 校验。导入预览会提示领域专题建议，并保留原值。

## 公共记忆模板

```sh
ghostmem template presets
ghostmem template install frontend
ghostmem template create '代码审查规范' --slug code-review --description '跨项目共享审查规则'
ghostmem template attach frontend --project payments
ghostmem template attach frontend --group platform
ghostmem template attach frontend --global
ghostmem add --template frontend --title '状态与数据流隔离' --content '服务端数据交给查询缓存管理。'
ghostmem template detach frontend --project payments
```

模板记忆固定为核心 L1（`scope_type: template`，支持 `portable` / `machine`）。分组引用的模板嵌入该分组文档。同一模板按分组、项目、全局的优先级归入对应作用域。文档标注模板来源，重命名会更新标注。取消引用会移除该引用带来的条目，删除模板会清理配置引用。`template create/rename/delete` 与 `attach/detach` 也可在页面 **记忆中心 > 公共模板** 操作，并带配置哈希并发校验。

内置 4 套中文预设（`ghostmem template presets` / `template install <slug|all>`）：

| 预设 | 内容 |
| --- | --- |
| `frontend` · 前端开发规范 | 状态与数据流隔离、组件职责与交互边界、异步请求与错误处理 |
| `backend` · 后端服务规范 | 输入校验与错误模型、数据库事务与幂等性、日志脱敏与可观测性 |
| `api-design` · API 设计契约 | 统一响应与错误码、版本兼容与分页约定、鉴权与幂等请求头 |
| `engineering-basics` · 通用工程与 Git 规范 | 变更范围与最小提交、自动化验证门禁、密钥与配置安全 |

## 客户端接入与 MCP 配置

运行 `ghostmem ui`，打开 **系统 > Agent 接入**。

1. **选择告知方式。** `global`（推荐、默认）在已接入 Agent 的系统级文件写入精简说明，无需修改项目文件。`project` 在已链接且启用投影的项目根目录维护 `AGENTS.md` 标记块，在全局和 MCP 共用的六条指引后补充项目名和所属分组。只有内容变化时才写盘，新建文件在确认 Git 工作树安全时自动加入本地忽略规则。两种方式共用同一份双语数据源：启动记忆缺失或不完整时，Agent 先读 `.memory/index.md`，执行项目流程前确认相关偏好和规范，已读信息足够时无需重复检索，本地结果不足或项目为 `mcp-only` 时用 `memory_search`，查历史对话时指定 `layers: ["transcript"]`，所有新增与修订通过 GhostMem MCP 处理，严禁直接创建、编辑或删除 `.memory/` 文件；归档与删除仍由用户在 CLI 或 Web 页面显式操作。
2. **打开需要的 Agent 接入开关。** GhostMem 会自动配置 MCP、受支持的 Hooks 和所选告知方式。Cursor 和 Claude Desktop 在全局模式使用内置 MCP 引导。关闭开关会移除 GhostMem 写入的配置。只要 Gemini CLI 和 Antigravity 中任意一个还在接入，就会保留共享的全局指令块。

CLI 使用同一个 `integration.instruction_mode` 设置。省略 `--agents` 时选择 Claude Code、Gemini CLI 和 Codex CLI，`all` 选择全部 11 个客户端。配置文件需使用严格 JSON，Hook 命令使用绝对路径。 接入时可用 `ghostmem init --instructions global` 或 `ghostmem init --instructions project` 选择告知方式。

```sh
ghostmem config get integration.instruction_mode
ghostmem config set integration.instruction_mode project  # 或 global
ghostmem init --agents opencode,pi --dry-run
ghostmem init --agents opencode,pi
ghostmem init --agents opencode --uninstall
ghostmem init --backups
ghostmem init --rollback <backupId>
```

接入、关闭与切换前，GhostMem 会将受影响的文件备份至 `~/.ghostmem/client-backups/`（或 `$GHOSTMEM_HOME/client-backups`）。模式切换将设置与说明文件合并至一份备份。回滚恢复原文件的字节和权限，并删除该操作新建的文件。

| Agent / MCP 客户端 | 接入方式 |
| --- | --- |
| **Claude Code** | 用户级 MCP 配置、防注入围栏 `SessionStart`、`UserPromptSubmit` 与静默 `Stop` / `PreCompact` / `SessionEnd` 捕获（项目 JSONL 对话日志） |
| **Gemini CLI** | MCP、JSON 格式 `SessionStart`（`additionalContext`）与 `{}` 捕获响应（`AfterAgent` / `PreCompress` / `SessionEnd`）；支持 `~/.gemini/tmp/**/chats/*.json` 快照，缺少 `transcript_path` 时降级提示手动 `ingest` |
| **Codex CLI** | MCP TOML 配置、`SessionStart` 注入和实验性捕获 Hook。显式指定告知模式时用 `--experimental-hooks` 安装 Hook。在 Codex 中用 `/hooks` 检查并信任新钩子。 |
| **OpenCode** | `opencode.json` 中的 MCP 配置，`plugins/ghostmem.js` 在 OpenCode 2 的会话上下文中补充正文。 |
| **Pi** | `~/.pi/agent/mcp.json` 配置 MCP，`extensions/ghostmem.js` 在每轮重建系统提示时附上正文。支持 `PI_CODING_AGENT_DIR`。 |
| **ZCode** | 在 `~/.zcode/cli/config.json` 一次合并 MCP 与 `hooks.events.SessionStart`。支持 `ZCODE_HOME`。 |
| **Antigravity（`agy`）** | `~/.gemini/config/mcp_config.json` 和 `plugins/ghostmem/` 启动插件。 |
| **Cursor** | `~/.cursor/mcp.json` 和 `hooks.json` 的 `sessionStart`。 |
| **VS Code** | VS Code User `mcp.json` 和 GitHub Copilot 的 `~/.copilot/hooks/ghostmem.json`。用 `ghostmem init --agents vscode --copilot-hooks` 显式启用 VS Code 与 Copilot CLI 共用的钩子。 |
| **Claude Desktop** | 通过 MCP 和项目指令访问记忆。 |
| **DeepSeek Harness** | `ghostmem init --agents dsh` 安装 Cordis 插件。每个主 Agent 按会话目录挂载独立 MCP 并注入正文。 |

DeepSeek Harness 优先沿用已安装的配置。首次安装时优先选用已有的 `desktop` 配置，否则使用 `web`。通过 `GHOSTMEM_DSH_PROFILE` 选择配置，`DSH_HOME` 指定根目录。安装后重启客户端。已有安装可重新执行对应的 `ghostmem init --agents <别名>` 更新。

在 **系统 > Agent 接入** 或 CLI 中使用 `hooks.agents.<id>` 控制启动注入。`hooks.enabled` 控制所有 Hook，MCP 可独立使用。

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

### MCP 工具集

GhostMem 通过 stdio 暴露 6 个 MCP 工具：`memory_context`、`memory_search`、`memory_read`、`memory_save`、`memory_update`、`memory_review`。

无论项目是否已链接，`memory_context` 都在 `policies` 下返回 `allow_global_read` 和 `core_approval`。`memory_search` 支持按七个核心分类 ID 筛选。使用 `memory_update` 时传入记忆 ID 和要修订的字段，如 `category` 或 `topic`。

- `memory_search` 和 `ghostmem search` 先匹配全部词。无结果时，符合条件的查询在相同筛选范围内按词组放宽，并按 BM25 排序。中文用空格或标点分组，连续汉字按顺序整体匹配。纯英文至少三个词，去掉常见功能词后仍需至少两个不同的组，且不能全是数字。显式 FTS 运算符、命令参数、绝对路径及可识别的版本号和错误码保持严格匹配。可通过 `match: "strict"` 或 `--match strict` 强制要求全部词命中。Web 搜索测试显示实际执行的 FTS 查询。
- 按任务召回或补查时，使用 `match: "task"` 或 `ghostmem search "检查部署授权" --match task`。任务模式过滤常见词和独立数字，最多取 64 个不同关键词，按 BM25 分别排序，再轮流返回规范、操作、背景和所选历史层的结果。简短补查中，若有具体关键词，会保留 `calendar` 等对象词。最多八组相邻英文短语单独排序，用于提升相关关键词结果的排名。缺少信息时，用已知对象和缺失项的关键词补查，必要时换用更具体的关键词。执行前核对原文。要求全部词命中时用 `strict`。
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

通过 MCP 新增的项目级 `episodic` 记忆立即生效。在系统设置中选择 MCP 核心记忆审核策略，或执行 `ghostmem config set scopes.core_approval preferences`。`scopes.core_approval` 对 `memory_save` 和 `memory_update` 采用同一套规则。

| 模式 | 核心记忆直接生效的条件 |
| --- | --- |
| `agent`（默认） | Agent 提交的核心记忆可直接生效，无需用户明确确认。 |
| `all` | 用户明确确认（`user_confirmed: true`），且未引入新专题。 |
| `preferences` | 满足 `all` 的条件，且分类为 `preferences`。修订前后的分类都必须为 `preferences`。 |
| `none` | 所有核心记忆增改均需人工审核。 |

所有模式下，`needs_review: true`、`user_confirmed: false` 或 `confidence < 0.7` 均会触发人工审核。目标作用域内没有该专题的可见生效核心记忆时，视为新专题。直接生效的写入会触发投影同步，用户明确确认时记录 `user_explicit`，其余情况记录 `agent_auto`。启发式提取始终生成待审核的 `candidate`。公共模板由人工维护。MCP 的 `memory_review` 只读列出候选。Agent 应简洁忠实地保留用户原意。

## 本地数据管理与安全边界

`~/.ghostmem/config.yaml` 是活动项目、目录绑定、Group 成员关系与策略配置的唯一真源，支持手工编辑或通过 `ghostmem config show` / `validate` / `get <key>` / `set <key> <value>` 管理。手工编辑配置对新请求立即生效；若 Daemon 未运行，请执行 `ghostmem sync` 清理或同步本地 `.memory/` 文件。`ghostmem inject` 始终实时查询当前有效配置与数据库，不信任可能过期的磁盘索引文件。

使用 `ghostmem --version` 查看产品版本。SQLite 数据库要求 `user_version = 1`、`renderer_version = 1` 且具备全部 schema 1 必需表。CLI 和 MCP 会拒绝版本不符或缺表的数据库，`ghostmem inject` 会静默跳过。

`background_agent` 校验提供方（`auto`、`pi`、`claude`、`codex`、`opencode`、`gemini`）、可选模型格式与 30–3600 秒超时。`imports.default_directory` 仅允许空值或真实存在的规范目录，且拒绝 `/` 与 `GHOSTMEM_HOME`。`maintenance` 校验间隔、作用域模式及存在且不重复的项目/分组 ID；相互约束的字段可用 `ghostmem config set maintenance '<JSON 对象>'` 原子更新。三段配置均可通过 `ghostmem config get <key>` 读取，并与 Web UI 共用同一校验 API。

- `ghostmem doctor --rebuild`：重建两张 FTS5 索引并校验 SQLite 完整性。
- `ghostmem backup [directory]` 创建完整同机备份，包含 `memory.db` 在线快照、`config.yaml`、`machine.json` 和 `manifest.json`（`version: 1`）。请妥善保管，待处理的 inbox 事件不在备份范围内。
- `ghostmem export --all` 将工作区便携包写入标准输出。指定新文件名即可保存到磁盘。

**安全说明**：GhostMem 是本地单用户工具。同一操作系统用户下的恶意进程仍可直接读取 `~/.ghostmem/memory.db` 或修改文件权限；`.memory/` 的 `0444` 只读权限用于防误改，并非操作系统级强制隔离。敏感信息脱敏为尽力而为机制，请避免主动导入明文凭据。围栏标明记忆内容的边界。Agent 在本次授权范围内应用相关规则和偏好。SQLite `WAL + synchronous=NORMAL` 可可靠抵御进程崩溃，但突发断电可能回滚最近尚未 checkpoint 的事务。

## 本机记忆（`locality: portable | machine`）

GhostMem 将 **scope**（`project` / `group` / `global`）与 **locality**（`portable` / `machine`）视为两个正交维度。每条记忆只有一个作用域和一个 locality：

- **`portable`**（手工写入默认值）：可跨机器共享并随工作区便携包导出，不绑定任何机器 ID。
- **`machine`**：在服务端绑定到 `~/.ghostmem/machine.json` 中的机器身份（`machine_id` 与可编辑的 `label`）。只有解析到同一机器 ID 的进程才能列出、检索、读取、注入、投影、审核它。L3 对话、转录来源、提取任务以及自动生成的 L2 `session_summary` 始终为本机记忆。

```sh
ghostmem machine show
ghostmem machine label mac-studio-a
ghostmem add --cwd /path/to/repo --title '外接盘路径' \
  --content '大数据集统一放在 /Volumes/example/datasets。' \
  --tier core --locality machine
```

使用 `--locality machine` 创建本机记忆。本机核心记忆只在所属机器上聚合到 `.memory/local/project.md` 和 `.memory/local/groups/<slug>.md`。便携核心记忆按项目或分组归入七个分类（`overview`、`architecture`、`conventions`、`operations`、`contracts`、`pitfalls`、`preferences`），设置 `--topic` 时归入对应范围的 `topics/`。`preferences`（工作偏好）涵盖工作流、回复风格、Git 提交和协作习惯。开启 `scopes.allow_global_read` 时，便携全局核心记忆优先在索引中展示完整正文，外置时使用 `global/`。同一机器的全局本机记忆汇入 `.memory/local/global.md`，分组预览仍保持分组范围。`ghostmem search` 支持按 `--category` 和 `--topic` 筛选，`.memory/index.md` 优先展示偏好和规范。

核心记忆的分类 ID 必须精确匹配，区分大小写，首尾不能有空格。新增时省略 `category` 默认使用 `conventions`，更新时省略则沿用原分类。项目级 `episodic` 记忆可使用 `debug` 等自定义分类。将其移至非项目作用域时会升级为核心记忆，必须显式指定核心分类。自动生成的 `session_summary` 禁止通过移动升级。

分类按知识类型选择。操作步骤、发版与运维 SOP、常用命令、工具链、环境配置和脚本用法归入 `operations`（操作与工具）。领域专题默认留空，仅用于值得跨分类聚合的长期业务、功能或子系统，如 `payment`、`auth`、`servers`。零散关键词用标签。写入和导入预览遇到 `decisions`、`rules`、`playbooks`、`project-map` 等文档类型时会给出建议。网页可一键切换分类并清空领域专题，也可原样保存。

**启发式提取与人工审核**：在 `ingest` 与 Hook 驱动的提取过程中，候选文本若包含本机信号（例如 `/Volumes/`、`/private/`、`/var/folders/`、`/tmp/`、Windows 盘符、`本机` / `这台机器` / `此设备`、`localhost:<port>` / `127.0.0.1:<port>` / `[::1]:<port>`）会被提议为本机记忆；自动摘要与 L3 对话始终为本机记忆。对于新提案，人类审核可通过 `ghostmem review --approve <id> --locality portable|machine` 覆盖提议的 locality；修订提案继承原 locality。`ghostmem update <id> --locality portable|machine`（以及管理页面的 Copy locality 操作）会创建独立记忆，而不是静默切换既有记录的 locality。启发式规则仅用于提取候选分类：**portable 是数据模型与 locality 语义上的保证，GhostMem 不声称能够识别用户或 Agent 主动写入 portable 自由文本中的路径或机器专属细节**；审核时的显式覆盖是兜底手段。

### 迁移便携工作区

`config.yaml` 预留 `workspace: { id: default, name: default }`。每套安装使用一个工作区，`doctor` 和 MCP `memory_context` 会返回工作区身份。

```sh
ghostmem export --all workspace.json
ghostmem import workspace.json --dry-run
ghostmem import workspace.json --on-conflict skip
```

`WorkspaceBundle v1`（`bundle_version: 1`）包含逻辑项目、分组、模板、引用关系以及生效中的便携笔记和规则。每个项目都包含 `linked_projects` 数组，无引用时为空数组。便携包排除目录绑定、机器 ID、本机记忆、自动摘要和对话记录。检测到凭据或本机路径时，导出和导入会终止。CLI 和 Web 导出均以 UTF-8 编码计量，上限为 16 MiB。超过 1 MiB Web 请求上限时请用 CLI 导入，CLI 支持最大 16 MiB 的便携包。

导入会增量合并分组关系与模板引用，保留目标绑定和本机策略，重复导入同一份包不会改动数据。新项目可在首次使用 MCP 时通过 Git 远端自动绑定，也可执行 `ghostmem link <path> --project <id>`。`--on-conflict update` 可更新符合条件的同 ID 记忆和实体元数据。跨工作区 ID 导入须显式指定 `--allow-cross-workspace`。

## 本地 Web 管理页面（`ghostmem ui`）

```sh
ghostmem ui [--host 127.0.0.1] [--port 37777] [--no-open] [--no-auth] [--allow-root <dir>...]
# 可选显式开放到可信局域网：
ghostmem ui --host 0.0.0.0
```

`ghostmem ui` 启动独立生命周期的本地管理页面进程（不提供 `daemon --ui`；关闭 UI 不会停止 daemon，停止 daemon 也不会关闭 UI）。默认只监听 `127.0.0.1` 并开启令牌与会话权限校验（`ui.auth: true`）；`--host 0.0.0.0`（仅建议可信局域网）与 `--no-auth` / `ghostmem config set ui.auth false`（关闭令牌/会话/CSRF 校验，适合受信任的个人设备，允许直接打开和刷新页面，可用 `--auth` 临时强制开启）均为显式可选参数，启动时会打印安全提示。`--port 0` 选择临时端口，`--no-open` 阻止自动打开浏览器，可重复的 `--allow-root <dir>` 限制页面允许链接的目录（已绑定的项目目录仍然允许）。终端会打印一次性启动地址，例如 `http://127.0.0.1:37777/#token=...`（关闭权限校验时打印无令牌直连地址）。

使用以下命令，可在每个 GhostMem 数据目录下常驻一个托管 UI 实例。

```sh
ghostmem ui start --port 37777 --no-open
ghostmem ui status
ghostmem ui restart --no-open
ghostmem ui stop
```

`ui start` 默认后台启动并返回 JSON。重复启动会返回当前状态和 `alreadyRunning: true`。开启认证时，从首次启动结果中的 `launch` 打开一次性地址。`ui status` 提供访问地址和日志路径，凭据仅随本次启动返回。`ui restart` 默认沿用当前监听地址、实际端口、认证设置和允许目录，显式传入的参数优先。可用 `--port 0` 重新选取临时端口，或用 `--auth` / `--no-auth` 更新认证设置。`ui start --foreground` 可在前台运行托管实例，直接执行 `ghostmem ui` 仍是独立的前台启动方式。

页面左侧菜单按业务分组：顶部直达 **概览**；**记忆中心** 包含 **记忆库 / 搜索测试 / 待审核 / 记忆整理 / 批量导入 / 公共模板 / 对话归档**；**工作区** 包含 **项目目录 / 项目分组**；**系统** 包含 **Agent 接入 / 系统设置**。顶部面包屑与页面空状态、引导跳转文案使用同一套名称。

1. **概览**：daemon 状态、inbox 深度、项目/分组数量、待审核候选、可见记忆、任务与投影状态。
2. **记忆中心 > 记忆库**：顶部一级来源分段切换 **全部 / 手动设置（用户主动设定）/ 程序添加（Agent MCP 写入与自动提取，仅限项目/分组作用域）**；作用域筛选覆盖 全部 / 全局 / 分组级 / 项目级（公共模板归属 **公共模板** 页，可在记忆库直接引用），并可叠加分类、领域专题、项目、层级、存储方式、状态与全文搜索。列表行与详情抽屉元数据展示来源标签（`manual` → 手动、`mcp` → MCP 写入、`heuristic` → 自动提取、`import` → 导入）；后端 `GET /api/memories?origin=manual|auto` 支撑该筛选，未知值返回 `400`。
3. **记忆中心 > 搜索测试**。以所选项目的 MCP 视角或全部工作区管理视角运行只读 `memory_search`。可筛选层级、作用范围、分类和领域专题，选择正文或摘要，并查看 FTS 分词、耗时、投影路径和原始结果。会话检索仅在项目视角可用。
4. **记忆中心 > 待审核**：查看与批准/拒绝候选，为新提案调整 `portable` / `machine`、目标级别、分类与领域专题，侧边栏保留未处理计数红点徽章。
5. **记忆中心 > 批量导入**。选择目标作用域，扫描默认目录、允许根内的其他目录或受管临时目录。可将文件拖入临时目录，也可在页面上传或粘贴文本。扫描会将脱敏片段发送给所选模型。查看覆盖报告与相似记忆，编辑草稿并确认入库后自动刷新投影。目录扫描会跳过 GhostMem 状态目录，包括其他会话的上传文件。临时目录保留 7 天。导入或整理时若模型调用中断，覆盖报告会标明批次，需手动发起新扫描才能重试。

**记忆中心 > 记忆整理**。可立即整理、从项目详情页单独整理项目，或由 daemon 按计划扫描全部作用域或指定项目和分组。GhostMem 在本地识别精确重复，按作用域、存储方式和层级生成临时脱敏快照目录。后台 Agent 可自由检索索引，按需读取编号记忆。各提供方使用原生只读工具配置，工作目录本身无法限制对宿主机绝对路径的读取。

手动整理默认允许项目分组按需查阅源码。可取消勾选，或向 `POST /api/maintenance/run` 传入 `inspectRepository: false`，仅整理快照。定时整理和全局、分组、模板作用域始终只使用快照。GhostMem 在 UI 授权根目录内查找唯一有效的项目真实目录，派发前再次核验。目录缺失、无权访问或存在多个有效目录时回退到快照。派发过程中授权发生变化时中止调用。已有活跃任务时，响应通过 `reused` 标明复用，并返回该任务的 `inspectRepository` 设置。

Agent 在快照目录先读记忆，仅在事实疑似过时或相互冲突时定向查看少量相关文件。源码片段可能发送给所选模型。敏感文件和投影目录通过提示词排除。OpenCode 限制外部目录访问，Claude 使用 `--add-dir`，Pi 支持绝对路径读取。macOS 上可用 `sandbox-exec` 时会保护项目免受写入。只读工具和提示词提供有限的隔离。覆盖报告的 `repoInspected` 表示该组已启用查阅权限。

**AI 代码库调研**。在待审提案中点击「AI 调研代码库」，选择获准访问的本机绑定目录，可补充核查问题。Agent 使用只读工具直接查看真实仓库，GhostMem 将提示词和临时认证文件放在仓库外，并核验相对路径、行号与文件指纹。工具限制由 CLI 提供，模型可能收到代码片段。

同一整理运行、绑定、提供方和模型下，pi、claude、opencode 可跨提案和追问复用私有原生会话。每条提案独立保存报告历史，重置会清空该共享会话及全部报告。使用 Pi 调研真实仓库需要 macOS 上可执行的 `/usr/bin/sandbox-exec` 提供写入保护。在 Linux 或缺少该保护时，指定 Pi 会返回 `unsafe_provider`，`auto` 会跳过 Pi 并选择可用的 Claude 或 OpenCode。Pi 仍可用于批量导入和临时快照整理。Codex 和 Gemini 的调研请求会在派发前拒绝。「按建议预填并审阅」只打开草稿，须人工确认才会写入。本机 `--no-auth` 模式也可调研，仍校验请求来源与目录权限。

**后台 CLI 支持范围**。批量导入使用无工具的 `stdin` 模式，支持 pi、Claude、Codex、OpenCode 和 Gemini。记忆整理使用 `explore-readonly`，仅支持 pi、Claude 和 OpenCode。Codex 的只读模式无法证明已禁用通用 Shell，Gemini 的排他文件工具白名单尚未验证。整理时自动选择会跳过这两项，固定选择会在派发前报错。

按轮查看整理摘要和编号化操作清单，逐条编辑并确认合并或更新、软归档记忆，或并排比较冲突并选择处理方式。只有无竞争的分类、专题和标签调整可安全批量批准。**全部忽略**仅处理本轮剩余建议，保留原记忆、历史版本和投影。项目聚焦时，只有原始范围仅含当前项目的运行可直接全部忽略。混合运行须先切换到全部范围。即使只剩失效或不可见的建议，也可清理本轮。
6. **记忆中心 > 公共模板**：导入 4 套内置预设、新建/编辑/删除模板、管理全局/分组/项目引用与模板核心记忆。
7. **记忆中心 > 对话归档**：查看当前机器会话、去噪轮次与自动摘要；其他机器的会话与证据绝不会返回。
8. **工作区 > 项目目录**：在允许根目录内链接/解绑目录、查看绑定与投影状态，并以文件树 + 阅读/Markdown 原文双视图预览聚合后的 `.memory/` 文档。 投影预览使用 `GET /api/projection-preview`。
9. **工作区 > 项目分组**：创建/重命名/删除分组、管理成员项目与模板引用，并以文件树预览组内聚合文档。
10. **系统 > Agent 接入**。选择告知方式，一键接入 10 类客户端，预览配置、控制 Hook 并回滚备份。
11. **系统 > 系统设置**。配置后台执行 Agent、模型、超时和默认导入目录。编辑策略和机器标签，下载工作区便携包，预览并确认导入，或创建完整备份。`GET /api/export?scope=workspace` 下载 `ghostmem-workspace-v1.json`。

**安全边界**：

- **默认仅回环 + 精确 Host/Origin**：默认只绑定 `127.0.0.1`，仅接受 `Host: 127.0.0.1:<port>`。显式传入 `--host 0.0.0.0` 时，允许的 Host 仅扩展为 `localhost:<port>` 与本机局域网 IP，任意其他 Host/Origin 仍返回 `403`。`POST`/`PATCH`/`DELETE` 等变更请求必须携带完全一致的 Origin（否则 `403`）与 `Content-Type: application/json`（否则 `415`），请求体上限 1 MiB。
- **URL fragment 一次性 bootstrap token**：启动地址在 URL fragment 中携带随机令牌（`#token=...`），有效期 120 秒。fragment 不会随 HTTP 请求发送，前端会立即用 `history.replaceState` 将其从浏览器历史中清除。`POST /api/auth/bootstrap` 只能兑换一次，重复兑换同一 token 返回 `401`。
- **Cookie + 内存会话证明 + CSRF**：bootstrap 设置 `HttpOnly; SameSite=Strict` Cookie，并返回只驻留页面 JavaScript 内存的 `sessionProof` 与 `csrfToken`。需要认证的 API 调用必须同时携带 Cookie 与 `X-GhostMem-Session: <sessionProof>`（仅带 Cookie 返回 `401`）；变更请求还必须携带 `X-GhostMem-CSRF: <csrfToken>`（缺失或错误返回 `403`）。页面刷新会丢失内存证明，且刻意禁用仅凭 Cookie 恢复凭据：请重启前台 UI，或用 `ghostmem ui restart` 重启托管实例，获取新的一次性启动地址并重新认证。重启服务会同时使 token 与全部会话失效。
- **严格 CSP 与安全渲染**：HTML/JS/CSS 响应头包含 `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`，以及 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`。前端无内联脚本、不使用 `innerHTML`，所有值通过 DOM 文本接口渲染。工作区导入仅接受经过校验的 JSON 便携包，确认导入前需生成有效预览。

工作区便携包的测试位于 `test/workspace-bundle.test.ts`。构建后可运行 `node scripts/verify-opencode-workspace.mjs`，验证两个 Git 仓库的真实 OpenCode MCP 连接并生成 `artifacts/verification.json`。有可用的隔离本地模型时，脚本还会验证工具调用。

## 相关文档与开源协议

- [架构设计（英文）](./docs/ARCHITECTURE.md)
- [开发路线图（英文）](./docs/ROADMAP.md)
- [贡献指南（英文）](./CONTRIBUTING.md)
- [变更日志（英文）](./CHANGELOG.md)
- [MIT 开源协议](./LICENSE)
