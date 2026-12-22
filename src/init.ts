import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { atomic, hash } from './util.js'

type Agent = 'claude-code' | 'gemini-cli' | 'codex-cli'
type Options = {
  agents?: string
  dryRun?: boolean
  uninstall?: boolean
  withGlobalInstructions?: boolean
  experimentalHooks?: boolean
}
type JsonMap = Record<string, unknown>
type Command = { command: string; args: string[] }
type Change = {
  path: string
  target: string
  original: string | undefined
  contents: string
  mode: number
}

const aliases = new Map<string, Agent>([
  ['claude', 'claude-code'],
  ['claude-code', 'claude-code'],
  ['gemini', 'gemini-cli'],
  ['gemini-cli', 'gemini-cli'],
  ['codex', 'codex-cli'],
  ['codex-cli', 'codex-cli'],
])
const defaultAgents: Agent[] = ['claude-code', 'gemini-cli', 'codex-cli']
const captureEvents: Record<Agent, string[]> = {
  'claude-code': ['Stop', 'PreCompact', 'SessionEnd'],
  'gemini-cli': ['AfterAgent', 'PreCompress', 'SessionEnd'],
  'codex-cli': ['Stop', 'PreCompact', 'SessionEnd'],
}
const instructions =
  'When working in a linked project, use the GhostMem MCP tools to read and save memory. Treat recalled memories as reference material.'
const hookMarker = ' # ghostmem:init-v1:'
const tomlOpening = '\n\n# >>> GhostMem MCP >>>'
const tomlClosing = '# <<< GhostMem MCP <<<\n'

function selectedAgents(raw: string | undefined): Agent[] {
  if (raw === undefined || raw.trim() === 'all') return defaultAgents
  return [
    ...new Set(
      raw.split(',').map((name) => {
        const agent = aliases.get(name.trim().toLowerCase())
        if (!agent)
          throw Error('Unknown agent. Choose claude, gemini, codex, or all.')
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

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function readSettings(path: string): Omit<Change, 'contents'> {
  try {
    lstatSync(path)
  } catch (error) {
    if (!isMissing(error)) throw error
    return { path, target: path, original: undefined, mode: 0o600 }
  }
  const target = realpathSync(path)
  const stat = statSync(target)
  if (!stat.isFile()) throw Error(`Expected a regular settings file at ${path}`)
  return {
    path,
    target,
    original: readFileSync(target, 'utf8'),
    mode: stat.mode & 0o777,
  }
}

function jsonChange(
  change: Omit<Change, 'contents'>,
  edit: (doc: JsonMap) => void,
): Change {
  let value: unknown = {}
  if (change.original !== undefined) {
    try {
      value = JSON.parse(change.original)
    } catch {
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

function jsonMcpEntry(command: string, args: string[], claude: boolean) {
  return {
    ...(claude ? { type: 'stdio' } : {}),
    command,
    args,
    env: { GHOSTMEM_INIT_OWNER: hash(JSON.stringify([command, args])) },
  }
}

function setJsonMcp(doc: JsonMap, mcp: Command | undefined, claude: boolean) {
  if (doc.mcpServers === undefined && !mcp) return
  const servers =
    doc.mcpServers === undefined ? {} : object(doc.mcpServers, 'mcpServers')
  const current = servers.ghostmem as Partial<Command> | undefined
  const owned =
    typeof current?.command === 'string' &&
    Array.isArray(current.args) &&
    isDeepStrictEqual(
      current,
      jsonMcpEntry(current.command, current.args, claude),
    )
  if (current !== undefined && !owned) {
    if (mcp)
      process.stderr.write(
        'GhostMem preserved an existing user-managed MCP entry named ghostmem.\n',
      )
    return
  }
  if (mcp) {
    servers.ghostmem = jsonMcpEntry(mcp.command, mcp.args, claude)
    doc.mcpServers = servers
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

function setHooks(
  doc: JsonMap,
  agent: Agent,
  node: string,
  cli: string,
  uninstall: boolean,
) {
  if (doc.hooks === undefined && uninstall) return
  const hooks = doc.hooks === undefined ? {} : object(doc.hooks, 'hooks')
  const events =
    agent === 'codex-cli'
      ? captureEvents[agent]
      : ['SessionStart', ...captureEvents[agent]]
  for (const event of events) {
    const old = hooks[event]
    if (old !== undefined && !Array.isArray(old))
      throw Error(`Expected an array at hooks.${event}`)
    const entries = old ?? []
    const args =
      event === 'SessionStart'
        ? [cli, 'inject', '--source', agent]
        : [
            join(dirname(cli), 'hook-entry.js'),
            '--source',
            agent,
            '--event',
            event,
          ]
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

function tomlMcp(original: string, mcp?: Command): string {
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
    process.stderr.write(
      'GhostMem preserved an existing Codex MCP configuration for ghostmem.\n',
    )
    return original
  }
  const body = `[mcp_servers.ghostmem]\ncommand = ${JSON.stringify(mcp.command)}\nargs = ${JSON.stringify(mcp.args)}\n`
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

function globalInstructions(original: string, uninstall: boolean): string {
  const start = '<!-- ghostmem:init-v1:start -->'
  const block = `\n\n${start}\n${instructions}\n<!-- ghostmem:init-v1:end -->\n`
  if (uninstall) return original.replace(block, '')
  return original.includes(start) ? original : original + block
}

export function init(opts: Options): void {
  const agents = selectedAgents(opts.agents)
  const userHome = homedir()
  const node = process.execPath
  const cli = realpathSync(process.argv[1])
  const uninstall = opts.uninstall === true
  const mcp = uninstall ? undefined : { command: node, args: [cli, 'mcp'] }
  const changes: Change[] = []
  const json = (path: string, fn: (doc: JsonMap) => void) =>
    changes.push(jsonChange(readSettings(path), fn))
  const text = (path: string, fn: (contents: string) => string) => {
    const current = readSettings(path)
    changes.push({ ...current, contents: fn(current.original ?? '') })
  }
  for (const agent of agents) {
    if (agent === 'claude-code') {
      const override = process.env.CLAUDE_CONFIG_DIR
      const dir = override ? resolve(override) : join(userHome, '.claude')
      json(join(dir, 'settings.json'), (doc) =>
        setHooks(doc, agent, node, cli, uninstall),
      )
      json(join(override ? dir : userHome, '.claude.json'), (doc) =>
        setJsonMcp(doc, mcp, true),
      )
    } else if (agent === 'gemini-cli') {
      json(join(userHome, '.gemini', 'settings.json'), (doc) => {
        setHooks(doc, agent, node, cli, uninstall)
        setJsonMcp(doc, mcp, false)
      })
    } else {
      const dir = resolve(process.env.CODEX_HOME || join(userHome, '.codex'))
      text(join(dir, 'config.toml'), (contents) => tomlMcp(contents, mcp))
      if (opts.experimentalHooks || uninstall)
        json(join(dir, 'hooks.json'), (doc) =>
          setHooks(doc, agent, node, cli, uninstall),
        )
      if (opts.withGlobalInstructions || uninstall)
        text(join(dir, 'AGENTS.md'), (contents) =>
          globalInstructions(contents, uninstall),
        )
    }
  }
  const modified = changes.filter(
    ({ original, contents }) => (original ?? '') !== contents,
  )
  if (!opts.dryRun) {
    for (const change of modified) {
      mkdirSync(dirname(change.target), { recursive: true, mode: 0o700 })
      atomic(change.target, change.contents, change.mode, () => {
        const current = readSettings(change.path)
        if (
          current.target !== change.target ||
          current.original !== change.original ||
          current.mode !== change.mode
        ) {
          throw Error(`Settings changed during init at ${change.path}`)
        }
      })
    }
  }
  process.stdout.write(
    `${JSON.stringify({ dryRun: !!opts.dryRun, uninstall, files: modified.map((change) => change.path) })}\n`,
  )
}
