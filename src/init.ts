import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { configPath, prepareConfigEdit, snapshot, type Config, type ConfigSnapshot, type InstructionLanguage, type IntegrationMode } from './config.js'
import { openDB, type DB } from './db.js'
import { loadMachine } from './machine.js'
import { coordinated } from './lock.js'
import { commitClientChanges, listClientBackups, readClientFile, restoreClientBackup, type FileChange } from './client-backups.js'
import { globalInstructionsInstalled, inspectProjectAgentsMd, instructionSnippet, instructionSnippetFor, planGlobalInstructions, planProjectInstructions, projectInstructionPaths, projectInstructionToggles, selectProjectBindings, type BindingToggle } from './client-instructions.js'
import { hash } from './util.js'
import { recoverPendingImport } from './bundle/recovery.js'
import { dshBlock, dshInstalled, dshPatch, dshProfile, dshProfiles, pluginChange, pluginInstalled } from './client-plugins.js'

export { inspectProjectAgentsMd, instructionSnippet, instructionSnippetFor, listClientBackups }

const defaultAgents = ['claude-code', 'gemini-cli', 'codex-cli'] as const
const allAgents = [
  ...defaultAgents,
  'opencode',
  'pi',
  'zcode',
  'antigravity',
  'cursor',
  'vscode',
  'claude-desktop',
  'deepseek-harness',
] as const
type Agent = (typeof allAgents)[number]
export const isAgentId = (value: string): value is Agent => allAgents.some((agent) => value === agent)
export const instructionModes = ['global', 'project', 'both', 'none'] as const
export type InstructionMode = (typeof instructionModes)[number]
type CaptureAgent = (typeof defaultAgents)[number]
type Options = {
  agents?: string
  dryRun?: boolean
  uninstall?: boolean
  experimentalHooks?: boolean
  copilotHooks?: boolean
  instructions?: InstructionMode
  project?: string
  removeInstructions?: boolean
  bindingIds?: string[]
  backups?: boolean
  rollback?: string
}
type JsonMap = Record<string, unknown>
type Command = { command: string; args: string[] }
const jsonMcpKeys = {
  claude: 'mcpServers',
  'mcp-servers': 'mcpServers',
  opencode: 'mcp',
  vscode: 'servers',
  zcode: 'mcp',
} as const
type JsonMcpFormat = keyof typeof jsonMcpKeys
type ClientConfig = {
  name: string
  alias: string
  binaries: string[]
  localBinary?: string
  configDir: string
  mcpPath: string
  format: JsonMcpFormat | 'toml' | 'dsh'
  hooksPath?: string
  manifestPath?: string
  pluginPath?: string
  globalInstructionsPath?: string
}
type SettingsChange = { path: string; before: FileChange['before']; original: string | undefined }
type Change = SettingsChange & { contents: string }

const aliases = new Map<string, Agent>([
  ['claude', 'claude-code'],
  ['claude-code', 'claude-code'],
  ['gemini', 'gemini-cli'],
  ['gemini-cli', 'gemini-cli'],
  ['codex', 'codex-cli'],
  ['codex-cli', 'codex-cli'],
  ['opencode', 'opencode'],
  ['pi', 'pi'],
  ['zcode', 'zcode'],
  ['agy', 'antigravity'],
  ['antigravity', 'antigravity'],
  ['cursor', 'cursor'],
  ['vscode', 'vscode'],
  ['claude-desktop', 'claude-desktop'],
  ['dsh', 'deepseek-harness'],
  ['deepseek-harness', 'deepseek-harness'],
])
const captureEvents: Record<CaptureAgent, string[]> = {
  'claude-code': ['Stop', 'PreCompact', 'SessionEnd'],
  'gemini-cli': ['AfterAgent', 'PreCompress', 'SessionEnd'],
  'codex-cli': ['Stop', 'PreCompact', 'SessionEnd'],
}
const hookMarker = ' # ghostmem:init-v1:'
const tomlOpening = '\n\n# >>> GhostMem MCP >>>'
const tomlClosing = '# <<< GhostMem MCP <<<\n'

function selectedAgents(raw: string | undefined): readonly Agent[] {
  if (raw === undefined) return defaultAgents
  if (raw.trim().toLowerCase() === 'all') return allAgents
  return [
    ...new Set(
      raw.split(',').map((name) => {
        const agent = aliases.get(name.trim().toLowerCase())
        if (!agent)
          throw Error(
            'Unknown agent. Choose claude, gemini, codex, opencode, pi, zcode, agy, antigravity, cursor, vscode, claude-desktop, dsh, or all.',
          )
        return agent
      }),
    ),
  ]
}

function object(value: unknown, label: string): JsonMap {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return value as JsonMap
  throw Error(`Expected an object at ${label}`)
}

function readSettings(path: string): SettingsChange {
  const before = readClientFile(path)
  return { path, before, original: before?.data.toString('utf8') }
}

function jsonChange(
  change: Omit<Change, 'contents'>,
  edit: (doc: JsonMap) => void,
  inspecting: boolean,
): Change {
  let value: unknown = {}
  if (change.original !== undefined) {
    try {
      value = JSON.parse(change.original)
    } catch {
      if (inspecting) return { ...change, contents: change.original }
      throw Error(
        `Invalid JSON in ${change.path}. GhostMem init requires strict JSON.`,
      )
    }
  }
  const doc = object(value, change.path)
  const before = JSON.stringify(doc)
  edit(doc)
  const contents =
    JSON.stringify(doc) === before
      ? (change.original ?? '')
      : `${JSON.stringify(doc, null, 2)}\n`
  return { ...change, contents }
}

function jsonMcpEntry({ command, args }: Command, format: JsonMcpFormat) {
  const env = { GHOSTMEM_INIT_OWNER: hash(JSON.stringify([command, args])) }
  if (format === 'opencode') {
    return {
      type: 'local',
      command: [command, ...args],
      enabled: true,
      environment: env,
    }
  }
  return {
    ...(format === 'claude' || format === 'vscode' || format === 'zcode'
      ? { type: 'stdio' }
      : {}),
    command,
    args,
    env,
  }
}

function ownsJsonMcp(entry: unknown, format: JsonMcpFormat): boolean {
  const current = entry as { command?: unknown; args?: unknown } | null
  const [command, args] =
    format === 'opencode' && Array.isArray(current?.command)
      ? [current.command[0], current.command.slice(1)]
      : [current?.command, current?.args]
  return (
    typeof command === 'string' &&
    Array.isArray(args) &&
    args.every((arg) => typeof arg === 'string') &&
    isDeepStrictEqual(entry, jsonMcpEntry({ command, args }, format))
  )
}

function setJsonMcp(
  doc: JsonMap,
  mcp: Command | undefined,
  format: JsonMcpFormat,
  warn: (message: string) => void,
) {
  if (format === 'zcode') {
    if (doc.mcp === undefined && !mcp) return
    const container = doc.mcp === undefined ? {} : object(doc.mcp, 'mcp')
    if (container.servers === undefined && !mcp) return
    const servers =
      container.servers === undefined
        ? {}
        : object(container.servers, 'mcp.servers')
    const current = servers.ghostmem
    const owned = ownsJsonMcp(current, format)
    if (current !== undefined && !owned) {
      if (mcp)
        warn('GhostMem preserved an existing user-managed MCP entry named ghostmem.')
      return
    }
    if (mcp) {
      servers.ghostmem = jsonMcpEntry(mcp, format)
      container.servers = servers
      doc.mcp = container
    } else if (owned) {
      delete servers.ghostmem
    }
    return
  }
  const key = jsonMcpKeys[format]
  if (doc[key] === undefined && !mcp) return
  const servers = doc[key] === undefined ? {} : object(doc[key], key)
  const current = servers.ghostmem
  const owned = ownsJsonMcp(current, format)
  if (current !== undefined && !owned) {
    if (mcp)
      warn('GhostMem preserved an existing user-managed MCP entry named ghostmem.')
    return
  }
  if (mcp) {
    servers.ghostmem = jsonMcpEntry(mcp, format)
    doc[key] = servers
  } else if (owned) {
    delete servers.ghostmem
  }
}

function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`
}

function hookCommand(command: Command) {
  const body = [command.command, ...command.args].map(shellQuote).join(' ')
  return { type: 'command', command: `${body}${hookMarker}${hash(body)}` }
}

function hookOwnership(hook: unknown): 'owned' | 'edited' | undefined {
  const candidate = hook as { command?: unknown } | null
  if (typeof candidate?.command !== 'string') return
  const split = candidate.command.lastIndexOf(hookMarker)
  if (
    split < 0 ||
    !/^[\da-f]{64}$/.test(candidate.command.slice(split + hookMarker.length))
  )
    return
  const body = candidate.command.slice(0, split)
  return isDeepStrictEqual(hook, {
    type: 'command',
    command: `${body}${hookMarker}${hash(body)}`,
  })
    ? 'owned'
    : 'edited'
}

function setSessionHook(doc: JsonMap, agent: 'zcode' | 'cursor' | 'vscode' | 'antigravity', node: string, cli: string, uninstall: boolean) {
  const container = agent === 'antigravity' ? 'ghostmem' : 'hooks'
  if (uninstall && !doc[container]) return
  const hooks = object(doc[container] ?? {}, container)
  const zcode = agent === 'zcode'
  const events = zcode ? object(hooks.events ?? {}, 'hooks.events') : hooks
  const key = agent === 'cursor' || agent === 'vscode' ? 'sessionStart' : 'SessionStart'
  const entries = events[key] ?? []
  if (!Array.isArray(entries)) throw Error('Expected a session start hook array')
  const args = [cli, 'inject', '--source', agent]
  const command = hookCommand({ command: node, args })
  let createdHooks = doc.hooks === undefined
  const digest = (command: string, args: string[], created: boolean) => hash(JSON.stringify([command, args, created]))
  function ownership(value: unknown) {
    if (agent === 'cursor' && value && typeof value === 'object') {
      const status = hookOwnership({ type: 'command', ...value })
      return status && Object.keys(value).length !== 1 ? 'edited' : status
    }
    if (!zcode) return hookOwnership(value)
    const hook = value as { type?: string; command?: string; args?: string[] } | null
    if (!Array.isArray(hook?.args) || hook.args.at(-2) !== '--owner') return
    const original = hook.args.slice(0, -2)
    if (original[1] !== 'inject' || original[3] !== agent) return
    if (typeof hook.command !== 'string' || Object.keys(hook).length !== 3 || hook.type !== 'process') return 'edited'
    const signature = hook.args.at(-1)
    if (signature === digest(hook.command, original, true)) createdHooks = true
    return signature === digest(hook.command, original, createdHooks) ? 'owned' : 'edited'
  }
  let installed = false
  const groups = entries.flatMap((entry: JsonMap) => {
    const list = zcode ? entry?.hooks : [entry]
    if (!Array.isArray(list)) return [entry]
    const remaining = list.filter(hook => ownership(hook) !== 'owned')
    if (remaining.some(hook => ownership(hook) === 'edited')) installed = true
    if (remaining.length === list.length) return [entry]
    if (!zcode) return []
    if (!uninstall && !installed) {
      const index = list.findIndex(hook => ownership(hook) === 'owned')
      remaining.splice(index, 0, { type: 'process', command: node, args: [...args, '--owner', digest(node, args, createdHooks)] })
      installed = true
    }
    return remaining.length || Object.keys(entry).length > 1 ? [{ ...entry, hooks: remaining }] : []
  })
  if (!uninstall && !installed) {
    const next = zcode ? { type: 'process', command: node, args: [...args, '--owner', digest(node, args, createdHooks)] }
      : agent === 'cursor' ? { command: command.command } : command
    groups.push(zcode ? { hooks: [next] } : next)
  }
  if (groups.length) events[key] = groups
  else if (entries.length) delete events[key]
  if (!uninstall) {
    if (zcode) {
      hooks.events = events
      if (createdHooks && doc.hooks === undefined) hooks.enabled = true
    } else if (agent === 'cursor' || agent === 'vscode') doc.version ??= 1
    doc[container] = hooks
  } else if (zcode && createdHooks && Object.keys(events).length === 0 && Object.keys(hooks).length === 2 && hooks.enabled === true) {
    delete doc.hooks
  }
}

function setHooks(
  doc: JsonMap,
  agent: CaptureAgent,
  node: string,
  cli: string,
  uninstall: boolean,
) {
  if (doc.hooks === undefined && uninstall) return
  const hooks = doc.hooks === undefined ? {} : object(doc.hooks, 'hooks')
  const events = ['SessionStart', ...(agent === 'claude-code' ? ['UserPromptSubmit'] : []), ...captureEvents[agent]]
  for (const event of events) {
    const old = hooks[event]
    if (old !== undefined && !Array.isArray(old))
      throw Error(`Expected an array at hooks.${event}`)
    const entries = old ?? []
    const args = event === 'SessionStart' || event === 'UserPromptSubmit'
      ? [cli, 'inject', '--source', agent]
      : [join(dirname(cli), 'hook-entry.js'), '--source', agent]
    if (event !== 'SessionStart') args.push('--event', event)
    const next = hookCommand({ command: node, args })
    const groupsWithHooks = entries.map((group: unknown) =>
      object(group, `hooks.${event}`),
    )
    let installed = groupsWithHooks.some(
      ({ hooks }) =>
        Array.isArray(hooks) &&
        hooks.some((hook) => hookOwnership(hook) === 'edited'),
    )
    const groups = groupsWithHooks.flatMap((entry) => {
      if (!Array.isArray(entry.hooks)) return [entry]
      const index = entry.hooks.findIndex(
        (hook) => hookOwnership(hook) === 'owned',
      )
      if (index < 0) return [entry]
      const remaining = entry.hooks.filter(
        (hook) => hookOwnership(hook) !== 'owned',
      )
      if (!uninstall && !installed) {
        remaining.splice(index, 0, next)
        installed = true
      }
      // Retain user-supplied matchers or other group properties.
      return remaining.length || Object.keys(entry).length > 1
        ? [{ ...entry, hooks: remaining }]
        : []
    })
    if (!uninstall && !installed) groups.push({ hooks: [next] })
    if (groups.length) hooks[event] = groups
    else if (entries.length) delete hooks[event]
  }
  if (!uninstall) doc.hooks = hooks
}

// Scan statement boundaries so examples inside comments, quoted keys, and multiline
// values cannot be mistaken for declarations. All user TOML is kept verbatim.
function* tomlStatements(
  source: string,
): Generator<{ text: string; start: number }> {
  const token =
    /"""(?:\\[\s\S]|"(?!"")|[^"\\])*"{3,5}|'''(?:'(?!'')|[^'])*'{3,5}|"(?:\\[^\r\n]|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*|[\n\[\]{}]/g
  let start = 0
  let depth = 0
  for (const match of source.matchAll(token)) {
    const text = match[0]
    if (text === '[' || text === '{') depth++
    if (text === ']' || text === '}') depth--
    if (text === '\n' && depth === 0) {
      yield { text: source.slice(start, match.index).trim(), start }
      start = match.index + 1
    }
  }
  yield { text: source.slice(start).trim(), start }
}

const tomlKey = /[a-zA-Z0-9_-]+|"(?:\\.|[^"\\])*"|'[^']*'/y
function tomlDeclaration(
  statement: string,
): { keys: string[]; table: boolean; array: boolean } | undefined {
  const array = statement.startsWith('[[')
  const table = statement.startsWith('[')
  let rest = statement.slice(array ? 2 : table ? 1 : 0).trimStart()
  const keys: string[] = []
  while (rest) {
    tomlKey.lastIndex = 0
    const raw = tomlKey.exec(rest)?.[0]
    if (!raw) return
    keys.push(
      raw.startsWith('"')
        ? JSON.parse(
            raw.replace(
              /\\\\|\\U([0-9a-fA-F]{8})/g,
              (match, code: string | undefined) =>
                code
                  ? JSON.stringify(
                      String.fromCodePoint(parseInt(code, 16)),
                    ).slice(1, -1)
                  : match,
            ),
          )
        : raw.startsWith("'")
          ? raw.slice(1, -1)
          : raw,
    )
    rest = rest.slice(raw.length).trimStart()
    if (!rest.startsWith('.')) break
    rest = rest.slice(1).trimStart()
  }
  if (rest.startsWith(table ? ']' : '=')) return { keys, table, array }
}

function mcpConflict(toml: string): boolean {
  let parent: string[] = []
  for (const statement of tomlStatements(toml)) {
    const declaration = tomlDeclaration(statement.text)
    if (!declaration) continue
    const { keys, table, array } = declaration
    if (table) parent = keys
    const full = table ? keys : [...parent, ...keys]
    if (
      full[0] === 'mcp_servers' &&
      (full[1] === 'ghostmem' || (full.length === 1 && (!table || array)))
    )
      return true
  }
  return false
}

function tomlMcpBody(mcp: Command): string {
  return `[mcp_servers.ghostmem]\ncommand = ${JSON.stringify(mcp.command)}\nargs = ${JSON.stringify(mcp.args)}\n`
}

function tomlMcp(original: string, mcp: Command | undefined, warn: (message: string) => void): string {
  const statements = [...tomlStatements(original)]
  const opening = statements.find(
    ({ start }) => start >= 2 && original.startsWith(tomlOpening, start - 2),
  )
  const start = opening ? opening.start - 2 : -1
  const end =
    opening &&
    statements.find(
      (line) =>
        line.start > opening.start &&
        original.startsWith(tomlClosing, line.start),
    )?.start
  let contents = original
  if (end !== undefined && opening) {
    const bodyStart = original.indexOf('\n', start + tomlOpening.length)
    const signature = original.slice(start + tomlOpening.length, bodyStart)
    const body = original.slice(bodyStart + 1, end)
    const suffix = original.slice(end + tomlClosing.length)
    const next = statements.find(
      (line) => line.start > end && line.text && !line.text.startsWith('#'),
    )?.text
    if (
      signature === ` ${hash(body)}` &&
      (!next || tomlDeclaration(next)?.table) &&
      !mcpConflict(suffix)
    ) {
      contents = original.slice(0, start) + suffix
    }
  }
  if (!mcp) return contents
  if (mcpConflict(contents)) {
    warn('GhostMem preserved an existing Codex MCP configuration for ghostmem.')
    return original
  }
  const body = tomlMcpBody(mcp)
  const block = `${tomlOpening} ${hash(body)}\n${body}${tomlClosing}`
  // Keep the surrounding section order on repeated init or an executable upgrade.
  if (end !== undefined && contents !== original)
    return (
      original.slice(0, start) +
      block +
      original.slice(end + tomlClosing.length)
    )
  return contents + block
}

export type DetectedAgent = {
  id: Agent
  name: string
  binaryFound: boolean
  configDirExists: boolean
  detected: boolean
  supportsHooks: boolean
  hooksInstalled: boolean
  mcpInstalled: boolean
  installCommand: string
  mcpSnippet: JsonMap
  mcpPath: string
  hooksPath?: string
  globalInstructionsPath?: string
  globalInstructionsInstalled: boolean
  backupsCount: number
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function binaryOnPath(name: string): boolean {
  const pathValue = process.env.PATH ?? ''
  const separator = process.platform === 'win32' ? ';' : ':'
  const extensions =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .filter(Boolean)
      : ['']
  return pathValue
    .split(separator)
    .some(
      (directory) =>
        directory &&
        extensions.some((extension) =>
          isExecutable(join(directory, name + extension)),
        ),
    )
}

function readJsonReadonly(path: string): JsonMap | undefined {
  try {
    return object(JSON.parse(readFileSync(path, 'utf8')), path)
  } catch {
    return undefined
  }
}

function hasGhostMemHook(value: unknown): boolean {
  if (typeof value === 'string')
    return (
      value.includes(hookMarker.trim()) ||
      /(^|[/\\])hook-entry\.js(\s|$)/.test(value) ||
      /\bghostmem\b[\s\S]*\binject\b/.test(value)
    )
  if (Array.isArray(value)) return (value[1] === 'inject' && value[3] === 'zcode' && value.at(-2) === '--owner') || value.some(hasGhostMemHook)
  if (value && typeof value === 'object')
    return Object.values(value).some(hasGhostMemHook)
  return false
}

function jsonHasGhostMemHook(path: string): boolean {
  const doc = readJsonReadonly(path)
  return !!doc && hasGhostMemHook(doc.hooks ?? doc.ghostmem)
}

function jsonHasGhostMemMcp(path: string, format: JsonMcpFormat): boolean {
  const doc = readJsonReadonly(path)
  if (format === 'zcode') {
    const mcp = doc?.mcp
    const servers =
      mcp && typeof mcp === 'object' && !Array.isArray(mcp)
        ? (mcp as JsonMap).servers
        : undefined
    return (
      !!servers &&
      typeof servers === 'object' &&
      !Array.isArray(servers) &&
      Object.hasOwn(servers, 'ghostmem')
    )
  }
  const entries = doc?.[jsonMcpKeys[format]]
  return (
    !!entries &&
    typeof entries === 'object' &&
    !Array.isArray(entries) &&
    Object.hasOwn(entries, 'ghostmem')
  )
}

function tomlHasGhostMemMcp(path: string): boolean {
  try {
    const text = readFileSync(path, 'utf8')
    return /\[\s*mcp_servers\s*\.\s*(?:"ghostmem"|'ghostmem'|ghostmem)\s*\]/.test(
      text,
    )
  } catch {
    return false
  }
}

function clientConfigs(): Record<Agent, ClientConfig> {
  const userHome = homedir()
  const xdgConfig = resolve(
    process.env.XDG_CONFIG_HOME || join(userHome, '.config'),
  )
  const desktopConfig =
    process.platform === 'darwin'
      ? join(userHome, 'Library', 'Application Support')
      : xdgConfig
  const claudeOverride = process.env.CLAUDE_CONFIG_DIR
  const claudeDir = resolve(claudeOverride || join(userHome, '.claude'))
  const geminiDir = join(userHome, '.gemini')
  const geminiSettings = join(geminiDir, 'settings.json')
  const codexDir = resolve(process.env.CODEX_HOME || join(userHome, '.codex'))
  const opencodeConfig = resolve(
    process.env.OPENCODE_CONFIG || join(xdgConfig, 'opencode', 'opencode.json'),
  )
  const piDir = resolve(
    process.env.PI_CODING_AGENT_DIR || join(userHome, '.pi', 'agent'),
  )
  const zcodeDir = resolve(
    process.env.ZCODE_HOME || join(userHome, '.zcode'),
  )
  const agyDir = join(geminiDir, 'config')
  const cursorDir = join(userHome, '.cursor')
  const vscodeDir = join(desktopConfig, 'Code', 'User')
  const claudeDesktopDir = join(desktopConfig, 'Claude')
  const dshDir = dshProfile()
  return {
    'claude-code': {
      name: 'Claude Code',
      alias: 'claude',
      binaries: ['claude'],
      configDir: claudeDir,
      hooksPath: join(claudeDir, 'settings.json'),
      globalInstructionsPath: join(claudeDir, 'CLAUDE.md'),
      mcpPath: join(claudeOverride ? claudeDir : userHome, '.claude.json'),
      format: 'claude',
    },
    'gemini-cli': {
      name: 'Gemini CLI',
      alias: 'gemini',
      binaries: ['gemini'],
      configDir: geminiDir,
      hooksPath: geminiSettings,
      globalInstructionsPath: join(geminiDir, 'GEMINI.md'),
      mcpPath: geminiSettings,
      format: 'mcp-servers',
    },
    'codex-cli': {
      name: 'Codex CLI',
      alias: 'codex',
      binaries: ['codex'],
      configDir: codexDir,
      hooksPath: join(codexDir, 'hooks.json'),
      globalInstructionsPath: join(codexDir, 'AGENTS.md'),
      mcpPath: join(codexDir, 'config.toml'),
      format: 'toml',
    },
    opencode: {
      name: 'OpenCode',
      alias: 'opencode',
      binaries: ['opencode'],
      localBinary: join(userHome, '.opencode', 'bin', 'opencode'),
      configDir: dirname(opencodeConfig),
      mcpPath: opencodeConfig,
      pluginPath: join(dirname(opencodeConfig), 'plugins', 'ghostmem.js'),
      globalInstructionsPath: join(dirname(opencodeConfig), 'AGENTS.md'),
      format: 'opencode',
    },
    pi: {
      name: 'Pi',
      alias: 'pi',
      binaries: ['pi'],
      configDir: piDir,
      mcpPath: join(piDir, 'mcp.json'),
      pluginPath: join(piDir, 'extensions', 'ghostmem.js'),
      globalInstructionsPath: join(piDir, 'AGENTS.md'),
      format: 'mcp-servers',
    },
    zcode: {
      name: 'ZCode',
      alias: 'zcode',
      binaries: ['zcode'],
      configDir: zcodeDir,
      mcpPath: join(zcodeDir, 'cli', 'config.json'),
      hooksPath: join(zcodeDir, 'cli', 'config.json'),
      globalInstructionsPath: join(zcodeDir, 'AGENTS.md'),
      format: 'zcode',
    },
    antigravity: {
      name: 'Antigravity',
      alias: 'antigravity',
      binaries: ['agy', 'antigravity'],
      localBinary: join(userHome, '.local', 'bin', 'agy'),
      configDir: agyDir,
      mcpPath: join(agyDir, 'mcp_config.json'),
      hooksPath: join(agyDir, 'plugins', 'ghostmem', 'hooks.json'),
      manifestPath: join(agyDir, 'plugins', 'ghostmem', 'plugin.json'),
      globalInstructionsPath: join(geminiDir, 'GEMINI.md'),
      format: 'mcp-servers',
    },
    cursor: {
      name: 'Cursor',
      alias: 'cursor',
      binaries: ['cursor'],
      configDir: cursorDir,
      mcpPath: join(cursorDir, 'mcp.json'),
      hooksPath: join(cursorDir, 'hooks.json'),
      format: 'mcp-servers',
    },
    vscode: {
      name: 'VS Code',
      alias: 'vscode',
      binaries: ['code'],
      configDir: vscodeDir,
      mcpPath: join(vscodeDir, 'mcp.json'),
      hooksPath: resolve(process.env.COPILOT_HOME || join(userHome, '.copilot'), 'hooks', 'ghostmem.json'),
      globalInstructionsPath: join(vscodeDir, 'prompts', 'ghostmem.instructions.md'),
      format: 'vscode',
    },
    'claude-desktop': {
      name: 'Claude Desktop',
      alias: 'claude-desktop',
      binaries: ['claude-desktop'],
      configDir: claudeDesktopDir,
      mcpPath: join(claudeDesktopDir, 'claude_desktop_config.json'),
      format: 'mcp-servers',
    },
    'deepseek-harness': {
      name: 'DeepSeek Harness', alias: 'dsh', binaries: ['dsh'],
      localBinary: '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
      configDir: dshDir, mcpPath: join(dshDir, 'cordis.patch.yml'),
      pluginPath: join(dshDir, 'ghostmem.mjs'), format: 'dsh',
    },
  }
}

function isMcpInstalled({ format, mcpPath, pluginPath }: ClientConfig) {
  if (format === 'dsh') return pluginInstalled(pluginPath!) && dshInstalled(mcpPath)
  return format === 'toml' ? tomlHasGhostMemMcp(mcpPath) : jsonHasGhostMemMcp(mcpPath, format)
}

function installedMcpCommand(): Command {
  return {
    command: process.execPath,
    args: [realpathSync(process.argv[1]), 'mcp'],
  }
}

export function detectClients(): DetectedAgent[] {
  const configs = clientConfigs()
  const mcp = installedMcpCommand()
  return allAgents.map((id) => {
    const {
      name,
      alias,
      binaries,
      localBinary,
      configDir,
      mcpPath,
      format,
      hooksPath,
      pluginPath,
      globalInstructionsPath,
    } = configs[id]
    const binaryFound =
      binaries.some(binaryOnPath) ||
      (localBinary !== undefined && isExecutable(localBinary))
    const configDirExists = isDirectory(configDir)
    return {
      id,
      name,
      binaryFound,
      configDirExists,
      detected: binaryFound || configDirExists,
      supportsHooks: !!(hooksPath || pluginPath),
      mcpPath,
      hooksPath: hooksPath ?? pluginPath,
      globalInstructionsPath,
      globalInstructionsInstalled: !!globalInstructionsPath && globalInstructionsInstalled(globalInstructionsPath),
      backupsCount: listClientBackups(id).length,
      hooksInstalled: pluginPath ? pluginInstalled(pluginPath) && (format !== 'dsh' || dshInstalled(mcpPath))
        : hooksPath !== undefined && jsonHasGhostMemHook(hooksPath),
      mcpInstalled: isMcpInstalled(configs[id]),
      installCommand: `ghostmem init --agents ${alias}`,
      mcpSnippet:
        format === 'dsh' ? { yaml: dshBlock }
          : format === 'toml'
          ? { toml: tomlMcpBody(mcp) }
          : format === 'zcode'
            ? { mcp: { servers: { ghostmem: jsonMcpEntry(mcp, format) } } }
            : { [jsonMcpKeys[format]]: { ghostmem: jsonMcpEntry(mcp, format) } },
    }
  })
}

const changed = ({ before, after }: FileChange) => !!before !== !!after || (before && after && !before.data.equals(after))

export function inspectClients(opts: Options = {}, snap?: ConfigSnapshot, db?: DB) {
  return planClientChanges(opts, snap, () => {}, db, true).filter(changed).map(({ path, after }) => ({
    path, changed: true, bytes: after?.length ?? 0,
  }))
}

function planClientChanges(opts: Options, snap: ConfigSnapshot | undefined, warn: (message: string) => void, db?: DB, inspecting = false): FileChange[] {
  const agents = selectedAgents(opts.agents)
  if (opts.copilotHooks && !agents.includes('vscode')) throw Error('--copilot-hooks requires --agents vscode')
  const configs = clientConfigs()
  const { command: node, args: [cli] } = installedMcpCommand()
  const uninstall = opts.uninstall === true
  const mcp = uninstall ? undefined : { command: node, args: [cli, 'mcp'] }
  const language = snap?.config.integration.instruction_language ?? 'en'
  const explicitMode = opts.instructions
  const mode = explicitMode ?? (uninstall ? 'none' : snap?.config.integration.instruction_mode ?? 'global')
  const projectMode = mode === 'project' || mode === 'both'
  const installGlobal = mode === 'global' || mode === 'both'
  const installCodexHooks = opts.experimentalHooks ?? explicitMode === undefined
  const changes: FileChange[] = []
  const add = ({ path, before, original, contents }: Change) => {
    if ((original ?? '') !== contents) changes.push({ path, before, after: Buffer.from(contents) })
  }
  const json = (path: string, fn: (doc: JsonMap) => void) => add(jsonChange(readSettings(path), fn, inspecting))
  const globalPaths = new Set<string>()
  for (const agent of agents) {
    const { mcpPath, format, hooksPath, pluginPath, manifestPath, globalInstructionsPath } = configs[agent]
    if (agent === 'pi' || agent === 'opencode' || agent === 'deepseek-harness') {
      const plugin = pluginChange(pluginPath!, agent, node, cli, uninstall, warn)
      if (agent === 'deepseek-harness') {
        const profile = process.env.GHOSTMEM_DSH_PROFILE
        if (profile && profile !== 'desktop' && profile !== 'web') throw Error('Choose desktop or web for GHOSTMEM_DSH_PROFILE')
        if (readClientFile(pluginPath!) && !pluginInstalled(pluginPath!)) continue
        const patch = dshPatch(mcpPath, uninstall, warn)
        if (patch) changes.push(patch)
        else if (!dshInstalled(mcpPath) && (!uninstall || readClientFile(mcpPath)?.data.includes('ghostmem.mjs'))) continue
      }
      if (plugin) changes.push(plugin)
    }
    if (format === 'dsh') {
      if (!uninstall) warn('DeepSeek Harness loads GhostMem per agent. Restart the selected profile to activate it.')
    } else if (format === 'toml') {
      const current = readSettings(mcpPath)
      add({ ...current, contents: tomlMcp(current.original ?? '', mcp, warn) })
      if (hooksPath && (installCodexHooks || uninstall)) {
        json(hooksPath, (doc) => setHooks(doc, 'codex-cli', node, cli, uninstall))
        if (!uninstall && changes.some(change => change.path === hooksPath))
          warn('Review and trust the GhostMem hooks in Codex with /hooks.')
      }
    } else {
      if (agent === 'claude-code' && hooksPath)
        json(hooksPath, (doc) => setHooks(doc, agent, node, cli, uninstall))
      if (agent === 'antigravity' && hooksPath && manifestPath) {
        const manifest = Buffer.from(JSON.stringify({ name: 'ghostmem', displayName: 'GhostMem', description: 'GhostMem session context' }, null, 2) + '\n')
        const before = readClientFile(manifestPath)
        const installed = before?.data.equals(manifest)
        const settings = readSettings(hooksPath)
        if (!installed && (before || settings.before)) warn('GhostMem preserved an existing Antigravity plugin.')
        else if (installed || !uninstall) {
          const hook = jsonChange(settings, doc => setSessionHook(doc, agent, node, cli, uninstall), inspecting)
          if (uninstall && (!settings.before || (hook.contents !== settings.original && isDeepStrictEqual(JSON.parse(hook.contents), { ghostmem: {} })))) {
            changes.push({ path: manifestPath, before, after: undefined })
            if (settings.before) changes.push({ path: hooksPath, before: settings.before, after: undefined })
          } else {
            if (!installed) changes.push({ path: manifestPath, before, after: manifest })
            add(hook)
          }
        }
      }
      if (agent === 'cursor' && hooksPath)
        json(hooksPath, (doc) => setSessionHook(doc, agent, node, cli, uninstall))
      if (agent === 'vscode' && hooksPath && (opts.copilotHooks || uninstall)) {
        const settings = readSettings(hooksPath)
        const hook = jsonChange(settings, doc => setSessionHook(doc, agent, node, cli, uninstall), inspecting)
        if (uninstall && settings.before && hook.contents !== settings.original && isDeepStrictEqual(JSON.parse(hook.contents), { version: 1, hooks: {} }))
          changes.push({ path: hooksPath, before: settings.before, after: undefined })
        else add(hook)
      }
      json(mcpPath, (doc) => {
        if (agent === 'gemini-cli') setHooks(doc, agent, node, cli, uninstall)
        if (agent === 'zcode') {
          const hooks = doc.hooks as JsonMap | undefined
          if (!uninstall && hooks && hooks.enabled === undefined)
            warn('ZCode hooks.enabled is unset. Review existing hooks before enabling them in ZCode.')
          setSessionHook(doc, agent, node, cli, uninstall)
        }
        setJsonMcp(doc, mcp, format, warn)
      })
    }
    if (uninstall ? opts.removeInstructions !== false : installGlobal) {
      if (globalInstructionsPath && !globalPaths.has(globalInstructionsPath)) {
        globalPaths.add(globalInstructionsPath)
        const shared = uninstall && allAgents.find((other) => !agents.includes(other)
          && configs[other].globalInstructionsPath === globalInstructionsPath && isMcpInstalled(configs[other]))
        if (shared) {
          warn(`Kept shared global instructions at ${globalInstructionsPath} for ${configs[shared].name}.`)
        } else {
          changes.push(planGlobalInstructions(globalInstructionsPath, !uninstall, agent === 'vscode', language))
        }
      } else if (!globalInstructionsPath && !uninstall && format !== 'dsh') {
        warn(`${configs[agent].name} uses the built-in MCP wake-up guidance. Project AGENTS.md is also available in project mode.`)
      }
    }
  }
  if (projectMode) {
    if (!snap) throw Error('Project instructions require an explicitly linked project')
    const automatic = explicitMode === undefined
    const toggles = automatic ? projectInstructionToggles(snap, true)
      : [...new Set(opts.bindingIds ?? selectProjectBindings(snap, opts.project))].map((bindingId) => ({ bindingId, enabled: !uninstall }))
    if (!automatic && !toggles.length) throw Error('Select at least one project binding')
    changes.push(...planProjectInstructions(snap, toggles, warn, db && { db, machine: loadMachine() }, automatic))
  }
  return changes
}

function latest(snap?: ConfigSnapshot) {
  if (!snap) return existsSync(configPath) ? snapshot() : undefined
  const current = snapshot()
  if (snap.hash !== current.hash) throw Object.assign(Error('GhostMem project bindings changed'), { code: 'CONFLICT' })
  return current
}

export function installCopilotHook() {
  return coordinated(() => {
    const config = clientConfigs().vscode
    if (!isMcpInstalled(config)) throw Error('Connect VS Code before enabling the shared Copilot hook')
    const { command: node, args: [cli] } = installedMcpCommand()
    const settings = readSettings(config.hooksPath!)
    const hook = jsonChange(settings, doc => setSessionHook(doc, 'vscode', node, cli, false), false)
    return commitClientChanges('vscode', 'install', [{ path: hook.path, before: hook.before, after: Buffer.from(hook.contents) }])
  })
}

export function setupClients(opts: Options, snap?: ConfigSnapshot, db?: DB) {
  const warnings: string[] = []
  const explicitMode = opts.instructions
  const config = snap || explicitMode === 'project' || explicitMode === 'both' || (!explicitMode && !opts.uninstall)
    ? latest(snap) : undefined
  const mode = explicitMode ?? config?.config.integration.instruction_mode
  // Open before acquiring the client lock because database initialization may need it.
  const ownedDb = !db && config && (mode === 'project' || mode === 'both') && !opts.uninstall
    ? (opts.dryRun ? openDB('inject') : openDB()) : undefined
  const plan = () => planClientChanges(opts, config && latest(config), (message) => warnings.push(message), db ?? ownedDb)
  try {
    if (opts.dryRun) return { backupId: null, modifiedFiles: plan().filter(changed).map(({ path }) => path), warnings }
    return coordinated(() => ({
      ...commitClientChanges(selectedAgents(opts.agents).join(','), opts.uninstall ? 'uninstall' : 'install', plan()), warnings,
    }))
  } finally { ownedDb?.close() }
}

export function updateInstructionSettings(
  db: DB,
  updates: { mode?: IntegrationMode; language?: InstructionLanguage },
  expectedConfigHash?: string,
  apply?: (config: Config) => void,
) {
  return coordinated(() => {
    recoverPendingImport(db)
    const { snap, next, data } = prepareConfigEdit((config) => {
      apply?.(config)
      if (updates.mode !== undefined) config.integration.instruction_mode = updates.mode
      if (updates.language !== undefined) config.integration.instruction_language = updates.language
    }, expectedConfigHash)
    const mode = next.integration.instruction_mode
    const language = next.integration.instruction_language
    const warnings: string[] = []
    const configs = clientConfigs()
    const paths = new Map<string, boolean>()
    for (const agent of allAgents) {
      const config = configs[agent]
      if (config.globalInstructionsPath && (mode === 'project'
        ? globalInstructionsInstalled(config.globalInstructionsPath) : isMcpInstalled(config)))
        paths.set(config.globalInstructionsPath, agent === 'vscode')
    }
    const changes = [...paths].map(([path, vscode]) => planGlobalInstructions(path, mode === 'global', vscode, language))
    const target = { ...snap, config: next }
    changes.push(...planProjectInstructions(target, projectInstructionToggles(target, mode === 'project'),
      (message) => warnings.push(message), { db, machine: loadMachine() }, true))
    if (!isDeepStrictEqual(snap.config, next)) {
      const before = readClientFile(configPath)
      if (before?.hash !== snap.hash)
        throw Object.assign(Error('config conflict: edited externally'), { code: 'CONFLICT' })
      changes.push({ path: configPath, before, after: Buffer.from(data) })
    }
    return { mode, language, ...commitClientChanges('mode', 'instructions', changes), configHash: snapshot().hash, warnings }
  })
}

export function setInstructionMode(db: DB, mode: IntegrationMode, expectedConfigHash?: string, apply?: (config: Config) => void) {
  return updateInstructionSettings(db, { mode }, expectedConfigHash, apply)
}

export function setInstructionLanguage(db: DB, language: InstructionLanguage, expectedConfigHash?: string, apply?: (config: Config) => void) {
  return updateInstructionSettings(db, { language }, expectedConfigHash, apply)
}

export function configureClientInstructions(agentId: Agent | 'project', opts: { globalEnabled?: boolean; projectBindings?: BindingToggle[] }, snap: ConfigSnapshot, db?: DB) {
  return coordinated(() => {
    if (db) recoverPendingImport(db)
    const current = latest(snap)!
    const warnings: string[] = []
    const changes = planProjectInstructions(current, opts.projectBindings ?? [], (message) => warnings.push(message), db && { db, machine: loadMachine() })
    if (opts.globalEnabled !== undefined) {
      const path = agentId === 'project' ? undefined : clientConfigs()[agentId].globalInstructionsPath
      if (!path) throw Error('This agent has no global instruction file. Use project AGENTS.md or the instruction snippet.')
      changes.push(planGlobalInstructions(path, opts.globalEnabled, agentId === 'vscode', current.config.integration.instruction_language))
    }
    return { ...commitClientChanges(agentId, 'instructions', changes), warnings }
  })
}

export function rollbackClientBackup(backupId: string, snap?: ConfigSnapshot) {
  return coordinated(() => {
    const config = latest(snap)
    const paths = Object.values(clientConfigs()).flatMap(({ mcpPath, hooksPath, pluginPath, manifestPath, globalInstructionsPath }) =>
      [mcpPath, hooksPath, pluginPath, manifestPath, globalInstructionsPath].filter((path) => path !== undefined))
    for (const directory of dshProfiles()) paths.push(join(directory, 'cordis.patch.yml'), join(directory, 'ghostmem.mjs'))
    if (config) paths.push(...projectInstructionPaths(config))
    return restoreClientBackup(backupId, new Set(paths), config ? configPath : undefined)
  })
}

export function init(opts: Options): void {
  if (opts.backups) {
    const agents = opts.agents ? selectedAgents(opts.agents) : undefined
    const backups = listClientBackups().filter((backup) => !agents || agents.some((id) => backup.agentId.split(',').includes(id)))
    console.log(JSON.stringify(backups))
    return
  }
  if (opts.rollback !== undefined) {
    console.log(JSON.stringify(rollbackClientBackup(opts.rollback)))
    return
  }
  const result = setupClients(opts)
  for (const warning of result.warnings) process.stderr.write(`${warning}\n`)
  console.log(JSON.stringify({ dryRun: !!opts.dryRun, uninstall: !!opts.uninstall, files: result.modifiedFiles, ...result }))
}
