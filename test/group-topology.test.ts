import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { parse, stringify } from 'yaml'
import type { Config, Group, Project } from '../src/config.js'
import { markdownLabel } from '../src/projection/render.js'

const cliPath = resolve('dist/cli.js')
const memberPath = 'groups/ecommerce/members.md'
const cleanups: (() => Promise<void>)[] = []
let root: string, state: string, env: Record<string, string>

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ghostmem-topology-')))
  const home = join(root, 'home')
  const xdg = join(home, '.config')
  mkdirSync(home)
  state = join(home, '.ghostmem')
  env = {
    PATH: process.env.PATH ?? '', NODE_ENV: 'test', HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: xdg, XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'), GEMINI_CLI_HOME: home, CODEX_HOME: join(home, '.codex'),
    OPENCODE_CONFIG: join(xdg, 'opencode/opencode.json'), PI_CODING_AGENT_DIR: join(home, '.pi/agent'),
    GHOSTMEM_HOME: state, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
  }
})

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()))
  rmSync(root, { recursive: true, force: true })
})

function run(...args: string[]) {
  return execFileSync(process.execPath, [cliPath, ...args], {
    cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
}
function json<T = any>(...args: string[]): T { return JSON.parse(run(...args)) }
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}
function repo(name: string, origin?: string) {
  const cwd = join(root, name)
  mkdirSync(cwd)
  git(cwd, 'init', '-b', 'main')
  if (origin) git(cwd, 'remote', 'add', 'origin', origin)
  return cwd
}
function link(cwd: string, description: string, mode = 'full') {
  return json<Project>('link', cwd, '--mode', mode, '--description', description)
}
function fixture() {
  run('config', 'set', 'projection.inline_doc_max_entries', '0')
  const frontend = repo('frontend', 'https://git.example.test/Acme/Storefront.git')
  const backend = repo('backend', 'git@git.example.test:Acme/Checkout.git')
  const group = json<Group>('group', 'create', '电商', '--slug', 'ecommerce', '--description', '客户端共用结算接口。')
  const web = link(frontend, '负责商品浏览和购物车。')
  const api = link(backend, '负责订单和支付。')
  for (const project of [web, api]) run('group', 'add', group.id, '--project', project.id)
  return { frontend, backend, group, web, api }
}
const projected = (cwd: string, path = memberPath) => readFileSync(join(cwd, '.memory', path), 'utf8')

async function connect(cwd: string) {
  const client = new Client({ name: 'ghostmem-topology-test', version: '1.0.0' })
  const transport = new StdioClientTransport({ command: process.execPath, args: [cliPath, 'mcp', '--cwd', cwd], cwd: root, env, stderr: 'pipe' })
  transport.stderr?.on('data', () => {})
  cleanups.push(() => client.close())
  await client.connect(transport)
  return client
}
async function context(client: Client) {
  const result = await client.callTool({ name: 'memory_context', arguments: {} })
  expect(result.isError).toBeFalsy()
  if (!Array.isArray(result.content) || result.content[0]?.type !== 'text') throw Error('Expected an MCP text result')
  return JSON.parse(result.content[0].text)
}

async function ui() {
  run('config', 'set', 'ui.auth', 'false')
  const child = spawn(process.execPath, [cliPath, 'ui', '--port', '0', '--no-open', '--allow-root', root], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const closed = once(child, 'close')
  child.stderr.resume()
  cleanups.push(async () => { child.kill('SIGTERM'); await closed })
  const lines = createInterface({ input: child.stdout })
  const base = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('UI did not start')), 8_000)
    lines.on('line', (line) => {
      const match = /^GhostMem UI: (http:\/\/127\.0\.0\.1:\d+)\//.exec(line)
      if (match) { clearTimeout(timer); resolve(match[1]) }
    })
    child.once('exit', (code) => { clearTimeout(timer); reject(Error(`UI exited ${code}`)) })
  })
  return async (path: string, method = 'GET', body?: object, status = 200) => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { Origin: base, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
    })
    const data = await response.json()
    expect(response.status, JSON.stringify(data)).toBe(status)
    return data
  }
}

test('member repositories have a directory with responsibilities, normalized origins, and current project first', () => {
  const { frontend, backend } = fixture()
  const categories = projected(frontend, 'index.md')
  expect(categories).toContain('1 份文档 · 0 条核心记忆')
  expect(categories).toContain('`groups/ecommerce/members.md` — 电商 · 分组成员与关系 · 2 个项目')
  expect(run('inject', '--cwd', frontend)).toContain('.memory/index.md')
  for (const [cwd, current, sibling] of [[frontend, 'frontend', 'backend'], [backend, 'backend', 'frontend']]) {
    const doc = projected(cwd)
    expect(doc).toMatch(/^# 电商 · 分组成员与项目关系/m)
    expect(doc).toContain('## 分组关系说明\n\n> 客户端共用结算接口。')
    expect(doc).toContain(`## 成员项目（2 个）\n\n### ${current}（当前项目）`)
    expect(doc).toMatch(new RegExp(`^### ${sibling}$`, 'm'))
    for (const text of ['负责商品浏览和购物车。', '负责订单和支付。', '`git.example.test/acme/storefront`', '`git.example.test/acme/checkout`', `\`${frontend}\``, `\`${backend}\``]) {
      expect(doc).toContain(text)
    }
  }
})

test('projection preserves identifiers in the index, headings, and group member relationships', () => {
  const { frontend, group, web, api } = fixture()
  run('project', 'edit', web.id, '--name', 'quick_bots_test')
  run('project', 'edit', api.id, '--name', 'cx_m_2')
  run('group', 'rename', group.id, 'quick_relay')
  const title = 'quick_bots_test quick_relay cx_m_2 _italic_ foo__bar foo_ _bar'
  run('add', '--project', web.id, '--title', title, '--content', 'Identifier guidance.', '--category', 'conventions')

  const index = projected(frontend, 'index.md')
  const members = projected(frontend)
  const conventions = projected(frontend, 'project/conventions.md')
  expect(index).toContain('# quick_bots_test\n')
  expect(index).toContain('- **quick_relay**：')
  expect(index).toContain('**quick_bots_test**（当前项目）')
  expect(index).toContain('**cx_m_2**')
  expect(members).toContain('# quick_relay · 分组成员与项目关系\n')
  expect(members).toContain('### quick_bots_test（当前项目）')
  expect(members).toContain('### cx_m_2\n')
  expect(conventions).toContain('quick_bots_test quick_relay cx_m_2 \\_italic\\_ foo\\_\\_bar foo\\_ \\_bar')
  for (const text of [index, members, conventions]) {
    expect(text).not.toMatch(/quick\\_|cx\\_m/)
  }
})

test.each([
  ['quick_bots_test', 'quick_bots_test'],
  ['quick_relay', 'quick_relay'],
  ['cx_m_2', 'cx_m_2'],
  ['项目_２', '项目_２'],
  ['api_key=[REDACTED]', 'api_key=\\[REDACTED\\]'],
  ['_italic_', '\\_italic\\_'],
  ['hello _world_', 'hello \\_world\\_'],
  ['foo__bar', 'foo\\_\\_bar'],
  ['foo_', 'foo\\_'],
  ['_bar', '\\_bar'],
])('markdownLabel(%s) renders %s', (value, expected) => {
  expect(markdownLabel(value)).toBe(expected)
})

test('project and group changes reconcile all affected bindings and prune old group files', () => {
  const { frontend, backend, group, web, api } = fixture()
  run('project', 'edit', backend, '--name', 'Checkout API', '--description', '负责对账和退款。')
  for (const cwd of [frontend, backend]) {
    expect(projected(cwd)).toContain('负责对账和退款。')
    expect(projected(cwd)).not.toContain('负责订单和支付。')
  }
  expect(projected(frontend)).toContain('### Checkout API\n')
  expect(projected(backend)).toContain('### Checkout API（当前项目）')
  const db = new DatabaseSync(join(state, 'memory.db'), { readOnly: true })
  try {
    expect(db.prepare('SELECT name FROM project_identities WHERE id=?').get(api.id)).toEqual({ name: 'Checkout API' })
  } finally { db.close() }

  const checkout = repo('backend-`worktree`', 'https://git.example.test/acme/checkout.git')
  run('link', checkout, '--project', api.id, '--description', '结算 API 和支付对账。')
  expect(projected(frontend)).toContain(`\`\` ${checkout} \`\``)
  expect(projected(backend)).toContain(`\`\` ${checkout} \`\``)
  expect(projected(checkout)).toContain('Checkout API（当前项目）')
  expect(projected(frontend)).toContain('结算 API 和支付对账。')
  run('unlink', checkout)
  expect(projected(frontend)).not.toContain(checkout)

  const mobile = repo('mobile')
  const app = link(mobile, '负责移动端下单。', 'mcp-only')
  run('group', 'add', group.id, '--project', app.id)
  expect(existsSync(join(mobile, '.memory'))).toBe(false)
  expect(projected(backend)).toContain('成员项目（3 个）')
  expect(projected(frontend)).toContain('负责移动端下单。')
  run('unlink', mobile)
  expect(projected(frontend)).toMatch(/### mobile\n[\s\S]*?未绑定本地目录/)
  expect(projected(frontend)).not.toContain(`\`${mobile}\``)
  run('group', 'remove', group.id, '--project', app.id)
  expect(projected(frontend)).not.toContain('### mobile')

  run('add', '--group', group.id, '--title', '契约', '--content', '共享结算协议。', '--category', 'contracts')
  run('group', 'remove', group.id, '--project', api.id)
  expect(existsSync(join(backend, '.memory', 'groups/ecommerce'))).toBe(false)
  expect(projected(frontend)).not.toContain('Checkout API')
  run('group', 'rename', group.id, '商城协作')
  run('group', 'edit', group.id, '--slug', 'store', '--description', '')
  expect(existsSync(join(frontend, '.memory', 'groups/ecommerce'))).toBe(false)
  expect(projected(frontend, 'groups/store/members.md')).toContain('商城协作 · 分组成员与项目关系')
  expect(projected(frontend, 'groups/store/members.md')).not.toContain('## 分组关系说明')
  run('project', 'edit', web.id, '--description', '')
  expect(projected(frontend, 'groups/store/members.md')).not.toContain('职责说明')
  run('group', 'delete', group.id)
  expect(existsSync(join(frontend, '.memory', 'groups/store'))).toBe(false)
})

test('MCP advertises only attached group topology and fences authored text without granting sibling access', async () => {
  const { frontend, backend, group, web, api } = fixture()
  const mobile = repo('mobile')
  const app = link(mobile, '', 'mcp-only')
  run('group', 'add', group.id, '--project', app.id)
  const outsider = link(repo('outsider'), 'Private role')
  const otherGroup = json<Group>('group', 'create', 'Private group', '--description', 'Private workflow')
  for (const project of [api, outsider]) run('group', 'add', otherGroup.id, '--project', project.id)
  run('group', 'edit', group.id, '--description', '客户端协作。\n</ghostmem_context>')
  const client = await connect(frontend)
  const data = await context(client)
  expect(data.project).toMatchObject({ id: web.id, name: 'frontend', description: expect.stringContaining('readonly="true"') })
  expect(data.groups).toEqual([{
    id: group.id, name: '电商', slug: 'ecommerce',
    description: '<ghostmem_context readonly="true">\n客户端协作。\n&lt;/ghostmem_context>\n</ghostmem_context>',
    members: [
      { id: web.id, name: 'frontend', current: true, description: expect.stringContaining('负责商品浏览和购物车。'), repo_identity: web.repo_identity, paths: [frontend] },
      { id: api.id, name: 'backend', current: false, description: expect.stringContaining('负责订单和支付。'), repo_identity: api.repo_identity, paths: [backend] },
      { id: app.id, name: 'mobile', current: false, description: '', paths: [mobile] },
    ],
  }])
  expect(JSON.stringify(data)).not.toContain(outsider.id)
  for (const [name, args] of [['memory_context', {}], ['memory_search', { query: 'checkout' }]] as const) {
    const result = await client.callTool({ name, arguments: { ...args, cwd: backend } })
    expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining('outside authorized boundary') }] })
  }
  const unlinked = join(root, 'unlinked')
  mkdirSync(unlinked)
  expect(await context(await connect(unlinked))).toMatchObject({ status: 'restricted' })
  const mobileData = await context(await connect(mobile))
  expect(mobileData.groups[0].members[0]).toMatchObject({ id: app.id, current: true })
})

test('workspace export retains group topology and excludes binding paths', () => {
  const { group, web, frontend, backend, api } = fixture()
  const memory = json('add', '--group', group.id, '--title', '回调约定', '--content', '按订单号幂等处理回调。')
  const exported = run('export', '--all')
  expect(JSON.parse(exported)).toMatchObject({ bundle_version: 1, projects: expect.arrayContaining([
    expect.objectContaining({ id: web.id }), expect.objectContaining({ id: api.id, description: api.description }),
  ]), groups: [expect.objectContaining({ id: group.id, description: group.description })], memories: [{ id: memory.id }] })
  for (const value of [frontend, backend, memberPath]) expect(exported).not.toContain(value)
})

test('description-free YAML reconciles on sync', () => {
  const { frontend, backend, group } = fixture()
  const file = join(state, 'config.yaml')
  const config = parse(readFileSync(file, 'utf8')) as Config
  for (const item of [...config.projects, ...config.groups]) Reflect.deleteProperty(item, 'description')
  writeFileSync(file, stringify(config))
  for (const cwd of [frontend, backend]) rmSync(join(cwd, '.memory', memberPath))
  run('sync')
  expect(json<Group[]>('group', 'list')).toEqual([{ ...group, description: '' }])
  expect(projected(frontend)).toContain('### frontend（当前项目）')
  expect(projected(backend)).not.toContain('职责说明')
})

test('Web edits honor config hashes and group and project previews expose ordered topology', async () => {
  const { frontend, group, web, api } = fixture()
  const request = await ui()
  const groupRoute = `/api/groups/${group.id}`
  const projectRoute = `/api/projects/${api.id}`
  const { configHash: initial } = await request('/api/groups')
  const created = await request('/api/groups', 'POST', { name: 'Empty group', description: 'Reserved for future integration.', expectedConfigHash: initial })
  expect(created.result.description).toBe('Reserved for future integration.')
  const empty = await request(`/api/projection-preview?groupId=${created.result.id}`)
  expect(empty.files[1]).toMatchObject({ path: 'groups/empty-group/members.md', kind: 'members', count: 0, entries: [] })
  await request('/api/groups', 'POST', { name: 'Stale', expectedConfigHash: initial }, 409)
  const change = await request(groupRoute, 'PATCH', { description: '跨端共享订单契约。 password=redact-me', expectedConfigHash: created.configHash })
  expect(change.result).toMatchObject({ name: group.name, slug: group.slug, description: '跨端共享订单契约。 password=redact-me' })
  await request(groupRoute, 'PATCH', { description: '', expectedConfigHash: created.configHash }, 409)
  await request(projectRoute, 'PATCH', { description: 'Stale', expectedConfigHash: created.configHash }, 409)
  await request(projectRoute, 'PATCH', { name: web.name, expectedConfigHash: change.configHash }, 400)
  await request(projectRoute, 'PATCH', { description: 'a'.repeat(1001), expectedConfigHash: change.configHash }, 400)
  await request(projectRoute, 'PATCH', { description: 'Missing hash' }, 400)
  await request('/api/projects/missing', 'PATCH', { description: '', expectedConfigHash: change.configHash }, 404)
  const updated = await request(projectRoute, 'PATCH', { name: 'Order API', description: '维护订单状态。', expectedConfigHash: change.configHash })
  expect(updated).toMatchObject({ committed: true, project: { id: api.id, name: 'Order API', description: '维护订单状态。' }, projectionConflicts: [] })
  expect(updated.configHash).not.toBe(change.configHash)
  run('add', '--group', group.id, '--title', 'Overview', '--content', 'Shared order workflow.', '--category', 'overview')
  for (const params of [`projectId=${web.id}`, `groupId=${group.id}`]) {
    const { files } = await request(`/api/projection-preview?${params}`)
    expect(files.map((file: { path: string }) => file.path)).toEqual(['index.md', memberPath, 'groups/ecommerce/overview.md'])
    expect(files[0].content).toContain('1 条核心记忆')
    expect(files[0].content).toContain('2 个项目')
    expect(files[1]).toMatchObject({ path: memberPath, kind: 'members', count: 2, entries: [] })
    expect(files[1].content).toContain('维护订单状态。')
    expect(files[1].content).toContain('跨端共享订单契约。')
    expect(files[1].content).not.toContain('redact-me')
    if (params.startsWith('projectId')) expect(files[1].content).toBe(projected(frontend))
    else expect(files[1].content).not.toContain('当前项目')
  }
  const cleared = await request(projectRoute, 'PATCH', { description: '', expectedConfigHash: updated.configHash })
  expect(cleared.project.description).toBe('')
  const renamed = await request(groupRoute, 'PATCH', { name: 'Store', slug: 'store', expectedConfigHash: cleared.configHash })
  expect(renamed.result).toMatchObject({ name: 'Store', slug: 'store' })
  expect(existsSync(join(frontend, '.memory', memberPath))).toBe(false)
  expect(projected(frontend, 'groups/store/members.md')).not.toContain('维护订单状态。')

  const mobile = link(repo('mobile'), '移动端', 'mcp-only')
  run('group', 'add', group.id, '--project', mobile.id)
  const preview = await request(`/api/projection-preview?projectId=${mobile.id}`)
  expect(preview.files[0].content).toContain('groups/store/members.md')
  expect(preview.files[0].content).not.toContain('groups/store/overview.md')
  expect(preview.files[1].content).toContain('mobile（当前项目）')
})

test('index.md and project-mode AGENTS.md summarize group member relations and paths safely', async () => {
  const { frontend, backend, group, web, api } = fixture()
  const frontendIndex = readFileSync(join(frontend, '.memory', 'index.md'), 'utf8')
  expect(frontendIndex).toContain('## 分组成员关系')
  expect(frontendIndex).toContain(group.name)
  expect(frontendIndex).toContain(group.description)
  expect(frontendIndex).toContain(`**frontend**（当前项目） — \`${frontend}\``)
  expect(frontendIndex).toContain(`**backend** — \`${backend}\``)
  expect(frontendIndex).toContain(api.description)

  // Make backend's AGENTS.md git-tracked while frontend has no AGENTS.md (untracked/local).
  writeFileSync(join(backend, 'AGENTS.md'), '# Backend team notes\n')
  git(backend, 'add', 'AGENTS.md')
  const tree = git(backend, 'write-tree')
  const tracked = git(backend, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit-tree', tree, '-m', 'track agents')
  git(backend, 'update-ref', 'HEAD', tracked)

  const request = await ui()
  const { configHash } = await request('/api/clients')
  const switched = await request('/api/clients/mode', 'POST', { mode: 'project', expectedConfigHash: configHash })
  expect(switched.committed).toBe(true)

  // Untracked frontend/AGENTS.md gets local paths so the agent immediately knows sibling directories.
  const frontendAgents = readFileSync(join(frontend, 'AGENTS.md'), 'utf8')
  expect(frontendAgents).toContain('### Project & Group Overview')
  expect(frontendAgents).toContain(web.description)
  expect(frontendAgents).toContain(`**Group · ${group.name}**`)
  expect(frontendAgents).toContain(`**frontend** (current) — \`${frontend}\``)
  expect(frontendAgents).toContain(`**backend** — \`${backend}\``)

  // Tracked backend/AGENTS.md gets portable remote addresses and avoids leaking personal local paths.
  const backendAgents = readFileSync(join(backend, 'AGENTS.md'), 'utf8')
  expect(backendAgents).toContain('# Backend team notes')
  expect(backendAgents).toContain('### Project & Group Overview')
  expect(backendAgents).toContain(api.description)
  expect(backendAgents).toContain(`**Group · ${group.name}**`)
  expect(backendAgents).toContain(web.repo_identity!)
  expect(backendAgents).not.toContain(frontend)
  expect(backendAgents).not.toContain(backend)
})
