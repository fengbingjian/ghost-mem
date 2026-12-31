import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { existsSync } from 'node:fs'
import { parseDocument, isSeq } from 'yaml'
import { readClientFile, type FileChange } from './client-backups.js'
import { hash } from './util.js'

export function dshProfiles() {
  return ['desktop', 'web'].map(name => resolve(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', name))
}

export function dshProfile() {
  const profiles = dshProfiles()
  const profile = process.env.GHOSTMEM_DSH_PROFILE
  if (profile === 'desktop' || profile === 'web') return profiles[profile === 'desktop' ? 0 : 1]
  const installed = profiles.find(dir => dshInstalled(join(dir, 'cordis.patch.yml')))
  return installed ?? profiles[existsSync(profiles[0]) ? 0 : 1]
}

const marker = '// ghostmem:init-v1:'
function ownedPlugin(file: Buffer) {
  const text = file.toString('utf8')
  const end = text.indexOf('\n')
  return end > 0 && text.slice(0, end) === marker + hash(text.slice(end + 1))
}

export function pluginInstalled(path: string) {
  const file = readClientFile(path)
  return !!file && ownedPlugin(file.data)
}

// These small adapters run inside the host. Only the CLI resolves authority and reads the database.
const adapters = {
  pi: `export default function ghostmem(pi) {
  pi.on('before_agent_start', async (event, ctx) => {
    const id = ctx.sessionManager.getSessionId()
    if (!id) return
    const text = await inject(ctx.cwd)
    if (!text || ctx.sessionManager.getSessionId() !== id) return
    return { systemPrompt: event.systemPrompt + '\\n\\n' + text }
  })
}
`,
  opencode: `export default {
  id: 'ghostmem',
  async setup(ctx) {
    const cwd = ctx.location?.directory || ctx.location?.project?.directory
    await ctx.session.hook('context', async event => {
      const id = event.sessionID
      if (!id || !Array.isArray(event.messages)) return
      const message = event.messages.find(item => item.role === 'user' && Array.isArray(item.content))
      if (!message || message.content.some(part => part.metadata?.ghostmem)) return
      try {
        const session = await ctx.session.get({ sessionID: id })
        const info = session?.data ?? session
        if (!info || info.parentID || info.parentId || info.location?.directory !== cwd) return
        const text = await inject(cwd)
        if (text) message.content.unshift({ type: 'text', text, metadata: { ghostmem: true } })
      } catch {}
    })
  },
  async server() { return {} }
}
`,
  'deepseek-harness': `import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
export const name = 'ghostmem'
export const inject = ['agents', 'tools']
export function apply(ctx) {
  const started = new WeakSet()
  const mounts = new Map()
  const modules = Promise.all([import('@deepseek-ai/dsh-llm'), import('@deepseek-ai/dsh-mcp-client')]).catch(() => null)
  ctx.on('dispose', async () => {
    const fibers = [...mounts.values()]
    mounts.clear()
    await Promise.allSettled(fibers.map(async fiber => fiber.dispose()))
  })
  ctx.on('agent/disposed', ({ agent }) => { mounts.delete(agent) })
  async function release(agent) {
    const fiber = mounts.get(agent)
    mounts.delete(agent)
    try { await fiber?.dispose() } catch {}
  }
  ctx.on('agent/created', async ({ agent, source, signal }) => {
    const header = agent?.session?.header
    const cwd = header?.cwd
    if (!source || signal?.aborted || !agent?.session?.id || !valid(cwd) || started.has(agent)) return
    if (header.origin === 'subagent' || header.parentSession || agent.status !== 'idle') return
    started.add(agent)
    let root, createUserMessage
    try {
      root = realpathSync(cwd)
      if (root === '/' || root === realpathSync(homedir()) || !statSync(root).isDirectory()) return
      const loaded = await modules
      if (!loaded || signal?.aborted || agent.session.header.cwd !== cwd) return
      const [llm, mcp] = loaded
      createUserMessage = llm.createUserMessage
      const fiber = agent.ctx.plugin(mcp, {
        serverName: 'ghostmem', transport: 'stdio', command: node, startupTimeoutMs: 5000,
        failOnStartupError: true, args: [cli, 'mcp', '--cwd', root],
      })
      mounts.set(agent, fiber)
      const cancel = () => { void release(agent) }
      signal?.addEventListener('abort', cancel, { once: true })
      try { await fiber.await() } finally { signal?.removeEventListener('abort', cancel) }
    } catch {
      await release(agent)
      return
    }
    try {
      if (signal?.aborted || agent.session.header.cwd !== cwd) return release(agent)
      if (agent.status !== 'idle') return
      const text = await recall(root, signal)
      if (signal?.aborted || agent.session.header.cwd !== cwd) return release(agent)
      if (text && mounts.has(agent) && agent.status === 'idle') {
        agent.inject(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'plugin:ghostmem', plugin: 'ghostmem' } }))
      }
    } catch {}
  })
}
`,
}

type Adapter = keyof typeof adapters
export function pluginChange(path: string, agent: Adapter, node: string, cli: string, uninstall: boolean, warn: (message: string) => void): FileChange | undefined {
  const before = readClientFile(path)
  if (before && !ownedPlugin(before.data)) {
    warn(`GhostMem preserved the user-managed plugin at ${path}.`)
    return
  }
  if (uninstall) return before && { path, before, after: undefined }
  const body = `import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'
const node = ${JSON.stringify(node)}
const cli = ${JSON.stringify(cli)}
const valid = cwd => typeof cwd === 'string' && isAbsolute(cwd)
function recall(cwd, signal) {
  if (!valid(cwd) || signal?.aborted) return Promise.resolve('')
  return new Promise(resolve => {
    execFile(node, [cli, 'inject', '--source', '${agent}', '--cwd', cwd],
      { cwd, signal, timeout: ${agent === 'deepseek-harness' ? 5000 : 1000}, maxBuffer: 16384, encoding: 'utf8' }, (error, text) => resolve(error ? '' : text))
  }).catch(() => '')
}
${agent === 'deepseek-harness' ? '' : 'const inject = recall\n'}${adapters[agent]}`
  const after = Buffer.from(marker + hash(body) + '\n' + body)
  if (!before?.data.equals(after)) return { path, before, after }
}

const dshId = 'ghostmem-runtime'
const dshRow = { insert: [{ id: dshId, name: './ghostmem.mjs' }] }
export const dshBlock = '# >>> GhostMem >>>\n- insert:\n    - id: ghostmem-runtime\n      name: ./ghostmem.mjs\n# <<< GhostMem <<<\n'

// Cordis rewrites the patch on save, including blank lines before the closing comment.
function managedDshBlock(raw: string, rows: unknown[]) {
  const block = raw.match(/^# >>> GhostMem >>>\r?\n([\s\S]*?)^# <<< GhostMem <<<[ \t]*(?:\r?\n|$)/m)
  if (!block || block[1].includes('#')) return
  const parsed = parseDocument(block[1])
  if (parsed.errors.length || JSON.stringify(parsed.toJS()) !== JSON.stringify([dshRow])) return
  if (rows.filter(row => JSON.stringify(row) === JSON.stringify(dshRow)).length !== 1) return
  return block[0]
}

export function dshPatch(path: string, uninstall: boolean, warn: (message: string) => void): FileChange | undefined {
  const before = readClientFile(path)
  const raw = before?.data.toString('utf8') ?? ''
  const doc = parseDocument(raw || '[]')
  if (doc.errors.length || (!isSeq(doc.contents) && doc.toJS() !== null)) throw Error('Expected a DSH patch sequence')
  const rows = doc.toJS() as Array<{ id?: string; name?: string; config?: { serverName?: string; servers?: { ghostmem?: unknown } }; insert?: unknown[] }> | null
  const entries = rows ?? []
  const owned = managedDshBlock(raw, entries)
  if (owned) {
    if (!uninstall) return
    const rest = raw.replace(owned, '')
    return { path, before, after: Buffer.from(rest || '[]\n') }
  }
  if (uninstall) return
  if (raw.includes('# >>> GhostMem >>>') || entries.some(row => [row, ...(Array.isArray(row?.insert) ? row.insert : [])].some(value => {
    const item = value as NonNullable<typeof rows>[number]
    return item?.id === dshId || item?.name === './ghostmem.mjs' || item?.config?.serverName === 'ghostmem' || item?.config?.servers?.ghostmem
  }))) {
    warn('GhostMem preserved an existing DeepSeek Harness configuration.')
    return
  }
  const existing = entries.length === 0 ? raw.replace(/^([ \t]*)\[\]([ \t]*(?:#.*)?)$/m, '$1$2') : raw
  const prefix = existing + (existing && !existing.endsWith('\n') ? '\n' : '')
  const contents = prefix + dshBlock
  const merged = parseDocument(contents)
  if (merged.errors.length || JSON.stringify(merged.toJS()) !== JSON.stringify([...entries, dshRow]))
    throw Error('Cannot append a DSH plugin without changing existing YAML')
  return { path, before, after: Buffer.from(contents) }
}

export function dshInstalled(path: string) {
  try {
    const raw = readClientFile(path)?.data.toString('utf8')
    if (!raw?.includes('# >>> GhostMem >>>')) return false
    const doc = parseDocument(raw)
    return !doc.errors.length && isSeq(doc.contents) && !!managedDshBlock(raw, doc.toJS())
  } catch { return false }
}
