import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { parse } from 'yaml'
import { normalizeGitRemote, type Config } from '../src/config.js'

const cliPath = resolve('dist/cli.js')
const cleanups: (() => Promise<void>)[] = []
let sandbox: string, home: string, env: Record<string, string>, configPath: string

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'ghostmem-project-registration-')))
  home = join(sandbox, 'home')
  mkdirSync(home)
  const xdg = join(home, '.config')
  env = {
    PATH: process.env.PATH ?? '', NODE_ENV: 'test',
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg,
    XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'), GEMINI_CLI_HOME: home,
    CODEX_HOME: join(home, '.codex'), OPENCODE_CONFIG: join(xdg, 'opencode/opencode.json'),
    PI_CODING_AGENT_DIR: join(home, '.pi/agent'), GHOSTMEM_HOME: join(home, '.ghostmem'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  }
  configPath = join(env.GHOSTMEM_HOME, 'config.yaml')
})

afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0).map((cleanup) => cleanup()))
  rmSync(sandbox, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}
function repo(name = 'repo', origin?: string) {
  const path = join(sandbox, name)
  mkdirSync(path, { recursive: true })
  git(path, 'init', '-b', 'main')
  if (origin) git(path, 'remote', 'add', 'origin', origin)
  return path
}
function cli(...args: string[]) {
  return JSON.parse(execFileSync(process.execPath, [cliPath, ...args], {
    cwd: home, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }))
}
function config(): Config {
  return parse(readFileSync(configPath, 'utf8'))
}

async function connect(startup: string, options: { cwd?: string; roots?: () => string[] } = {}) {
  const client = new Client({ name: 'ghostmem-project-registration-test', version: '1.0.0' }, {
    capabilities: options.roots ? { roots: { listChanged: true } } : {},
  })
  if (options.roots) {
    const list = options.roots
    client.setRequestHandler(ListRootsRequestSchema, () => ({
      roots: list().map((path) => ({ uri: pathToFileURL(path).href })),
    }))
  }
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [cliPath, 'mcp', ...(options.cwd ? ['--cwd', options.cwd] : [])], cwd: startup, env, stderr: 'pipe' })
  transport.stderr?.on('data', () => {})
  cleanups.push(() => client.close())
  await client.connect(transport)
  return client
}
async function tool(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args })
  if (!Array.isArray(result.content) || result.content[0]?.type !== 'text') throw Error('Expected an MCP text result')
  return { isError: result.isError === true, text: String(result.content[0].text) }
}
async function value(client: Client, name: string, args?: Record<string, unknown>) {
  const result = await tool(client, name, args)
  if (result.isError) throw Error(result.text)
  return JSON.parse(result.text)
}
async function denied(client: Client, cwd: string) {
  expect(await tool(client, 'memory_search', { query: 'note', cwd })).toMatchObject({
    isError: true, text: 'Access denied: requested cwd outside authorized boundary',
  })
}
const context = (client: Client, cwd?: string) => value(client, 'memory_context', cwd ? { cwd } : {})

test('a new Git repo auto-registers in full mode, with a clean Git status and first-session memory', async () => {
  const path = repo('repo', 'https://username:fake-password@example.com/Org/Repo.git')
  const [client, concurrent] = await Promise.all([connect(path), connect(path)])
  const [saved, concurrentContext] = await Promise.all([
    value(client, 'memory_save', {
      scope_type: 'project', tier: 'episodic', title: 'First note', content: 'Remember the first session',
    }),
    context(concurrent),
  ])
  expect(await value(client, 'memory_read', { ids: [saved.id] })).toMatchObject([{ id: saved.id }])
  const info = await context(client)
  expect(info).toMatchObject({ status: 'linked', project: { name: 'repo', auto_registered: true, repo_identity: 'example.com/org/repo' } })
  expect(concurrentContext.project.id).toBe(info.project.id)
  expect(config().projects).toMatchObject([{ id: info.project.id, bindings: [{ path, git_mode: 'full' }] }])
  expect(existsSync(join(path, '.memory/index.md'))).toBe(true)
  expect(git(path, 'status', '--porcelain')).toBe('')
})

test('launching in nested directories registers the canonical Git top, including an explicit launch cwd', async () => {
  const path = repo()
  const deep = join(path, 'src/deep')
  mkdirSync(deep, { recursive: true })
  const client = await connect(deep)
  await value(client, 'memory_search', { query: 'note', cwd: deep })
  expect(config().projects[0].bindings.map((b) => b.path)).toEqual([path])
  const other = repo('other')
  const nested = join(other, 'src')
  mkdirSync(nested)
  const pinned = await connect(home, { cwd: nested, roots: () => [] })
  expect((await context(pinned)).project.name).toBe('other')
  expect(config().projects[1].bindings.map((b) => b.path)).toEqual([other])
})

test('tool cwd cannot enroll an unrelated Git repo from home or an already linked startup', async () => {
  const foreign = repo('foreign')
  const fromHome = await connect(home)
  expect(await context(fromHome)).toMatchObject({ status: 'restricted' })
  await denied(fromHome, foreign)
  expect(config().projects).toEqual([])
  const approved = repo('approved')
  cli('link', approved)
  const fromApproved = await connect(approved)
  await denied(fromApproved, foreign)
  expect(config().projects.flatMap((p) => p.bindings.map((b) => b.path))).toEqual([approved])
})

test('MCP roots enroll trusted repos with mixed grants, and revocation and refresh failure suppress startup', async () => {
  const startup = repo('startup')
  const a = repo('root-a'), b = repo('root-b'), extra = repo('root-extra'), foreign = repo('foreign')
  let roots = [a]
  let refreshFails = false
  const client = await connect(startup, { roots: () => {
    if (refreshFails) throw Error('test roots refresh failure')
    return roots
  } })
  expect((await context(client)).project.name).toBe('root-a')
  roots = [a, b, extra]
  await client.sendRootsListChanged()
  await denied(client, foreign)
  expect(config().projects).toHaveLength(1)
  expect((await context(client, b)).project.name).toBe('root-b')
  expect((await context(client, a)).project.name).toBe('root-a')
  roots = []
  await client.sendRootsListChanged()
  expect(await context(client)).toMatchObject({ status: 'restricted' })
  await denied(client, startup)
  refreshFails = true
  await client.sendRootsListChanged()
  expect(await context(client)).toMatchObject({ status: 'restricted' })
  expect(config().projects.flatMap((project) => project.bindings.map((binding) => binding.path))).toEqual([a, b])
})

test('explicit unlink blocks both existing and fresh connections until explicit link, and removes managed instructions', async () => {
  const path = repo()
  cli('config', 'set', 'integration.instruction_mode', 'project')
  const first = await connect(path)
  const { project } = await context(first)
  expect(readFileSync(join(path, 'AGENTS.md'), 'utf8')).toContain('ghostmem:init-v1:start')
  expect(git(path, 'status', '--porcelain')).toBe('')
  cli('unlink', path)
  expect(existsSync(join(path, 'AGENTS.md'))).toBe(false)
  expect(existsSync(join(path, '.memory/index.md'))).toBe(false)
  expect(readFileSync(join(path, '.git/info/exclude'), 'utf8')).not.toContain('GhostMem Agents Instructions')
  expect(await context(first)).toMatchObject({ status: 'restricted' })
  expect(await context(await connect(path))).toMatchObject({ status: 'restricted' })
  expect(config().projects[0].bindings).toEqual([])
  expect(cli('link', path).id).toBe(project.id)
  expect((await context(await connect(path))).project.id).toBe(project.id)
  expect(await context(first)).toMatchObject({ status: 'restricted' })

  const other = repo('nested-binding')
  const subdir = join(other, 'src')
  mkdirSync(subdir)
  cli('link', subdir)
  cli('unlink', subdir)
  expect(await context(await connect(other))).toMatchObject({ status: 'restricted' })
  expect(config().projects.flatMap((p) => p.bindings.map((binding) => binding.path))).toEqual([path])
})

test('normalizes remote transports and deduplicates links and auto-registration without storing credentials', async () => {
  const cases = [
    ['https://user:fake-secret@GITHUB.com/Org/Repo.git/?token=fake-query#fake-fragment', 'github.com/org/repo'],
    ['http://fake-token@github.com/Org/Repo/', 'github.com/org/repo'],
    ['git@GITHUB.COM:Org/Repo.git', 'github.com/org/repo'],
    ['git://github.com:9418/Org/Repo.git', 'github.com/org/repo'],
    ['ssh://git@gitlab.example.com:2222/team/sub/repo.git', 'gitlab.example.com:2222/team/sub/repo'],
    ['ssh://git@github.com:22/Org/Repo.git', 'github.com/org/repo'],
  ]
  for (const [raw, identity] of cases) expect(normalizeGitRemote(raw)).toBe(identity)
  for (const raw of ['/tmp/foo', 'file:///tmp/foo', '../foo', './org/repo', 'org/repo.git', 'https:///foo', 'https://', 'https://bad host/org/repo'])
    expect(normalizeGitRemote(raw)).toBeUndefined()

  const a = repo('clone-a', cases[0][0]), b = repo('clone-b', cases[2][0]), c = repo('clone-c', cases[1][0])
  // Simulate a legacy binding created before an origin was available.
  git(a, 'remote', 'remove', 'origin')
  const legacy = cli('link', a)
  expect(legacy.repo_identity).toBeUndefined()
  git(a, 'remote', 'add', 'origin', cases[0][0])
  expect(cli('link', b)).toMatchObject({ id: legacy.id, repo_identity: 'github.com/org/repo' })
  expect((await context(await connect(c))).project.id).toBe(legacy.id)
  expect(config().projects).toMatchObject([{ id: legacy.id, bindings: [{ path: a }, { path: b }, { path: c }] }])
  expect(readFileSync(configPath, 'utf8')).not.toMatch(/fake-(?:secret|token|query|fragment)|user:|git@/)
})

test('a new worktree auto-binds to the linked project and an unlinked worktree cannot inherit back in MCP', async () => {
  const path = repo()
  const tree = git(path, 'write-tree')
  const initial = git(path, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit-tree', tree, '-m', 'fixture')
  git(path, 'update-ref', 'HEAD', initial)
  const project = cli('link', path)
  const worktree = join(sandbox, 'worktree')
  git(path, 'worktree', 'add', '-b', 'worktree', worktree)
  const client = await connect(worktree)
  expect((await context(client)).project.id).toBe(project.id)
  expect(config().projects).toMatchObject([{ id: project.id, bindings: [{ path }, { path: worktree }] }])
  expect(existsSync(join(worktree, '.memory/index.md'))).toBe(true)
  expect(git(worktree, 'status', '--porcelain')).toBe('')
  cli('unlink', worktree)
  expect(await context(client)).toMatchObject({ status: 'restricted' })
  expect(await context(await connect(home, { roots: () => [worktree] }))).toMatchObject({ status: 'restricted' })
})

test('mcp-only writes zero files in Git, and disabling enrollment keeps a new repository restricted', async () => {
  cli('config', 'set', 'integration.instruction_mode', 'project')
  expect(cli('config', 'set', 'integration.auto_register_mode', 'mcp-only')).toBe('mcp-only')
  expect(cli('config', 'get', 'integration.auto_register_mode')).toBe('mcp-only')
  const path = repo()
  const before = readdirSync(path, { recursive: true }).sort()
  const exclude = readFileSync(join(path, '.git/info/exclude'))
  expect((await context(await connect(path))).status).toBe('linked')
  expect(config().projects[0].bindings[0].git_mode).toBe('mcp-only')
  expect(readdirSync(path, { recursive: true }).sort()).toEqual(before)
  expect(readFileSync(join(path, '.git/info/exclude'))).toEqual(exclude)
  cli('unlink', path)
  expect(await context(await connect(path))).toMatchObject({ status: 'restricted' })
  expect(cli('config', 'set', 'integration.auto_register', 'false')).toBe(false)
  expect(cli('config', 'get', 'integration.auto_register')).toBe(false)
  const disabled = repo('disabled')
  expect(await context(await connect(disabled))).toMatchObject({ status: 'restricted' })
  expect(config().projects).toHaveLength(1)
  expect(readdirSync(disabled)).toEqual(['.git'])
})

test('an unlinked plain directory stays restricted', async () => {
  const plain = join(sandbox, 'plain')
  mkdirSync(plain)
  const restricted = await context(await connect(plain))
  expect(restricted).toMatchObject({ status: 'restricted', policies: { allow_global_read: true, core_approval: 'agent' } })
  expect(restricted).not.toHaveProperty('allow_global_read')
  expect(restricted).not.toHaveProperty('core_approval')
  expect(restricted).not.toHaveProperty('scope_taxonomy')
  expect(config().projects).toEqual([])
  expect(readdirSync(plain)).toEqual([])
})

test('the Web UI API patches auto-registration settings without clobbering instruction mode', async () => {
  cli('config', 'set', 'integration.instruction_mode', 'project')
  const child = spawn(process.execPath, [cliPath, 'ui', '--port', '0', '--no-open', '--no-auth'], {
    cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stderr.resume()
  cleanups.push(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const closed = once(child, 'close')
    child.kill('SIGTERM')
    await closed
  })
  const lines = createInterface({ input: child.stdout })
  let url: string | undefined
  for await (const line of lines) {
    url = /GhostMem UI: (http:\/\/127\.0\.0\.1:\d+)/.exec(line)?.[1]
    if (url) break
  }
  expect(url).toBeDefined()
  const endpoint = `${url}/api/config`
  const read = async () => {
    const response = await fetch(endpoint)
    expect(response.status).toBe(200)
    return response.json()
  }
  const previous = await read()
  expect(previous.config.integration).toEqual({ instruction_mode: 'project', instruction_language: 'en', auto_register: true, auto_register_mode: 'full' })
  const patch = { auto_register: false, auto_register_mode: 'mcp-only' }
  const response = await fetch(endpoint, {
    method: 'PATCH', headers: { Origin: url!, 'Content-Type': 'application/json' },
    body: JSON.stringify({ integration: patch, expectedConfigHash: previous.configHash }),
  })
  expect(response.status, await response.text()).toBe(200)
  expect((await read()).config.integration).toEqual({ instruction_mode: 'project', instruction_language: 'en', ...patch })
})
