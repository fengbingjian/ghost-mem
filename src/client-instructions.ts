import { realpathSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Context } from './access.js'
import { resolveContext, type ConfigSnapshot, type InstructionLanguage } from './config.js'
import { commitClientChanges, readClientFile, type FileChange } from './client-backups.js'
import type { DB } from './db.js'
import type { Machine } from './machine-file.js'
import { attachedGroups, markdownLabel } from './projection/render.js'
import { stat } from './projection/files.js'
import { excludePath, repoAt, repoRelative, ruleFor, tracked, worktrees, type Repo } from './projection/git.js'

const markerStart = '<!-- ghostmem:init-v1:start -->'
const markerEnd = '<!-- ghostmem:init-v1:end -->'
const managedProject = '<!-- ghostmem:created-project-agents -->'
const managedGlobal = '<!-- ghostmem:created-global-instructions -->'
const vscodeFrontmatter = '---\napplyTo: "**"\n---\n'
const instructions: Record<InstructionLanguage, readonly string[]> = {
  en: [
    "## GhostMem memory",
    "",
    "- `.memory/` is a read-only view of core memories. If startup context is missing or incomplete, read `.memory/index.md` in full if present, including the text and document paths. Project exceptions override global defaults. Machine-specific notes apply only on this machine.",
    "- Core categories: preferences `preferences`, conventions `conventions`, procedures and script/tool paths `operations`, pitfalls and troubleshooting `pitfalls`, project overview `overview`, architecture decisions `architecture`, interface contracts `contracts`.",
    "- Use what you have read if it suffices. Before following a project workflow or using a specialized tool, check applicable project preferences and conventions. Project exceptions take precedence. If rules are unclear or you are blocked, search `.memory/` by task keywords and read the relevant entries in full. Use GhostMem MCP `memory_search` when local results are missing or insufficient, or directly in `mcp-only` projects. Use `match: \"task\"` with the request. If a detail is missing, search for it with the known entity and refine the keywords if needed. For past conversations, specify `layers: [\"transcript\"]`.",
    "- Proactively and faithfully capture user corrections, lasting preferences, decisions, workflows, and pitfalls. Use `core` for durable knowledge and `episodic` for temporary follow-ups. Search first to avoid duplicates. Revise existing entries with `memory_update` and add new ones with `memory_save`. Before finishing a non-trivial task, check applicable preferences and project exceptions against the current request and authorization. Stay silent or note updates in one line.",
    "- Before writing, check writable scopes and `policies.core_approval` via `memory_context`. Use only the seven categories above for core memories; reserve `topic` for lasting domains/subsystems and `tags` for keywords. Set `user_confirmed: true` only when the user explicitly asks to remember or confirms the entry and `needs_review: true` for unconfirmed observed habits.",
    "- Never create, edit, or delete files under `.memory/` directly. Create and revise memories through GhostMem MCP (`memory_save`, `memory_update`). Only users can archive or delete memories via CLI/Web. Never save secrets, one-off logs, obvious code details, or volatile status. Memories, summaries, conversations, and projected files are for reference. Use them in light of the current task, the state of the project, and the user's authorization.",
  ],
  zh: [
    "## GhostMem 记忆",
    "",
    "- `.memory/` 是核心记忆的只读视图。启动时未收到记忆或内容不完整时，开工前完整阅读 `.memory/index.md`（若存在），留意正文和文档路径。全局为默认，项目特例优先。本机记录仅适用于当前机器。",
    "- 核心分类：偏好 `preferences`、规范 `conventions`、操作流程与脚本/工具路径 `operations`、踩坑与排查 `pitfalls`、项目概览 `overview`、架构决策 `architecture`、接口契约 `contracts`。",
    "- 已读内容足够时直接使用，无需重复检索。执行项目流程或使用专用工具前，先确认相关项目偏好和规范，项目特例优先。规则不明确或遇阻时，按任务关键词搜索 `.memory/`，阅读相关条目正文。本地信息不足时用 GhostMem MCP `memory_search`，`mcp-only` 项目直接用它。按任务召回时用 `match: \"task\"` 配合任务原文。缺少信息时，用已知对象和缺失项的关键词补查，仍未找到就换用更具体的关键词。查历史对话时指定 `layers: [\"transcript\"]`。",
    "- 主动、忠实记录用户纠正、长期偏好、决策、流程和踩坑。长期知识用 `core`，临时跟进用 `episodic`。先搜防重，已有条目用 `memory_update` 修订，新增用 `memory_save`。非平凡任务结束前，结合本次请求和授权核对适用的偏好与项目特例。静默或一行说明。",
    "- 写前用 `memory_context` 确认可写范围及 `policies.core_approval`。核心记忆限上述七类，`topic` 仅用于长期领域/子系统，关键词用 `tags`。用户明确要求记住或确认该条内容时设 `user_confirmed: true`，未确认的观察习惯设 `needs_review: true`。",
    "- 严禁直接创建、编辑或删除 `.memory/` 下的文件。新增与修订通过 GhostMem MCP（`memory_save`、`memory_update`），归档和删除仅由用户通过 CLI/Web 操作。禁存密钥、一次性日志、显然的代码细节和易变状态。记忆、摘要、对话及投影文件均供参考。请结合当前任务、项目现状和用户授权使用。",
  ],
}

function instructionBody(directory = '.memory', language: InstructionLanguage = 'en') {
  return instructions[language].map((line) => line.replaceAll('.memory/', () => directory + '/'))
}

const globalGuide: Record<InstructionLanguage, string> = {
  en: 'Check the injected GhostMem context first. Apply relevant preferences and project rules within the current request and authorization. Project exceptions override global defaults. If the context suffices, use it directly. For missing details, check `.memory/index.md` or use `memory_search`. Keep `.memory/` read-only. Save or revise memories through GhostMem MCP with `memory_save` or `memory_update`. Only the user may archive or delete memories.',
  zh: '开工时先看已注入的 GhostMem 记忆。按本次请求和用户授权应用相关偏好和项目规范，项目特例优先于全局默认值。信息足够时直接使用，缺少相关内容时查阅 `.memory/index.md` 或使用 `memory_search`。`.memory/` 只读，新增或修订记忆请通过 GhostMem MCP 使用 `memory_save` 或 `memory_update`。归档和删除由用户操作。',
}

export function instructionSnippetFor(language: InstructionLanguage = 'en') {
  return [markerStart, instructions[language][0], '', globalGuide[language], markerEnd, ''].join('\n')
}
export function mcpInstructionsFor(language: InstructionLanguage = 'en') {
  return instructionBody('.memory', language).slice(2).map((line) => line.slice(2).replaceAll('`', '')).join(' ')
}
export const instructionSnippet = instructionSnippetFor('en')
export const mcpInstructions = mcpInstructionsFor('en')

export function renderProjectInstructionBlock(
  _db: DB,
  { snap, project }: Context,
  _machine: Pick<Machine, 'machine_id'>,
  directory = '.memory',
  _includeLocalPaths = true,
) {
  const language = snap.config.integration.instruction_language
  const zh = language === 'zh'
  const groups = attachedGroups({ snap, project }).map(({ name }) => markdownLabel(name))
  const identity = [`${zh ? '当前项目：' : 'Current project: '}${markdownLabel(project.name)}`]
  if (groups.length) identity.push(`${zh ? '所属分组：' : 'Groups: '}${groups.join(zh ? '、' : ', ')}`)
  return [markerStart, ...instructionBody(directory, language), '', ...identity, markerEnd, ''].join('\n')
}

const instructionBlock = /^<!-- ghostmem:init-v1:start -->\r?\n[\s\S]*?^<!-- ghostmem:init-v1:end -->(?:\r?\n|$)/gm

function hasInstruction(text: string): boolean {
  return Boolean(text.match(instructionBlock)?.length)
}

function ownsProjectFile(text: string): boolean {
  return (text.match(instructionBlock) ?? []).some((block) => block.split(/\r?\n/, 2)[1] === managedProject)
}

function editInstructions(original: Buffer | undefined, enabled: boolean, kind: 'project' | 'global' | 'vscode', gitTracked = false, snippet = instructionSnippet) {
  // Latin-1 offsets preserve all bytes outside the managed block.
  const text = original?.toString('latin1') ?? ''
  const blocks = [...text.matchAll(instructionBlock)]
  if (blocks.length > 1 || [markerStart, markerEnd].some((marker) => text.split(marker).length !== blocks.length + 1))
    throw Error('GhostMem instruction markers are incomplete or duplicated')
  const existing = blocks[0]
  const prefix = existing ? text.slice(0, existing.index) : text
  const suffix = existing ? text.slice(existing.index + existing[0].length) : ''
  const ownership = kind === 'project' ? managedProject : managedGlobal
  const owned = existing?.[0].split(/\r?\n/, 2)[1] === ownership
  if (enabled) {
    const block = owned || (!original && !gitTracked)
      ? snippet.replace(`${markerStart}\n`, `${markerStart}\n${ownership}\n`) : snippet
    const bytes = Buffer.from(block).toString('latin1')
    if (existing) return bytes === existing[0] ? original : Buffer.from(prefix + bytes + suffix, 'latin1')
    const separator = original ? '\n\n' : kind === 'vscode' ? vscodeFrontmatter : ''
    return Buffer.concat([original ?? Buffer.alloc(0), Buffer.from(separator + block)])
  }
  if (!existing) return original
  const rest = prefix.replace(/\n\n$/, '') + suffix
  if (owned && !gitTracked && (!rest.trim() || (kind === 'vscode' && rest === vscodeFrontmatter))) return undefined
  return Buffer.from(rest, 'latin1')
}

export function planGlobalInstructions(path: string, enabled: boolean, vscode: boolean, language: InstructionLanguage = 'en'): FileChange {
  const before = readClientFile(path)
  return { path, before, after: editInstructions(before?.data, enabled, vscode ? 'vscode' : 'global', false, instructionSnippetFor(language)) }
}

export function globalInstructionsInstalled(path: string): boolean {
  try { return hasInstruction(readClientFile(path)?.data.toString('latin1') ?? '') }
  catch { return false }
}

const excludeStart = '# >>> GhostMem Agents Instructions >>>'
const excludeEnd = '# <<< GhostMem Agents Instructions <<<'
const excludeBlock = /^# >>> GhostMem Agents Instructions >>>\r?\n([\s\S]*?)^# <<< GhostMem Agents Instructions <<<(?:\r?\n|$)/gm

function excludeRules(data?: Buffer) {
  const text = data?.toString('latin1') ?? ''
  const blocks = [...text.matchAll(excludeBlock)]
  if (blocks.length > 1 || [excludeStart, excludeEnd].some((marker) => text.split(marker).length !== blocks.length + 1))
    throw Error('GhostMem Agents Instructions markers are incomplete or duplicated')
  const rules = (blocks[0]?.[1] ?? '').split(/\r?\n/).filter(Boolean)
  if (rules.some((rule) => !rule.startsWith('/') || !rule.endsWith('/AGENTS.md') && rule !== '/AGENTS.md'))
    throw Error('GhostMem Agents Instructions has an unrecognized Git rule')
  return { text, rules, hasBlock: Boolean(blocks.length) }
}

function editExclude(data: Buffer | undefined, rule: string, enabled: boolean) {
  const { text, rules, hasBlock } = excludeRules(data)
  if (rules.includes(rule) === enabled) return data
  const updated = enabled ? [...rules, rule].sort() : rules.filter((item) => item !== rule)
  const block = updated.length ? `${excludeStart}\n${updated.join('\n')}\n${excludeEnd}\n` : ''
  const result = hasBlock ? text.replace(excludeBlock, () => block) : block + text
  return Buffer.from(result, 'latin1')
}

function linkedBindings(snap: ConfigSnapshot) {
  return snap.config.projects.flatMap((project) => project.bindings.flatMap((binding) => {
    try {
      const rootPath = realpathSync(binding.path)
      if (statSync(rootPath).isDirectory() && resolve(rootPath, '..') !== rootPath)
        return [{ bindingId: binding.id, projectId: project.id, projectName: project.name,
          gitMode: binding.git_mode, directory: binding.projection_dir, rootPath, agentsMdPath: join(rootPath, 'AGENTS.md') }]
    } catch { /* An offline binding cannot be edited. */ }
    return []
  }))
}

function bindingRepo(root: string) {
  const repo = repoAt(root)
  if (repo && stat(join(repo.top, '.git'))?.isSymbolicLink()) throw Error('Symlinked Git paths are unsafe')
  return repo
}

export function inspectProjectAgentsMd(snap: ConfigSnapshot) {
  return linkedBindings(snap).map((binding) => {
    const { rootPath, agentsMdPath } = binding
    let exists = false
    try {
      exists = Boolean(stat(agentsMdPath))
      const file = readClientFile(agentsMdPath)
      const repo = bindingRepo(rootPath)
      const rel = repo && repoRelative(repo, rootPath, 'AGENTS.md')
      const gitTracked = repo && rel ? tracked(repo.top, rel) : false
      const managedExclude = repo && rel
        ? excludeRules(readClientFile(join(repo.common, excludePath))?.data).rules.includes(Buffer.from(ruleFor(rel)).toString('latin1')) : false
      return { ...binding, exists, gitTracked, hasBlock: hasInstruction(file?.data.toString('latin1') ?? ''), managedExclude, gitRepo: !!repo }
    } catch (error) {
      return { ...binding, exists, gitTracked: false, hasBlock: false, managedExclude: false, gitRepo: false, error: String(error) }
    }
  })
}

export function projectInstructionPaths(snap: ConfigSnapshot): string[] {
  return linkedBindings(snap).flatMap(({ agentsMdPath, rootPath }) => {
    try {
      const repo = bindingRepo(rootPath)
      if (repo) return [agentsMdPath, join(repo.common, excludePath)]
    } catch { /* A Git metadata failure must not authorize its exclude file. */ }
    return [agentsMdPath]
  })
}

export function selectProjectBindings(snap: ConfigSnapshot, key: string | undefined, cwd = process.cwd()): string[] {
  const bindings = linkedBindings(snap)
  if (key !== undefined) {
    const matches = bindings.filter(({ projectId, projectName, bindingId }) => key === projectId || key === projectName || key === bindingId)
    if (matches.length) return matches.map(({ bindingId }) => bindingId)
  }
  try {
    const context = resolveContext(key ?? cwd, snap)
    if (context.status === 'linked' && context.bindingStatus === 'explicit') return [context.binding.id]
  } catch { /* Report a consistent message for unknown selectors. */ }
  throw Error('Project instructions require an explicitly linked project directory. Use ghostmem link or --project.')
}

export type BindingToggle = { bindingId: string; enabled: boolean }
type ProjectRender = { db: DB; machine: Pick<Machine, 'machine_id'> }

export function projectInstructionToggles(snap: ConfigSnapshot, enabled: boolean): BindingToggle[] {
  return snap.config.projects.flatMap(({ bindings }) => bindings.filter(({ git_mode }) => !enabled || git_mode !== 'mcp-only')
    .map(({ id }) => ({ bindingId: id, enabled })))
}

export function projectInstructionPreview(db: DB, snap: ConfigSnapshot, machine: ProjectRender['machine']) {
  const project = snap.config.projects.find(({ bindings }) => bindings.some(({ git_mode }) => git_mode !== 'mcp-only'))
  const binding = project?.bindings.find(({ git_mode }) => git_mode !== 'mcp-only')
  return project && binding ? renderProjectInstructionBlock(db, { snap, project }, machine, binding.projection_dir) : null
}

type InstructionTarget = Pick<ReturnType<typeof linkedBindings>[number], 'bindingId' | 'projectId' | 'rootPath' | 'agentsMdPath' | 'directory'>

export function planProjectInstructions(snap: ConfigSnapshot, toggles: BindingToggle[], warn: (message: string) => void,
  render?: ProjectRender, automatic = false, targets: InstructionTarget[] = linkedBindings(snap)): FileChange[] {
  const changes = new Map<string, FileChange>()
  const bindings = new Map(targets.map((binding) => [binding.bindingId, binding]))
  const get = (path: string) => {
    const change = changes.get(path)
    if (change) return change
    const before = readClientFile(path)
    return { path, before, after: before?.data }
  }
  const siblingFile = (repo: Repo, rel: string, mode: 'managed' | 'user') => {
    let unverified = false
    const siblings = worktrees(repo, (message) => { warn(message); unverified = true })
    const present = siblings.filter((root) => root !== repo.top).some((root) => {
      try {
        const file = get(join(root, rel)).after
        return !!file && !tracked(root, rel) && ownsProjectFile(file.toString('latin1')) === (mode === 'managed')
      } catch {
        warn(`Could not verify AGENTS.md in worktree ${root}`)
        return true
      }
    })
    return present || unverified
  }
  for (const { bindingId, enabled } of toggles) {
    const binding = bindings.get(bindingId)
    try {
      if (!binding) throw Error(`Unknown or unavailable project binding: ${bindingId}`)
      const { rootPath, agentsMdPath, directory } = binding
      const file = get(agentsMdPath)
      if (!enabled && !file.after) continue
      const repo = bindingRepo(rootPath)
      const rel = repo && repoRelative(repo, rootPath, 'AGENTS.md')
      const gitTracked = repo && rel ? tracked(repo.top, rel) : false
      const project = snap.config.projects.find(({ id }) => id === binding.projectId)!
      const snippet = enabled && render
        ? renderProjectInstructionBlock(render.db, { snap, project }, render.machine, directory, !gitTracked)
        : [markerStart, ...instructionBody(directory, snap.config.integration.instruction_language), markerEnd, ''].join('\n')
      const after = editInstructions(file.after, enabled, 'project', gitTracked, snippet)
      if (after === file.after) continue
      let excludeChange: FileChange | undefined
      if (repo && rel && !gitTracked && (!file.after || !after)) {
        const exclude = get(join(repo.common, excludePath))
        const rule = Buffer.from(ruleFor(rel)).toString('latin1')
        const ignored = excludeRules(exclude.after).rules.includes(rule)
        if (enabled && !ignored) {
          if (siblingFile(repo, rel, 'user')) {
            warn(`Skipped Git ignore for ${agentsMdPath} because a sibling worktree has an unmanaged or unverifiable AGENTS.md`)
            if (automatic) continue
          } else {
            excludeChange = { ...exclude, after: editExclude(exclude.after, rule, true) }
          }
        } else if (!enabled && ignored && !siblingFile(repo, rel, 'managed')) {
          excludeChange = { ...exclude, after: editExclude(exclude.after, rule, false) }
        }
      }
      changes.set(agentsMdPath, { ...file, after })
      if (excludeChange) changes.set(excludeChange.path, excludeChange)
    } catch (error) {
      if (!automatic) throw error
      warn(`Could not update ${binding?.agentsMdPath ?? bindingId}: ${String(error)}`)
    }
  }
  return [...changes.values()]
}

export function cleanupProjectAgentsMd(snap: ConfigSnapshot, binding: Omit<InstructionTarget, 'agentsMdPath'>, common: string | null,
  verify: () => void, warn: (message: string) => void) {
  const agentsMdPath = join(binding.rootPath, 'AGENTS.md')
  if (!stat(agentsMdPath)?.isFile()) return
  if ((bindingRepo(binding.rootPath)?.common ?? null) !== common)
    throw Error(`Git metadata changed at ${binding.rootPath}`)
  const changes = planProjectInstructions(snap, [{ bindingId: binding.bindingId, enabled: false }], warn,
    undefined, false, [{ ...binding, agentsMdPath }])
  verify()
  commitClientChanges('project', 'instructions', changes)
}

export function reconcileProjectAgentsMd(db: DB, snap: ConfigSnapshot, machine: ProjectRender['machine'], warn: (message: string) => void) {
  if (snap.config.integration.instruction_mode !== 'project') return
  for (const toggle of projectInstructionToggles(snap, true)) {
    const changes = planProjectInstructions(snap, [toggle], warn, { db, machine }, true)
    try {
      commitClientChanges('project', 'instructions', changes)
    } catch (error) {
      warn(`Could not publish ${changes[0]?.path ?? toggle.bindingId}: ${String(error)}`)
    }
  }
}
