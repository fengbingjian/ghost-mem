import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { parse, stringify } from 'yaml'
import type { Config, Project } from '../src/config.js'
import type { WorkspaceBundle } from '../src/bundle/schema.js'
import { projectLinkSlugs } from '../src/taxonomy.js'
import { hash, uuid } from '../src/util.js'

const cli = resolve('dist/cli.js')
const date = '2025-12-01T09:00:00.000Z'
const cleanup: (() => Promise<unknown>)[] = []
let root: string, state: string, yaml: string, env: Record<string, string>, machine: string, foreign: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ghostmem-links-'))
  state = join(root, 'state')
  yaml = join(state, 'config.yaml')
  const home = join(root, 'home')
  mkdirSync(home)
  env = { PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home, NODE_ENV: 'test', GHOSTMEM_HOME: state,
    XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
  machine = uuid()
  foreign = uuid()
  mkdirSync(state)
  writeFileSync(join(state, 'machine.json'), JSON.stringify({ version: 1, machine_id: machine, label: 'Fixture machine', created_at: date }), { mode: 0o600 })
})
afterEach(async () => {
  try { await Promise.all(cleanup.splice(0).reverse().map((close) => close())) }
  finally { rmSync(root, { recursive: true, force: true }) }
})

function cliResult(args: string[], overrides: Record<string, string> = {}) {
  return spawnSync(process.execPath, [cli, ...args], { cwd: root, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 20_000 })
}
function run<T = any>(...args: string[]): T {
  const result = cliResult(args)
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout)
}
function git(cwd: string, ...args: string[]) {
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
  return result.stdout.trim()
}
function db<T>(fn: (connection: DatabaseSync) => T): T {
  const connection = new DatabaseSync(join(state, 'memory.db'))
  try { return fn(connection) } finally { connection.close() }
}
function configure(edit: (config: Config) => void) {
  const config = parse(readFileSync(yaml, 'utf8')) as Config
  edit(config)
  writeFileSync(yaml, stringify(config))
}
const configHash = () => hash(readFileSync(yaml))
const bindingPath = (project: Project) => project.bindings[0].path
const file = (project: Project, path: string) => join(bindingPath(project), '.memory', path)
const projected = (project: Project, path = 'index.md') => readFileSync(file(project, path), 'utf8')

function fixture() {
  const create = (name: string, mode = 'projection-only') => {
    const cwd = join(root, name)
    mkdirSync(cwd)
    git(cwd, 'init', '-b', 'main', '--quiet')
    git(cwd, 'remote', 'add', 'origin', `https://example.invalid/org/${name}.git`)
    return run<Project>('link', cwd, '--mode', mode, '--description', `${name} project description`)
  }
  run('config', 'set', 'projection.inline_doc_max_entries', '0')
  return { a: create('A'), b: create('B'), c: create('C'), d: create('D', 'mcp-only') }
}
const link = (a: Project, b: Project) => run('project', 'link-memory', b.id, '--project', a.id)
const unlink = (a: Project, b: Project) => run('project', 'unlink-memory', b.id, '--project', a.id)

function seed(connection: DatabaseSync, project: Project, title: string, options: {
  scope?: 'group' | 'template' | 'global'; owner?: string; tier?: string; status?: string; category?: string;
  machine?: string; topic?: string; kind?: string; session?: string; supersedes?: string; content?: string
} = {}) {
  const id = uuid(), text = options.content ?? title
  connection.prepare(`INSERT INTO memories (id, scope_type, scope_id, tier, category, title, summary, content, tags,
    memory_kind, status, locality, machine_id, topic, source_session_id, evidence_json, supersedes_id,
    content_hash, fingerprint, search_text, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, options.scope ?? 'project', options.owner ?? project.id, options.tier ?? 'core', options.category ?? 'conventions',
      title, '', text, '["fixture"]', options.kind ?? 'note', options.status ?? 'active', options.machine ? 'machine' : 'portable',
      options.machine ?? null, options.topic ?? null, options.session ?? null, JSON.stringify([{ turn_id: 'private-evidence' }]),
      options.supersedes ?? null, hash(text), hash(text), text, date, date)
  return id
}

async function connect(project: Project, overrides: Record<string, string> = {}) {
  const client = new Client({ name: 'project-links-test', version: '1' })
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp', '--cwd', bindingPath(project)],
    env: { ...env, ...overrides }, cwd: root, stderr: 'pipe' })
  transport.stderr?.on('data', () => {})
  cleanup.push(() => client.close())
  await client.connect(transport)
  return client
}
async function tool(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name: `memory_${name}`, arguments: args })
  if (!Array.isArray(result.content) || result.content[0]?.type !== 'text') throw Error('Expected MCP text output')
  return { error: Boolean(result.isError), text: result.content[0].text }
}
async function mcp(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await tool(client, name, args)
  expect(result.error, result.text).toBe(false)
  return JSON.parse(result.text)
}

function begin(args: string[], overrides: Record<string, string> = {}) {
  const child = spawn(process.execPath, [cli, ...args], { cwd: root, env: { ...env, ...overrides }, stdio: ['ignore', 'pipe', 'pipe'] })
  const closed = once(child, 'close')
  let errors = ''
  child.stderr.setEncoding('utf8').on('data', (data) => { errors += data })
  cleanup.push(async () => { child.kill('SIGTERM'); await closed })
  return { child, closed, errors: () => errors }
}
async function until(path: string, child?: ChildProcess) {
  const deadline = Date.now() + 8000
  while (!existsSync(path)) {
    if (Date.now() > deadline || (child && (child.exitCode !== null || child.signalCode))) throw Error(`Did not reach ${path}`)
    await delay(20)
  }
}
async function startUi() {
  run('config', 'set', 'ui.auth', 'false')
  const { child, errors } = begin(['ui', '--port', '0', '--no-open'])
  const lines = createInterface({ input: child.stdout! })
  const base = await new Promise<string>((done, fail) => {
    const timer = setTimeout(() => fail(Error(`UI timeout: ${errors()}`)), 8000)
    lines.on('line', (line) => {
      const url = /http:\/\/127\.0\.0\.1:\d+/.exec(line)?.[0]
      if (url) { clearTimeout(timer); done(url) }
    })
    child.once('exit', () => { clearTimeout(timer); fail(Error(`UI exited: ${errors()}`)) })
  })
  return async (path: string, method = 'GET', body?: object, status = 200) => {
    const response = await fetch(`${base}${path}`, { method,
      headers: { Origin: base, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
    const data = await response.json()
    expect(response.status, JSON.stringify(data)).toBe(status)
    return data
  }
}

test('legacy YAML defaults, validation, stable edges, and directory unbinding', () => {
  const { a, b, c } = fixture()
  const initial = parse(readFileSync(yaml, 'utf8'))
  for (const project of initial.projects) project.linked_projects = []
  writeFileSync(yaml, stringify(initial))
  expect(run('project', 'list-links', '--cwd', bindingPath(a))).toEqual([])
  for (const [invalid, error] of [[[a.id], /itself/], [[uuid()], /unknown linked project.*in A/], [[b.id, b.id], /duplicate linked project/]] as const) {
    const modified = structuredClone(initial)
    modified.projects[0].linked_projects = invalid
    writeFileSync(yaml, stringify(modified))
    expect(cliResult(['project', 'list-links', '--project', a.id]).stderr).toMatch(error)
  }
  writeFileSync(yaml, stringify(initial))
  expect(run('project', 'link-memory', 'B', '--cwd', bindingPath(a))).toMatchObject({ changed: true, direction: 'A → B' })
  expect(link(a, b)).toMatchObject({ changed: false })
  expect(run('project', 'list-links', '--incoming', '--project', 'B')).toMatchObject([{ id: a.id, direction: 'A → B' }])
  link(b, c)
  link(c, a)
  link(b, a)
  expect(run('project', 'list-links', '--project', c.id)).toMatchObject([{ id: a.id }])
  expect(cliResult(['project', 'link-memory', a.id, '--project', a.id]).stderr).toMatch(/itself/)
  run('unlink', bindingPath(b))
  expect(run('project', 'list-links', '--project', a.id)).toMatchObject([{ id: b.id }])
  expect(run('project', 'list-links', '--project', b.id)).toHaveLength(2)
})

test('MCP enforces one hop, SQL visibility, the linked allowlist and all write boundaries', async () => {
  const { a, b, c, d } = fixture()
  const group = run('group', 'create', 'Private Group')
  const { result: template } = run('template', 'create', 'Private Template')
  run('group', 'add', group.id, '--project', b.id)
  run('template', 'attach', template.id, '--project', b.id)
  run('config', 'set', 'scopes.core_approval', 'all')
  const session = uuid(), turn = uuid()
  const rows = db((conn) => {
    conn.prepare(`INSERT INTO sessions(id,source_agent,external_session_id,project_id,machine_id,cwd,started_at,last_event_at)
      VALUES(?,'claude-code','private-session',?,?,?,?,?)`).run(session, b.id, machine, bindingPath(b), date, date)
    conn.prepare(`INSERT INTO session_turns(id,session_id,machine_id,turn_index,role,content,content_hash,search_text,ts)
      VALUES(?,?,?,0,'user','linktoken transcript','hash','linktoken transcript',?)`).run(turn, session, machine, date)
    const superseded = seed(conn, b, 'linktoken superseded', { status: 'superseded' })
    return { own: seed(conn, a, 'linktoken own'), portable: seed(conn, b, 'linktoken portable', { session, supersedes: superseded }),
      local: seed(conn, b, 'linktoken local', { machine }), remote: seed(conn, b, 'linktoken remote', { machine: foreign }),
      c: seed(conn, c, 'linktoken transitive'), d: seed(conn, d, 'linktoken unrelated'), superseded,
      episodic: seed(conn, b, 'linktoken episodic', { tier: 'episodic' }),
      summary: seed(conn, b, 'linktoken summary', { kind: 'session_summary', tier: 'episodic', category: 'session_summary', session, machine }),
      archived: seed(conn, b, 'linktoken archived', { status: 'archived' }),
      candidate: seed(conn, b, 'linktoken candidate', { status: 'candidate' }),
      rejected: seed(conn, b, 'linktoken rejected', { status: 'rejected' }),
      group: seed(conn, b, 'linktoken group', { scope: 'group', owner: group.id }),
      template: seed(conn, b, 'linktoken template', { scope: 'template', owner: template.id }),
      global: seed(conn, b, 'linktoken global', { scope: 'global', owner: 'global' }) }
  })
  link(a, b)
  link(b, c)
  const [client, reverse, otherMachine, mcpOnly] = await Promise.all([
    connect(a), connect(b), connect(a, { GHOSTMEM_MACHINE_ID: foreign }), connect(d),
  ])
  const ids = (results: { id: string }[]) => results.map(({ id }) => id).sort()
  const search = (scopes?: string[], extra = {}) => mcp(client, 'search', { query: 'linktoken', scopes, ...extra })
  expect(ids(await search())).toEqual([rows.own, rows.portable, rows.local, rows.global].sort())
  expect(ids(await search(['project']))).toEqual([rows.own])
  expect(ids(await search(['project', 'linked']))).toEqual([rows.own, rows.portable, rows.local].sort())
  expect(ids(await search(['linked']))).toEqual([rows.portable, rows.local].sort())
  expect(await search(['linked'], { layers: ['episodic', 'transcript'] })).toEqual([])
  expect(await search(undefined, { layers: ['episodic', 'transcript'] })).toEqual([])
  const topLinked = [rows.portable, rows.local].sort().at(-1)!
  expect(ids(await search(['linked'], { limit: 1 }))).toEqual([topLinked])
  expect(ids(await mcp(otherMachine, 'search', { query: 'linktoken', scopes: ['linked'] }))).toEqual([rows.portable, rows.remote].sort())
  const notFound = await tool(client, 'read', { ids: [uuid()] })
  expect(notFound.error).toBe(true)
  for (const id of [rows.episodic, rows.summary, rows.archived, rows.superseded, rows.rejected, rows.candidate, rows.remote, rows.c, rows.d, rows.group, rows.template]) {
    expect(await tool(client, 'read', { ids: [id] })).toEqual(notFound)
  }
  expect(await tool(client, 'read', { ids: [rows.portable, rows.candidate] })).toEqual(notFound)
  expect(await tool(client, 'read', { session_id: session })).toEqual(notFound)
  expect(await tool(reverse, 'read', { ids: [rows.own] })).toEqual(notFound)
  expect((await tool(client, 'context', { cwd: bindingPath(b) })).text).toMatch(/Access denied|outside authorized boundary/i)
  const forbidden = ['source_session_id', 'evidence', 'evidence_json', 'supersedes_id', 'superseded_by', 'machine_id', 'version', 'approved_by']
  for (const compact of [true, false]) {
    const result = (await mcp(client, 'read', { ids: [rows.portable], compact }))[0]
    const found = (await search(['linked'], { compact })).find((hit: { id: string }) => hit.id === rows.portable)
    for (const memory of [result, found]) {
      expect(memory).toMatchObject({ id: rows.portable, scope_type: 'project', scope_id: b.id,
        access_via: 'linked', linked_from_project_id: b.id, linked_from_project_name: expect.stringContaining('<ghostmem_context readonly="true">\nB\n</ghostmem_context>'), read_only: true })
      expect(memory.category).toBe('conventions')
      expect(memory.document_path).toMatch(/^links\/b-[a-f\d]{12}\/conventions\.md$/)
      expect(Object.hasOwn(memory, 'content')).toBe(!compact)
      for (const field of forbidden) expect(memory).not.toHaveProperty(field)
      expect(JSON.stringify(memory)).not.toMatch(/private-evidence|private-session/)
    }
  }
  const context = await mcp(client, 'context')
  expect(context.linked_projects).toEqual([{ id: b.id, name: expect.stringContaining('B'), description: expect.stringContaining('B project description'),
    core_count: 2, portable_count: 1, machine_count: 1, read_only: true }])
  expect(context.scope_taxonomy.find((item: { scope_id: string }) => item.scope_id === b.id)).toMatchObject({ access_via: 'linked', read_only: true })
  expect(JSON.stringify(context)).not.toContain(bindingPath(b))
  const before = db((conn) => conn.prepare('SELECT id,status,version FROM memories ORDER BY id').all())
  for (const tier of ['core', 'episodic']) {
    expect(await tool(client, 'save', { scope_type: 'project', scope_id: b.id, tier, category: 'conventions',
      title: 'write denied', content: 'write denied', user_confirmed: true, confidence: 1 })).toEqual(notFound)
  }
  expect(await tool(client, 'update', { id: rows.portable, content: 'changed', user_confirmed: true, confidence: 1 })).toEqual(notFound)
  expect(await tool(client, 'update', { id: rows.own, scope_type: 'project', scope_id: b.id })).toMatchObject({ error: true })
  expect(await mcp(client, 'review', { action: 'list' })).toEqual([])
  expect(await tool(client, 'review', { action: 'approve', id: rows.candidate })).toMatchObject({ error: true })
  expect(db((conn) => conn.prepare('SELECT id,status,version FROM memories ORDER BY id').all())).toEqual(before)
  expect(projected(a)).not.toContain('Private Group')
  const linkedPath = (await search(['linked'])).find((hit: { id: string }) => hit.id === rows.portable).document_path
  expect(projected(a, linkedPath)).not.toMatch(/linktoken (global|group|template|transitive|remote|summary)/)
  run('group', 'add', group.id, '--project', a.id)
  expect(ids(await search(['group', 'linked']))).toEqual([rows.group, rows.local, rows.portable].sort())
  expect(projected(a, 'groups/private-group/conventions.md')).toContain('linktoken group')
  expect(projected(a, linkedPath)).not.toContain('linktoken group')
  link(b, a)
  link(c, a)
  expect(ids(await search(['linked']))).toEqual([rows.local, rows.portable].sort())
  expect(ids(await mcp(reverse, 'search', { query: 'linktoken', scopes: ['linked'] }))).toEqual([rows.own, rows.c].sort())
  link(d, b)
  expect((await mcp(mcpOnly, 'read', { ids: [rows.portable] }))[0].document_path).toBeNull()
  expect(existsSync(join(bindingPath(d), '.memory'))).toBe(false)
}, 30_000)

test('revoking a link during an MCP read prevents stale authorization', async () => {
  const { a, b } = fixture()
  const id = db((conn) => seed(conn, b, 'before revocation'))
  link(a, b)
  const client = await connect(a, { GHOSTMEM_PAUSE: 'memory-before-return' })
  const pending = tool(client, 'read', { ids: [id] })
  await until(join(state, 'memory-before-return.paused'))
  unlink(a, b)
  writeFileSync(join(state, 'memory-before-return.resume'), '')
  expect(await pending).toMatchObject({ error: true, text: expect.stringContaining('config conflict during read') })
  expect(await tool(client, 'read', { ids: [id] })).toMatchObject({ error: true, text: expect.stringContaining('denied') })
})

test('clearing a topic retires both source and linked files and restores inline content', async () => {
  const { a, b } = fixture()
  link(a, b)
  const candidate = await connect(b)
  const proposed = await mcp(candidate, 'save', { scope_type: 'project', tier: 'core', category: 'operations',
    topic: 'playbooks', title: 'Runbook', content: 'approved version', needs_review: true })
  expect(proposed).toMatchObject({ status: 'candidate', topic_warning: { suggestedCategory: 'operations' } })
  expect(run('review', '--approve', proposed.id, '--project', b.id)).toMatchObject({
    status: 'active', topic: 'playbooks', topic_warning: { suggestedCategory: 'operations' },
  })
  const slug = `b-${hash(b.id).slice(0, 12)}`
  const portable = `links/${slug}/topics/playbooks.md`
  run('config', 'set', 'projection.inline_doc_max_entries', '0')
  run('sync')
  expect(projected(a, portable)).toContain('approved version')
  expect(projected(b, 'project/topics/playbooks.md')).toContain('approved version')
  const updated = await mcp(candidate, 'update', { id: proposed.id, category: 'operations', topic: null })
  expect(updated).toMatchObject({ topic: null, category: 'operations' })
  expect((await mcp(candidate, 'context')).categories.operations).toBe(1)
  expect(await mcp(candidate, 'search', { query: 'playbooks' })).toEqual([])
  expect(await mcp(candidate, 'search', { query: '运维' })).toMatchObject([{ id: updated.id }])
  expect(existsSync(file(a, portable))).toBe(false)
  expect(existsSync(file(b, 'project/topics/playbooks.md'))).toBe(false)
  expect(projected(a, `links/${slug}/operations.md`)).toContain('approved version')
  run('config', 'set', 'projection.inline_doc_max_entries', '3')
  run('sync')
  expect(projected(a)).toContain('approved version')
  expect(projected(b)).toContain('approved version')
  expect(existsSync(file(a, `links/${slug}/operations.md`))).toBe(false)
})

test('projection updates, rename and unlink preserve user files and clear managed paths', async () => {
  const { a, b, c } = fixture()
  const own = run('add', '--project', a.id, '--title', 'own memory', '--content', 'own contents')
  expect(projected(a)).toContain('own contents')
  link(a, b)
  expect(projected(a)).not.toMatch(/引用项目（单向只读）|### B/)
  expect(existsSync(file(a, 'project/conventions.md'))).toBe(true)
  const bRow = run('add', '--project', b.id, '--title', 'portable upstream', '--content', 'first version', '--topic', 'API contracts')
  const local = run('add', '--project', b.id, '--title', 'machine upstream', '--content', 'local toolchain', '--locality', 'machine')
  const slug = `b-${hash(b.id).slice(0, 12)}`
  const portable = `links/${slug}/topics/api-contracts.md`, localPath = `local/links/${slug}.md`
  expect(projected(a, portable)).toMatch(/来自项目 B · 单向只读引用[\s\S]*first version/)
  expect(projected(a, localPath)).toContain('local toolchain')
  const second = run('update', bRow.id, '--project', b.id, '--content', 'second version')
  expect(projected(a, portable)).toContain('second version')
  expect(projected(a, portable)).not.toContain('first version')
  run('archive', second.id, '--project', b.id)
  expect(existsSync(file(a, portable))).toBe(false)
  const candidate = await connect(b)
  const proposed = await mcp(candidate, 'save', { scope_type: 'project', tier: 'core', category: 'conventions',
    topic: 'API contracts', title: 'approval upstream', content: 'approved version', needs_review: true })
  run('review', '--approve', proposed.id, '--project', b.id)
  expect(projected(a, portable)).toContain('approved version')


  run('project', 'edit', b.id, '--name', '../../Same Name')
  run('project', 'edit', c.id, '--name', 'Same-Name')
  link(a, c)
  const cRow = run('add', '--project', c.id, '--title', 'other project', '--content', 'other upstream', '--topic', 'API contracts')
  expect(existsSync(file(a, portable))).toBe(false)
  expect(existsSync(file(a, localPath))).toBe(false)
  const aClient = await connect(a)
  const hits = await mcp(aClient, 'search', { query: '', scopes: ['linked'] })
  const paths = new Map(hits.map((row: { id: string; document_path: string }) => [row.id, row.document_path])) as Map<string, string>
  const pathB = paths.get(proposed.id)!, pathC = paths.get(cRow.id)!, pathLocal = paths.get(local.id)!
  expect(pathB).toMatch(new RegExp(`^links/same-name-${hash(b.id).slice(0, 12)}/`))
  expect(pathC).toMatch(new RegExp(`^links/same-name-${hash(c.id).slice(0, 12)}/`))
  expect(pathB).not.toBe(pathC)
  const api = await startUi()
  const preview = await api(`/api/projection-preview?projectId=${a.id}`)
  for (const path of [pathB, pathC, pathLocal]) {
    const doc = preview.files.find((entry: { path: string }) => entry.path === path)
    expect(doc).toMatchObject({ content: projected(a, path), read_only: true })
    expect(doc.entries.every((entry: { read_only: boolean }) => entry.read_only)).toBe(true)
  }
  const target = await api(`/api/memory-taxonomy?scopeType=project&scopeId=${b.id}&category=conventions&topic=API%20contracts&replacesId=${proposed.id}`)
  expect(target.paths).toEqual([])
  git(bindingPath(a), 'add', '-f', `.memory/${pathLocal}`)
  chmodSync(file(a, pathB), 0o644)
  writeFileSync(file(a, pathB), 'user edited file\n')
  expect(unlink(a, b).projectionConflicts).toMatchObject([{ binding_id: a.bindings[0].id, last_error: expect.stringMatching(/tracked|modified/i) }])
  expect(projected(a, pathB)).toBe('user edited file\n')
  expect(projected(a, pathLocal)).toContain('local toolchain')
  expect((await tool(aClient, 'read', { ids: [local.id] })).error).toBe(true)
  git(bindingPath(a), 'update-index', '--force-remove', `.memory/${pathLocal}`)
  rmSync(file(a, pathB))
  rmSync(file(a, pathLocal))
  unlink(a, c)
  expect(existsSync(file(a, pathC))).toBe(false)
  expect(projected(a)).toContain('own contents')
  expect(existsSync(file(a, 'project/conventions.md'))).toBe(false)
  expect((await mcp(aClient, 'read', { ids: [own.id] }))[0].id).toBe(own.id)
}, 30_000)

test('binding modes, inherited worktrees, index budget and unavailable cleanup', async () => {
  const { a, b, c, d } = fixture()
  const repo = bindingPath(a)
  const tree = git(repo, 'write-tree')
  const head = git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit-tree', tree, '-m', 'fixture')
  git(repo, 'update-ref', 'HEAD', head)
  run('link', repo, '--project', a.id, '--mode', 'full')
  const worktree = join(root, 'A-worktree'), mirror = join(root, 'A-mirror')
  git(repo, 'worktree', 'add', '--detach', worktree, head)
  expect(run('project', 'list-links', '--cwd', worktree)).toEqual([])
  expect(run('link', worktree).id).toBe(a.id)
  mkdirSync(mirror)
  run('link', mirror, '--project', a.id, '--mode', 'projection-only')
  const group = run('group', 'create', 'Team')
  run('group', 'add', group.id, '--project', a.id)
  db((conn) => {
    seed(conn, a, 'Keep own project guidance', { category: 'preferences' })
    seed(conn, a, 'Keep group guidance', { owner: group.id, scope: 'group' })
    for (let i = 0; i < 59; i++) seed(conn, b, `UPSTREAM-${i} ${'long title '.repeat(14)}`, {
      topic: `Theme ${i % 7}`, machine: i < 10 ? machine : undefined,
    })
    seed(conn, c, 'Other project', { topic: 'Different' })
  })
  link(a, b)
  link(a, c)
  link(d, b)
  const index = projected(a)
  expect(Buffer.byteLength(index)).toBeLessThanOrEqual(6000)
  expect(index.trimEnd().split('\n').length).toBeLessThanOrEqual(120)
  expect(index).toContain('`project/preferences.md`')
  expect(index).toContain('`groups/team/conventions.md`')
  expect(index).toMatch(/## 当前项目[\s\S]*Keep own project guidance/)
  const [beforeLinks, linkedPart = ''] = index.split('## 引用项目（单向只读）')
  expect(beforeLinks).not.toContain('UPSTREAM-')
  expect(index).toMatch(/## 引用项目（单向只读）[\s\S]*### B[\s\S]*### C[\s\S]*## 本机/)
  expect(linkedPart).toContain(`links/b-${hash(b.id).slice(0, 12)}/topics/theme-0.md`)
  expect(linkedPart).toContain(`links/c-${hash(c.id).slice(0, 12)}/topics/different.md`)
  expect(linkedPart).toContain('Other project')
  expect(linkedPart).toContain(`local/links/b-${hash(b.id).slice(0, 12)}.md`)
  const injectedA = spawnSync(process.execPath, [cli, 'inject', '--cwd', repo], { cwd: root, env, encoding: 'utf8' })
  expect(injectedA.status, injectedA.stderr).toBe(0)
  expect(injectedA.stdout).toContain('.memory/index.md')
  expect(injectedA.stdout).not.toContain('links/')
  expect(injectedA.stdout).not.toMatch(/本机|59 条|7 个主题/)
  for (const path of [repo, worktree, mirror]) {
    expect(readFileSync(join(path, '.memory', `links/b-${hash(b.id).slice(0, 12)}/topics/theme-0.md`), 'utf8')).toContain('单向只读引用')
  }
  const injected = spawnSync(process.execPath, [cli, 'inject', '--cwd', bindingPath(d)], { cwd: root, env, encoding: 'utf8' })
  expect(injected.status, injected.stderr).toBe(0)
  expect(injected.stdout).toMatch(/MCP-only[\s\S]*引用项目（单向只读）/)
  expect(injected.stdout).not.toContain('links/b-')
  expect(existsSync(join(bindingPath(d), '.memory'))).toBe(false)
  renameSync(mirror, mirror + '-offline')
  expect(unlink(a, b).projectionConflicts).toEqual(expect.arrayContaining([expect.objectContaining({ last_error: expect.stringMatching(/unavailable/) })]))
  renameSync(mirror + '-offline', mirror)
  run('sync')
  expect(existsSync(join(mirror, '.memory', `links/b-${hash(b.id).slice(0, 12)}/topics/theme-0.md`))).toBe(false)
  const slug = projectLinkSlugs([{ id: b.id, name: '中文' }, { id: c.id, name: 'Z'.repeat(100) }])
  expect(slug.get(b.id)).toBe(`project-${hash(b.id).slice(0, 12)}`)
  expect(slug.get(c.id)).toHaveLength(64)
  const task = (cwd: string) => spawnSync(process.execPath, [cli, 'inject', '--source', 'claude-code', '--event', 'UserPromptSubmit'], {
    cwd: root, env, encoding: 'utf8', input: JSON.stringify({ cwd, hook_event_name: 'UserPromptSubmit', prompt: 'guidance' }),
  }).stdout
  expect(task(worktree)).toContain('Keep own project guidance')
  expect(task(worktree)).not.toContain('Keep group guidance')
  run('unlink', worktree)
  expect(task(worktree)).toBe('')
  const hook = spawnSync(process.execPath, [cli, 'inject', '--source', 'zcode', '--cwd', worktree], { cwd: root, env, encoding: 'utf8' })
  expect(JSON.parse(hook.stdout)).toEqual({})
}, 90_000)

test('Web API supports selected existing projects in either direction and logical deletion cleans all inbound files', async () => {
  const { a, b, c, d } = fixture()
  db((conn) => seed(conn, b, 'web linked core'))
  const api = await startUi()
  const base = `/api/projects/${a.id}/links`
  const before = await api('/api/projects')
  await api(base, 'POST', { targetId: b.id }, 400)
  await api(base, 'POST', { targetId: b.id, expectedConfigHash: '0'.repeat(64) }, 409)
  await api(base, 'POST', { targetIds: [b.id, uuid()], expectedConfigHash: before.configHash }, 404)
  expect(configHash()).toBe(before.configHash)
  const added = await api(base, 'POST', { targetIds: [b.id, c.id], expectedConfigHash: before.configHash })
  expect(added.projectionConflicts).toEqual([])
  const shared = await api(base, 'POST', { targetIds: [c.id, d.id], direction: 'incoming', expectedConfigHash: added.configHash })
  const directory = await api('/api/projects')
  expect(directory.projects.find((p: Project) => p.id === a.id)).toMatchObject({ linked_projects: [b.id, c.id], linked_by: [c.id, d.id] })
  expect(directory.projects.find((p: Project) => p.id === b.id)).toMatchObject({ linked_projects: [], linked_by: [a.id], core_count: 1 })
  const search = await api(`/api/search-test?projectId=${a.id}&scopes=linked&query=web`)
  expect(search.context.linkedProjectCount).toBe(2)
  expect(search.results).toMatchObject([{ linked_from_project_name: 'B', read_only: true }])
  expect((await api(`/api/memories?projectId=${a.id}`)).memories).toEqual([])
  const docs = await api(`/api/projection-preview?projectId=${a.id}`)
  const path = docs.files.find((entry: { read_only?: boolean }) => entry.read_only).path
  expect(existsSync(file(a, path))).toBe(true)
  await api(`/api/projects/${d.id}/links/${a.id}`, 'DELETE', { expectedConfigHash: added.configHash }, 409)
  await api(`/api/projects/${d.id}/links/${a.id}`, 'DELETE', { expectedConfigHash: shared.configHash })
  link(c, b)
  const preview = run('project', 'delete', b.id)
  expect(preview.incoming.map(({ id }: Project) => id)).toEqual([a.id, c.id])
  expect(existsSync(file(a, path))).toBe(true)
  expect(existsSync(file(c, path))).toBe(true)
  run('project', 'delete', b.id, '--apply', preview.configHash)
  expect(existsSync(file(a, path))).toBe(false)
  expect(existsSync(file(c, path))).toBe(false)
  expect(existsSync(file(b, 'index.md'))).toBe(false)
  expect((await api('/api/projects')).projects.every((p: Project) => p.id !== b.id && !p.linked_projects.includes(b.id))).toBe(true)
}, 30_000)

test('projection publication retries new configuration and recovers after termination', async () => {
  const { a, b } = fixture()
  db((conn) => seed(conn, b, 'projection fence'))
  const slug = `links/b-${hash(b.id).slice(0, 12)}/conventions.md`
  const adding = begin(['project', 'link-memory', b.id, '--project', a.id], { GHOSTMEM_PAUSE: 'projection-before-publish' })
  await until(join(state, 'projection-before-publish.paused'), adding.child)
  configure((config) => { config.projects.find(({ id }) => id === a.id)!.linked_projects = [] })
  writeFileSync(join(state, 'projection-before-publish.resume'), '')
  expect((await adding.closed)[0], adding.errors()).toBe(0)
  expect(existsSync(file(a, slug))).toBe(false)
  const interrupted = cliResult(['project', 'link-memory', b.id, '--project', a.id], { GHOSTMEM_FAULT: 'projection-before-publish' })
  expect(interrupted.signal).toBe('SIGKILL')
  run('sync')
  expect(projected(a, slug)).toContain('projection fence')
  expect(unlink(a, b).projectionConflicts).toEqual([])
  expect(existsSync(file(a, slug))).toBe(false)
})

test('Workspace import maps both ends, reports exposure, binds consent to the plan and blocks invalid identities', async () => {
  const { a, b, c } = fixture()
  const bLocal = run('add', '--project', b.id, '--title', 'machine-only', '--content', 'private local information', '--locality', 'machine')
  run('add', '--project', b.id, '--title', 'portable', '--content', 'portable information')
  link(a, c)
  const exported = run<WorkspaceBundle>('export', '--all')
  expect(exported.bundle_version).toBe(1)
  expect(exported.projects.find(({ id }) => id === a.id)?.linked_projects).toEqual([c.id])
  expect(exported.projects.find(({ id }) => id === b.id)).toMatchObject({ linked_projects: [] })
  expect(JSON.stringify(exported)).not.toContain('private local information')
  const pack = structuredClone(exported)
  pack.memories = []
  const importedA = pack.projects.find(({ id }) => id === a.id)!, importedB = pack.projects.find(({ id }) => id === b.id)!
  importedA.id = uuid()
  importedB.id = uuid()
  importedA.linked_projects = [importedB.id]
  const bundleFile = join(root, 'bundle.json')
  const writePack = (bundle: WorkspaceBundle) => writeFileSync(bundleFile, JSON.stringify(bundle))
  writePack(pack)
  const impact = { sourceId: a.id, targetId: b.id, sourceExists: true, targetExists: true, coreCount: 2, machineCount: 1, existingCoreCount: 2 }
  const unauthorized = run('import', bundleFile, '--dry-run')
  expect(unauthorized).toMatchObject({ canApply: false, projectLinksAdded: 1, projectLinks: [impact] })
  expect(cliResult(['import', bundleFile]).status).toBe(1)
  expect(run('project', 'list-links', '--project', a.id)).toMatchObject([{ id: c.id }])
  const api = await startUi()
  const request = { bundle: pack, expectedConfigHash: configHash(), onConflict: 'skip' }
  const preview = await api('/api/import', 'POST', { ...request, dryRun: true })
  const allowed = await api('/api/import', 'POST', { ...request, dryRun: true, allowProjectLinks: true })
  expect(allowed).toMatchObject({ canApply: true, projectLinks: [impact], projectLinksImpactHash: preview.projectLinksImpactHash })
  expect(allowed.planHash).not.toBe(preview.planHash)
  await api('/api/import', 'POST', { ...request, dryRun: false, expectedPlanHash: allowed.planHash }, 409)
  await api('/api/import', 'POST', { ...request, dryRun: false, expectedPlanHash: preview.planHash, allowProjectLinks: true }, 409)
  run('update', bLocal.id, '--project', b.id, '--title', 'different machine-only title')
  await api('/api/import', 'POST', { ...request, dryRun: false, expectedPlanHash: allowed.planHash, allowProjectLinks: true }, 409)
  const current = run('import', bundleFile, '--dry-run', '--allow-project-links')
  expect(current.projectLinksImpactHash).not.toBe(allowed.projectLinksImpactHash)
  expect(run('import', bundleFile, '--allow-project-links', '--expected-plan-hash', current.planHash)).toMatchObject({ committed: true, projectLinksAdded: 1 })
  expect(run('import', bundleFile)).toMatchObject({ committed: false, projectLinksAdded: 0 })
  for (const project of pack.projects) project.linked_projects = []
  writePack(pack)
  expect(run('import', bundleFile, '--dry-run')).toMatchObject({ canApply: true, projectLinksAdded: 0 })
  run('import', bundleFile)
  expect(run('project', 'list-links', '--project', a.id).map(({ id }: Project) => id)).toEqual([b.id, c.id].sort())
  for (const links of [[importedA.id], [uuid()], [importedB.id, importedB.id]]) {
    importedA.linked_projects = links
    writePack(pack)
    expect(cliResult(['import', bundleFile, '--allow-project-links']).stderr).toMatch(/projects\.\d+\.linked_projects/)
  }
  importedA.linked_projects = [importedB.id]
  importedA.repo_identity = importedB.repo_identity
  writePack(pack)
  const conflict = run('import', bundleFile, '--dry-run', '--allow-project-links')
  expect(conflict.canApply).toBe(false)
  expect(conflict.conflicts).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'project_link_unmapped', blocking: true })]))
  const deletion = run('project', 'delete', b.id)
  run('project', 'delete', b.id, '--apply', deletion.configHash)
  writePack(exported)
  expect(run('import', bundleFile, '--dry-run', '--allow-project-links').conflicts).toEqual(expect.arrayContaining([
    expect.objectContaining({ sourceId: b.id, code: 'archived_identity', blocking: true }),
  ]))
}, 30_000)
