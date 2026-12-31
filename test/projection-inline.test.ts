import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { defaultConfig, projectionSchema, type Config, type Project } from '../src/config.js'
import { buildDocuments, projectedMemoryPaths, projectionTargetPaths, renderIndex } from '../src/projection/render.js'
import { categories } from '../src/taxonomy.js'
import { hash, uuid } from '../src/util.js'

const cli = resolve('dist/cli.js')
const machine = { machine_id: 'A', label: 'A', hash: '' }
const defaults = { index_max_lines: 200, index_max_bytes: 12288, inline_doc_max_entries: 6, inline_doc_max_bytes: 3072 }
let root: string, state: string, cwd: string, db: DatabaseSync, project: Project, config: Config
const disk = (path = 'index.md') => join(cwd, '.memory', path)
const read = (path?: string) => readFileSync(disk(path), 'utf8')
const context = () => ({ snap: { config, hash: '' }, project })
const documents = () => buildDocuments(db, context(), machine, { purpose: 'projection' })
const paths = () => projectedMemoryPaths(db, context(), machine.machine_id)
const status = () => db.prepare('SELECT status FROM projection_state WHERE project_id=?').get(project.id)?.status
function run(args: string[], extra = {}) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, HOME: root, GHOSTMEM_HOME: state, NODE_ENV: 'test', GHOSTMEM_MACHINE_ID: 'A', ...extra } })
}
function command(...args: string[]) {
  const result = run(args)
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout)
}
function set(key: string, value: number) {
  command('config', 'set', `projection.${key}`, String(value))
  config = command('config', 'show')
  project = config.projects[0]
}
function source(name: string) {
  const path = join(root, name)
  mkdirSync(path)
  const peer = command('link', path, '--mode', 'projection-only', '--project', name)
  command('project', 'link-memory', peer.id, '--project', project.id)
  config = command('config', 'show')
  project = config.projects[0]
  return peer as Project
}
function seed(title: string, content: string, options: { owner?: string; topic?: string; machine?: string; category?: string; group?: boolean } = {}) {
  const id = uuid()
  db.prepare(`INSERT INTO memories(id,scope_type,scope_id,tier,category,title,content,topic,locality,machine_id,
    content_hash,fingerprint,search_text,created_at,updated_at) VALUES (?,?,?,'core',?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, options.group ? 'group' : options.owner === 'global' ? 'global' : 'project', options.owner ?? project.id, options.category ?? 'overview', title,
      content, options.topic ?? null, options.machine ? 'machine' : 'portable', options.machine ?? null,
      id, id, title, '2025-01-01', '2025-01-01')
  return id
}
function editFile(path: string, text: string) {
  chmodSync(disk(path), 0o644)
  writeFileSync(disk(path), text)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ghostmem-v16-'))
  state = join(root, 'state')
  cwd = join(root, 'current')
  mkdirSync(cwd)
  project = command('link', '.', '--mode', 'projection-only', '--project', 'Current')
  config = command('config', 'show')
  db = new DatabaseSync(join(state, 'memory.db'))
})
afterEach(() => {
  db.close()
  rmSync(root, { recursive: true, force: true })
})

test('compact always keeps the project scope above category headings', () => {
  seed('Run', 'Build', { category: 'operations' })
  const headings = () => documents()[0].content.match(/^#+ .+$/gm)
  expect(headings()).toEqual(['# Current', '## 当前项目', '### 操作与工具'])
  seed('Style', 'Format', { category: 'conventions' })
  expect(headings()).toEqual(['# Current', '## 当前项目', '### 开发规范', '### 操作与工具'])
  config.scopes.allow_global_read = true
  seed('Default', 'Format', { owner: 'global', category: 'conventions' })
  expect(headings()).toEqual(['# Current', '## 全局', '## 当前项目', '### 开发规范', '### 操作与工具'])
  expect(documents()).toHaveLength(1)
})

test('compact counts the project scope heading before deciding whether to split', () => {
  const id = seed('Run', 'x'.repeat(3900), { category: 'operations' })
  const initial = documents()[0].content
  const body = 'x'.repeat(3900 + 4000 - Buffer.byteLength(initial))
  const update = db.prepare('UPDATE memories SET content=? WHERE id=?')
  update.run(body, id)
  expect(Buffer.byteLength(documents()[0].content)).toBe(4000)
  expect(paths().get(id)).toBe('index.md')
  update.run(body + 'x', id)
  expect(paths().get(id)).toBe('project/operations.md')
  expect(documents()[1].content).toContain(body + 'x')
})

test.each([
  ['preferences', 1800, 'conventions'],
  ['operations', 2000, 'pitfalls'],
  ['overview', 2000, 'contracts'],
] as const)('search favors %s (%i bytes) over a smaller %s candidate under the index budget', (first, bytes, second) => {
  set('index_max_bytes', bytes === 1800 ? 2048 : 2200)
  const high = seed('Priority', 'a'.repeat(bytes), { category: first })
  const low = seed('Secondary', 'b'.repeat(300), { category: second })
  const results = command('search', '') as { id: string; document_path: string }[]
  const mapping = new Map(results.map(({ id, document_path }) => [id, document_path]))
  expect(mapping.get(high)).toBe('index.md')
  expect(mapping.get(low)).toBe('project/' + second + '.md')
  expect(paths()).toEqual(mapping)
})

test('Web reading mode follows the first category occurrence in topic and machine documents', () => {
  config.projection.inline_doc_max_entries = 0
  for (const category of ['overview', 'operations', 'preferences']) {
    seed(category, 'Topic body', { category, topic: 'Workflow' })
    seed(category, 'Local body', { category, machine: 'A' })
  }
  const app = readFileSync(resolve('dist/ui/app.js'), 'utf8')
  const reader = app.slice(app.indexOf('function readDocument('), app.indexOf('async function projectionPreview('))
  const headings: string[] = []
  const readDocument = runInNewContext(reader + '\nreadDocument', {
    h: (tag: string, attrs: { text?: string }) => {
      if (tag === 'h3') headings.push(attrs.text!)
      return { append() {} }
    },
    TextEncoder,
    button: () => null,
    renderMarkdown: () => null,
  })
  const files = documents().slice(1)
  expect(files.map((file) => file.path)).toEqual(['project/topics/workflow.md', 'local/project.md'])
  for (const file of files) {
    expect(file.entries.map((entry) => entry.category)).toEqual(['preferences', 'operations', 'overview'])
    const expected = ['工作偏好', '操作与工具', '项目概览']
    expect(file.content.match(/^### .+$/gm)).toEqual(expected.map((title) => '### ' + title))
    headings.length = 0
    readDocument(file, { categories }, () => {})
    expect(headings).toEqual(expected)
  }
})

test('MCP-only notice respects both caller limits even without a project heading', () => {
  const preview = (maxLines: number, maxBytes: number) => buildDocuments(db, context(), machine,
    { mcpOnly: true, maxLines, maxBytes })[0].content
  const notice = preview(1, 2048)
  expect(notice).toMatch(/^MCP-only 模式.*\n$/)
  expect(preview(1, Buffer.byteLength(notice))).toBe(notice)
  expect(preview(1, Buffer.byteLength(notice) - 1)).toBe('')
  expect(preview(40, 16)).toBe('')
  expect(preview(0, 2048)).toBe('')
})

test('empty and machine-only links do not create empty reference headings', () => {
  const peer = source('Peer')
  const check = () => {
    for (const output of [documents()[0].content, renderIndex(db, context(), machine)])
      expect(output).not.toMatch(/引用项目（单向只读）|### Peer/)
  }
  check()
  seed('Local', 'Private', { owner: peer.id, machine: 'A', topic: 'Private' })
  check()
  expect(documents()[0].content).toContain('## 本机')
  const visible = source('Visible')
  seed('Shared', 'Portable', { owner: visible.id })
  for (const output of [documents()[0].content, renderIndex(db, context(), machine)]) {
    expect(output).toMatch(/## 引用项目（单向只读）[\s\S]*### Visible/)
    expect(output).not.toContain('### Peer')
  }
})

test('lingyuan separates global defaults from project workflows and renders only bucket headings', () => {
  project.name = 'lingyuan'
  config.scopes.allow_global_read = true
  const global = seed('语言', '中文', { category: 'preferences', owner: 'global' })
  const own = seed('PR 标题', '包含工单', { category: 'preferences' })
  const body = '1. 检查分支\n2. 创建 PR\n\n```sh\ngit status\n```'
  seed('新建 PR 工作流', body, { category: 'operations' })
  seed('语音', '录音', { topic: 'voice' })
  seed('先读索引', '无需重复检索', { owner: 'global', category: 'conventions' })
  seed('分支命名', '使用开发分支', { category: 'conventions' })
  const rule = seed('合入限制', '必须走 PR', { category: 'conventions' })
  seed('声纹选择', '统一模型', { category: 'conventions' })
  seed('排查', 'x'.repeat(3072), { category: 'pitfalls' })
  const [index, external] = documents()
  expect(index.content).toMatch(/^# lingyuan\n\n## 全局\n\n全局为默认，项目特例优先。\n\n### 工作偏好\n\n- \*\*语言\*\* — 中文/)
  expect(index.content).toContain('### 操作与工具\n\n**新建 PR 工作流**\n\n' + body)
  expect(index.content).toMatch(/## 当前项目[\s\S]*### 工作偏好[\s\S]*### 开发规范[\s\S]*必须走 PR[\s\S]*### 操作与工具[\s\S]*### 专题 · voice[\s\S]*### 更多文档/)
  expect(index.content).not.toMatch(/^####|^### 新建|知识地图|核心摘要|已内联全文/m)
  expect(index.entries[0].id).toBe(global)
  expect(paths().get(global)).toBe('index.md')
  expect(paths().get(own)).toBe('index.md')
  expect(paths().get(rule)).toBe('index.md')
  expect(external.path).toBe('project/pitfalls.md')
})

test('split ordering and portable Hook isolation include direct links and separate scopes', () => {
  const peer = source('Peer')
  const group = command('group', 'create', 'Team')
  command('group', 'add', group.id, '--project', project.id)
  config = command('config', 'show')
  project = config.projects[0]
  config.scopes.allow_global_read = true
  config.projection.inline_doc_max_entries = 0
  seed('默认', '全局', { owner: 'global', category: 'preferences' })
  const categories = ['preferences', 'conventions', 'operations', 'pitfalls', 'overview', 'architecture', 'contracts']
  for (const category of categories) seed(category, '正文', { category })
  seed('验签', '回调', { topic: '支付' })
  seed('协作', '规则', { group: true, owner: group.id })
  seed('上游', '正文', { owner: peer.id })
  const hook = () => renderIndex(db, context(), machine)
  const before = hook()
  seed('秘密', '本机', { owner: peer.id, machine: 'A', topic: '本机专题' })
  expect(hook()).toBe(before)
  expect(before).toMatch(/## 全局[\s\S]*## 当前项目[\s\S]*## 分组 · Team[\s\S]*## 引用项目（单向只读）[\s\S]*### Peer/)
  const [index, defaults] = documents()
  expect(index.content).toMatch(/## 全局[\s\S]*工作偏好：默认[\s\S]*## 当前项目[\s\S]*工作偏好：preferences[\s\S]*### 专题[\s\S]*支付[\s\S]*## 分组 · Team[\s\S]*## 引用项目（单向只读）[\s\S]*## 本机/)
  expect([...index.content.matchAll(/project\/([a-z]+)\.md/g)].map((match) => match[1])).toEqual(categories)
  expect(defaults.path).toBe('global/preferences.md')
  expect(defaults.content).toContain('默认')
  expect(defaults.content).not.toContain('## 当前项目')
})

test('large project documents leave global defaults in the index', () => {
  config.scopes.allow_global_read = true
  const global = seed('默认推送', '及时推送', { owner: 'global', category: 'conventions' })
  const own = seed('当次授权', '明确授权后才推送', { category: 'conventions' })
  db.prepare("UPDATE memories SET created_at='2024-01-01' WHERE id=?").run(own)
  for (let i = 0; i < 50; i++) seed(`项目规则 ${i}`, '正文', { category: 'conventions' })
  const [index, file] = documents()
  const [defaults, current] = index.content.split('## 当前项目')
  expect(defaults).toContain('**默认推送** — 及时推送')
  expect(defaults).not.toContain('project/conventions.md')
  expect(defaults).not.toContain('当次授权')
  expect(current).toContain('`project/conventions.md` — 开发规范：当次授权')
  expect(current).not.toContain('默认推送')
  expect(current.match(/项目规则 /g)).toHaveLength(4)
  expect(current.trimEnd()).toMatch(/…$/)
  expect(file.count).toBe(51)
  expect(file.content).not.toMatch(/全局|默认推送/)
  expect(paths().get(global)).toBe('index.md')
  expect(paths().get(own)).toBe(file.path)
})

test('global defaults use the index budget and overflow into independent files', () => {
  config.scopes.allow_global_read = true
  const global = seed('默认', '规则'.repeat(600), { owner: 'global', category: 'preferences' })
  for (let i = 0; i < 6; i++) seed(`偏好 ${i}`, '正文', { owner: 'global', category: 'preferences' })
  const projectRule = seed('项目偏好', '正文', { category: 'preferences' })
  expect(documents()[0].content).toContain('规则'.repeat(600))
  expect(paths().get(global)).toBe('index.md')
  config.projection.index_max_bytes = 2048
  const [index, file] = documents()
  expect(index.content).toContain('`global/preferences.md`')
  expect(file.path).toBe('global/preferences.md')
  expect(file.count).toBe(7)
  expect(file.content).not.toContain('项目偏好')
  expect(paths().get(global)).toBe(file.path)
  expect(paths().get(projectRule)).toBe('index.md')
})

test('global and project topic names and machine files stay independent', () => {
  config.scopes.allow_global_read = true
  config.projection.inline_doc_max_entries = 0
  const global = seed('默认', '全局正文', { owner: 'global', topic: 'Code Review' })
  const own = seed('项目', '项目正文', { topic: 'code-review' })
  const local = seed('本机默认', '全局本机', { owner: 'global', machine: 'A' })
  const projectLocal = seed('本机项目', '项目本机', { machine: 'A' })
  const mapping = paths()
  expect(mapping.get(global)).toBe('global/topics/code-review.md')
  expect(mapping.get(own)).toBe('project/topics/code-review.md')
  expect(mapping.get(local)).toBe('local/global.md')
  expect(mapping.get(projectLocal)).toBe('local/project.md')
  const index = documents()[0].content
  expect(index).toMatch(/## 本机[\s\S]*local\/global\.md[\s\S]*local\/project\.md/)
  expect(renderIndex(db, context(), machine)).not.toMatch(/本机默认|本机项目/)
})

test('sync replaces an old managed index at the same memory revision and protects user edits', () => {
  seed('Run', 'Build it', { category: 'operations' })
  command('sync')
  const expected = read()
  const revision = () => db.prepare("SELECT value FROM meta WHERE key='memory_revision'").get()
  const before = revision()
  const old = '# Current\n\n## 知识地图\n'
  editFile('index.md', old)
  db.prepare("UPDATE managed_files SET sha256=? WHERE rel_path='.memory/index.md'").run(hash(Buffer.from(old)))
  command('sync')
  expect(read()).toBe(expected)
  expect(revision()).toEqual(before)
  editFile('index.md', 'user edit')
  command('sync')
  expect(read()).toBe('user edit')
  expect(status()).toBe('conflict')
})

test('tight budgets reserve core paths and preserve search destinations for omitted topics', () => {
  config.projection.index_max_lines = 40
  config.projection.index_max_bytes = 2048
  config.projection.inline_doc_max_entries = 0
  const core = seed('Rule', 'Body', { category: 'operations' })
  const topics = Array.from({ length: 80 }, (_, i) => seed('Keyword ' + i, 'Body', { topic: '支付流程' + i }))
  const [index, ...external] = documents()
  expect(index.content).toContain('project/operations.md')
  expect(index.content).toContain('另有文档未列出')
  expect(index.content).toContain('支付流程')
  expect(index.content.trimEnd().split('\n').length).toBeLessThanOrEqual(40)
  expect(Buffer.byteLength(index.content)).toBeLessThanOrEqual(2048)
  const mapping = paths()
  expect(mapping.get(core)).toBe('project/operations.md')
  for (const id of topics) expect(mapping.get(id)).toBe(external.find((doc) => doc.entries[0].id === id)?.path)
})

test('legacy defaults and strict YAML/CLI bounds', () => {
  expect(defaultConfig().projection).toEqual(defaults)
  expect(command('config', 'show').projection).toEqual(defaults)
  for (const [key, low, high] of [['index_max_lines', 40, 500], ['index_max_bytes', 2048, 32768],
    ['inline_doc_max_entries', 0, 20], ['inline_doc_max_bytes', 0, 8192]] as const) {
    for (const value of [low, high]) {
      expect(projectionSchema.parse({ [key]: value })[key]).toBe(value)
      command('config', 'set', `projection.${key}`, String(value))
      expect(command('config', 'get', `projection.${key}`)).toBe(value)
    }
    for (const value of [low - 1, high + 1, 1.5, 1e20, '42']) {
      expect(() => projectionSchema.parse({ [key]: value })).toThrow()
      expect(run(['config', 'set', `projection.${key}`, JSON.stringify(value)]).status).not.toBe(0)
    }
  }
  expect(() => projectionSchema.parse({ unknown: 1 })).toThrow()
  expect(run(['config', 'set', 'projection.unknown', '1']).status).not.toBe(0)
})

test.each(['inline_doc_max_bytes', 'inline_doc_max_entries'])('zero %s preserves compact mode', (key) => {
  const id = seed('Preference', 'full body', { category: 'preferences' })
  config.projection[key as keyof typeof defaults] = 0
  expect(documents()).toMatchObject([{ path: 'index.md', count: 1, title: '核心记忆' }])
  db.prepare("UPDATE memories SET topic='Design' WHERE id=?").run(id)
  expect(paths().get(id)).toBe('project/topics/design.md')
  expect(documents()[0].count).toBe(0)
})

test('six entries and 3072 rendered bytes fit, seven entries and 3073 bytes split atomically', () => {
  const ids = ['one', 'two', 'three', 'four', 'five', 'six'].map((title) => seed(title, '中文🙂', { topic: 'Design' }))
  const path = 'project/topics/design.md'
  expect(documents()[0].count).toBe(6)
  const seventh = seed('seven', 'more', { topic: 'Design' })
  expect(documents()[1].count).toBe(7)
  db.prepare('DELETE FROM memories WHERE id=?').run(seventh)
  config.projection.inline_doc_max_bytes = 0
  const update = db.prepare('UPDATE memories SET content=? WHERE id=?')
  const body = '中文🙂'.repeat(260)
  update.run(body, ids[0])
  const exact = body + 'x'.repeat(3072 - Buffer.byteLength(documents()[1].content))
  update.run(exact, ids[0])
  expect(Buffer.byteLength(documents()[1].content)).toBe(3072)
  config.projection.inline_doc_max_bytes = 3072
  expect(paths().get(ids[0])).toBe('index.md')
  update.run(exact + 'x', ids[0])
  expect(documents()[1].path).toBe(path)
  expect(documents()[1].content).toContain(exact + 'x')
  expect(paths().get(ids[0])).toBe(path)
})

test.each(['lines', 'bytes'])('index accepts the exact %s limit and rolls back the entire document one unit above', (unit) => {
  config.projection.inline_doc_max_bytes = 8192
  const first = seed('first', '文'.repeat(2000), { category: 'preferences' })
  const body = unit === 'lines' ? '```sh\r\n# comment\rfoo\n```\n' + 'a\r\n'.repeat(130) + 'end' : '🙂'.repeat(1200)
  const second = seed('second', body, { topic: 'Design' })
  const measure = (text: string) => unit === 'lines' ? text.replace(/\n$/, '').split(/\r\n?|\n/).length : Buffer.byteLength(text)
  const pad = unit === 'lines' ? '\ra' : 'x'
  const limit = unit === 'lines' ? 200 : 12288
  const exact = body + pad.repeat(limit - measure(documents()[0].content))
  const update = db.prepare('UPDATE memories SET content=? WHERE id=?')
  update.run(exact, second)
  expect(measure(documents()[0].content)).toBe(limit)
  expect(documents()[0].content).toContain(exact)
  update.run(exact + pad, second)
  expect(paths().get(first)).toBe('index.md')
  expect(paths().get(second)).toBe('project/topics/design.md')
  expect(documents()[1].content).toContain(exact + pad)
  expect(measure(documents()[0].content)).toBeLessThanOrEqual(limit)
})

test('59 memories, topology and machine isolation share one deterministic disk and search layout', () => {
  const peer = source('Source')
  const group = command('group', 'create', 'Team')
  command('group', 'add', group.id, '--project', project.id)
  config = command('config', 'show')
  project = config.projects[0]
  const rows = [[1, 140], [1, 773], [1, 983], [1, 1403], [4, 2292], [2, 2320], [2, 2416], [2, 2747],
    [3, 2924], [4, 4030], [6, 4290], [5, 4978], [9, 5189], [8, 10217], [10, 14326]]
  for (const [i, [count, bytes]] of rows.entries()) {
    for (let j = 0; j < count; j++) {
      seed(`row-${i}-${j}`, 'x'.repeat(Math.floor(bytes / count) - 40), {
        owner: i === 0 ? project.id : peer.id, category: i === 0 ? 'preferences' : 'overview',
        topic: i === 0 ? undefined : `topic-${i}`, machine: i === 14 ? 'A' : undefined,
      })
    }
  }
  const foreign = seed('foreign', 'private', { machine: 'B' })
  const start = performance.now()
  const docs = documents()
  const projectionMs = performance.now() - start
  expect(docs.length).toBeLessThan(17)
  expect(docs[0].content).not.toContain('59 条核心记忆')
  expect(docs[0].entries.some((entry) => entry.read_only)).toBe(true)
  expect(docs[0].content).toContain('### Source')
  expect(docs[0].content.split('## 本机')[0]).not.toContain('row-14-0')
  expect(docs.some(({ path }) => path === 'groups/team/members.md')).toBe(true)
  expect(docs.some(({ path }) => path.startsWith('local/links/'))).toBe(true)
  expect(Buffer.byteLength(docs[0].content)).toBeLessThanOrEqual(12288)
  expect(docs[0].content.split('\n').length - 1).toBeLessThanOrEqual(200)
  const searchStart = performance.now()
  const mapping = paths()
  const planningMs = performance.now() - searchStart
  expect(mapping.size).toBe(59)
  expect(mapping.has(foreign)).toBe(false)
  command('sync')
  for (const doc of docs) {
    expect(read(doc.path)).toBe(doc.content)
    for (const entry of doc.entries) expect(mapping.get(entry.id)).toBe(doc.path)
  }
  const manifest = read('.manifest.json')
  command('sync')
  expect(read('.manifest.json')).toBe(manifest)
  console.info('59 rows', { files: docs.length, inline: docs[0].count, bytes: Buffer.byteLength(docs[0].content),
    projectionMs, planningMs })
})

test('project and group take priority, linked sources alternate, local records stay outside', () => {
  const a = source('Alpha'), b = source('Beta')
  const group = command('group', 'create', 'Team')
  command('group', 'add', group.id, '--project', project.id)
  config = command('config', 'show')
  project = config.projects[0]
  config.projection.index_max_bytes = 4096
  const own = seed('own', 'a'.repeat(800), { category: 'preferences' })
  const shared = seed('shared', 'b'.repeat(600), { owner: group.id, group: true, topic: 'Shared' })
  const local = seed('private', '1234567890', { machine: 'A' })
  const other = seed('hidden', '1234567890', { machine: 'B' })
  for (let i = 0; i < 10; i++) seed(`alpha${i}`, 'x'.repeat(440), { owner: a.id, topic: `Alpha ${i}` })
  const beta = seed('beta', 'y'.repeat(440), { owner: b.id, topic: 'Beta' })
  const mapping = paths()
  for (const id of [own, shared, beta]) expect(mapping.get(id)).toBe('index.md')
  expect(mapping.get(local)).toBe('local/project.md')
  expect(mapping.has(other)).toBe(false)
  const index = documents()[0].content
  expect(index).toContain('### Alpha')
  expect(index).not.toContain('links/beta-')
  expect(index).not.toContain('1234567890')
  expect(index).not.toContain('## 核心摘要')
})

test('layout migration preserves the old copy and manifest until replacement succeeds', () => {
  const path = 'project/topics/design.md'
  set('inline_doc_max_entries', 0)
  const id = seed('Design', 'important body', { topic: 'Design' })
  command('sync')
  const original = read(), manifest = read('.manifest.json'), child = read(path)
  editFile('index.md', 'user index')
  set('inline_doc_max_entries', 3)
  expect(status()).toBe('conflict')
  expect(read()).toBe('user index')
  expect(read(path)).toBe(child)
  expect(read('.manifest.json')).toBe(manifest)
  editFile('index.md', original)
  editFile(path, 'user child')
  command('sync')
  expect(status()).toBe('conflict')
  expect(read(path)).toBe('user child')
  expect(read('.manifest.json')).toBe(manifest)
  editFile(path, child)
  command('sync')
  expect(status()).toBe('applied')
  expect(existsSync(disk(path))).toBe(false)
  expect(paths().get(id)).toBe('index.md')
  expect(read()).toContain('important body')
  expect(read('.manifest.json')).not.toContain(path)
  mkdirSync(join(cwd, '.memory/project/topics'), { recursive: true })
  writeFileSync(disk(path), 'unmanaged')
  set('inline_doc_max_bytes', 0)
  expect(status()).toBe('conflict')
  expect(read(path)).toBe('unmanaged')
  expect(read()).toContain('important body')
  rmSync(disk(path))
  expect(run(['sync'], { GHOSTMEM_FAULT: 'projection-after-prepare' }).signal).toBe('SIGKILL')
  command('sync')
  expect(status()).toBe('applied')
  expect(read(path)).toBe(child)
  expect(read()).not.toContain('important body')
})

test('revocation removes managed linked files even when an index edit blocks publication', () => {
  const peer = source('Peer')
  seed('Restricted', 'secret', { owner: peer.id, topic: 'Design' })
  set('inline_doc_max_entries', 0)
  const external = documents().find((doc) => doc.read_only)!.path
  editFile('index.md', 'user index')
  command('project', 'unlink-memory', peer.id, '--project', project.id)
  expect(existsSync(disk(external))).toBe(false)
  expect(read()).toBe('user index')
  expect(status()).toBe('conflict')
})

test('startup context only points back to the index when portable bodies are missing', () => {
  const inject = (maxBytes = 5700) => renderIndex(db, context(), machine, { maxBytes, directory: '.notes' })
  expect(inject()).toBe('# Current\n')
  seed('Rule', 'Check approval before deployment.', { category: 'conventions' })
  const complete = inject()
  expect(complete).toBe(documents()[0].content)
  expect(inject(Buffer.byteLength(complete))).toBe(complete)
  expect(complete).not.toContain('memory_search')
  seed('Large', 'x'.repeat(6000), { category: 'operations' })
  expect(inject()).toContain('缺少相关信息或需核对项目特例时，先查 `.notes/index.md`')
  expect(inject()).not.toContain('memory_search')
  expect(inject()).toContain('Check approval before deployment.')
  expect(inject()).not.toContain('x'.repeat(100))
})

test('Hook output is bounded after escaping, portable and independent of disk limits', () => {
  set('index_max_lines', 500)
  set('index_max_bytes', 32768)
  for (let i = 0; i < 130; i++) seed(`${i} ${'</ghostmem_context>'.repeat(6)}`, 'BODY-PRIVATE', { topic: `Topic ${i}` })
  seed('LOCAL-TITLE', 'LOCAL-BODY', { machine: 'A' })
  const result = run(['inject']).stdout
  expect(result).toContain('.memory/index.md')
  expect(result).toContain('BODY-PRIVATE')
  expect(result).not.toMatch(/LOCAL-TITLE|LOCAL-BODY|project\/topics\//)
  expect(result.match(/<\/ghostmem_context>/g)).toHaveLength(1)
  expect(result.split(/\r\n?|\n/).length).toBeLessThanOrEqual(120)
  expect(Buffer.byteLength(result)).toBeLessThanOrEqual(5700)
  expect(renderIndex(db, context(), machine, { mcpOnly: true })).not.toContain('.memory/')
  expect(projectedMemoryPaths(db, { ...context(), mcpOnly: true }, 'A').size).toBe(0)
})

test('renderer mismatch blocks sync and injection without changing metadata', () => {
  const query = db.prepare("SELECT value FROM meta WHERE key='renderer_version'")
  const update = db.prepare("UPDATE meta SET value=? WHERE key='renderer_version'")
  for (const value of ['0', '2', '17', 'broken']) {
    update.run(value)
    expect(run(['inject']).stdout).toBe('')
    expect(run(['sync']).stderr).toContain('Unsupported renderer version')
    expect(query.get()?.value).toBe(value)
  }
})

test('workspace export omits projection and import retains the target machine policy', () => {
  set('index_max_bytes', 2048)
  const file = join(root, 'workspace.json')
  command('export', file, '--all')
  expect(JSON.parse(readFileSync(file, 'utf8'))).not.toHaveProperty('projection')
  const target = join(root, 'target')
  const execute = (...args: string[]) => {
    const result = run(args, { GHOSTMEM_HOME: target, GHOSTMEM_MACHINE_ID: 'B' })
    expect(result.status, result.stderr).toBe(0)
    return JSON.parse(result.stdout)
  }
  execute('config', 'set', 'projection.index_max_bytes', '32768')
  execute('import', file)
  expect(execute('config', 'show').projection).toEqual({ ...defaults, index_max_bytes: 32768 })
})

test('Web optimistic settings, draft paths, search and linked index permissions agree', async () => {
  const peer = source('Peer')
  const linked = seed('Linked', 'peer body', { owner: peer.id, topic: 'Peer' })
  const own = seed('Own', 'own body', { topic: 'Design' })
  command('sync')
  command('config', 'set', 'ui.auth', 'false')
  const child = spawn(process.execPath, [cli, 'ui', '--no-open', '--port', '0'], {
    cwd, env: { ...process.env, HOME: root, GHOSTMEM_HOME: state, GHOSTMEM_MACHINE_ID: 'A' }, stdio: ['ignore', 'pipe', 'ignore'],
  })
  const closed = once(child, 'close')
  try {
    const lines = createInterface({ input: child.stdout! })
    const [line] = await once(lines, 'line')
    const base = /http:\/\/127\.0\.0\.1:\d+/.exec(line)![0]
    async function api(path: string, body?: object, method = 'GET', status = 200) {
      const response = await fetch(base + '/api/' + path, { method, headers: { Origin: base, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body) })
      const data = await response.json()
      expect(response.status, JSON.stringify(data)).toBe(status)
      return data
    }
    const { configHash, config: settings } = await api('config')
    expect(settings.projection).toEqual(defaults)
    for (const projection of [{ unknown: 1 }, { index_max_bytes: 0 }, { inline_doc_max_entries: 1.5 }, { index_max_lines: '200' }])
      await api('config', { expectedConfigHash: configHash, projection }, 'PATCH', 400)
    const preview = await api(`projection-preview?projectId=${project.id}`)
    expect(preview.files[0]).toMatchObject({ isIndex: true, count: 2, content: read() })
    expect(preview.files[0].entries).toEqual(expect.arrayContaining([expect.objectContaining({ id: linked, read_only: true })]))
    expect(preview.files[0].entries.find((entry: { id: string }) => entry.id === own)).not.toHaveProperty('read_only')
    const search = await api(`search-test?projectId=${project.id}&query=Linked`)
    expect(search.results).toMatchObject([{ id: linked, read_only: true, document_path: 'index.md' }])
    const draft = { scopeType: 'project', scopeId: project.id, category: 'conventions', replacesId: own, title: 'Own', content: 'own body', topic: 'Design' }
    expect((await api('memory-taxonomy', draft, 'POST')).paths).toEqual(['.memory/index.md'])
    expect(await api('memory-taxonomy', { ...draft, topic: 'playbooks' }, 'POST')).toMatchObject({
      topic_warning: { suggestedCategory: 'operations' }, paths: ['.memory/index.md'],
    })
    expect((await api('memory-taxonomy', { ...draft, content: 'x'.repeat(4000) }, 'POST')).paths).toEqual(['.memory/project/topics/design.md'])
    const patch = { expectedConfigHash: configHash, projection: { inline_doc_max_entries: 0 } }
    await api('config', patch, 'PATCH')
    await api('config', patch, 'PATCH', 409)
    expect(read('project/topics/design.md')).toContain('own body')
    expect((await api('config')).config.projection.inline_doc_max_entries).toBe(0)
  } finally {
    child.kill('SIGTERM')
    await closed
  }
})

test.each([1000, 10000])('metadata path planning batches only short candidates in a %i-row library', (size) => {
  const peer = source('Peer')
  db.exec('BEGIN')
  for (let i = 0; i < size; i++) seed(`row ${i}`, i % 100 === 0 ? 'short' : 'x'.repeat(9000), {
    owner: i % 2 ? project.id : peer.id, topic: `topic-${i}`,
  })
  db.exec('COMMIT')
  const prepare = db.prepare.bind(db)
  let queries = 0, bytes = 0
  db.prepare = (sql: string) => {
    queries++
    const statement = prepare(sql)
    if (sql.startsWith('SELECT id, content FROM')) {
      const all = statement.all.bind(statement)
      statement.all = ((...args: Parameters<typeof all>) => {
        const rows = all(...args)
        for (const row of rows) bytes += Buffer.byteLength(String(row.content))
        return rows
      }) as typeof statement.all
    }
    return statement
  }
  const time = <T>(fn: () => T) => {
    const start = performance.now()
    const value = fn()
    return { value, ms: Math.round(performance.now() - start) }
  }
  const cold = time(paths), warm = time(paths)
  const pathQueries = queries, loadedBytes = bytes
  expect(cold.value).toEqual(warm.value)
  expect(cold.value.size).toBe(size)
  expect(queries).toBeLessThanOrEqual(6)
  expect(bytes).toBeLessThanOrEqual(size / 100 * 10)
  const prediction = time(() => projectionTargetPaths(db, context().snap, 'project', project.id,
    { category: 'overview', topic: 'New', locality: 'portable' }, '', { machineId: 'A', draft: { title: 'New', content: 'new body' } }))
  const injection = time(() => renderIndex(db, context(), machine))
  expect(injection.value).toContain('.memory/index.md')
  const hook = [time(() => run(['inject']).stdout), time(() => run(['inject']).stdout)]
  expect(hook.every(({ value }) => value.includes('.memory/index.md'))).toBe(true)
  const projection = time(documents)
  expect(Buffer.byteLength(projection.value[0].content)).toBeLessThanOrEqual(12288)
  console.info('Planning', { size, cold: cold.ms, warm: warm.ms, pathQueries, loadedBytes, prediction: prediction.ms,
    injection: injection.ms, hook: hook.map(({ ms }) => ms), projection: projection.ms })
})

