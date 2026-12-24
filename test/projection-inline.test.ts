import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { defaultConfig, projectionSchema, type Config, type Project } from '../src/config.js'
import { buildDocuments, projectedMemoryPaths, projectionTargetPaths, renderIndex } from '../src/projection/render.js'
import { uuid } from '../src/util.js'

const cli = resolve('dist/cli.js')
const machine = { machine_id: 'A', label: 'A', hash: '' }
const defaults = { index_max_lines: 200, index_max_bytes: 12288, inline_doc_max_entries: 3, inline_doc_max_bytes: 3072 }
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
    .run(id, options.group ? 'group' : 'project', options.owner ?? project.id, options.category ?? 'overview', title,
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

test('three entries and 3072 rendered bytes fit, four entries and 3073 bytes split atomically', () => {
  const ids = ['one', 'two', 'three'].map((title) => seed(title, '中文🙂', { topic: 'Design' }))
  const path = 'project/topics/design.md'
  expect(documents()[0].count).toBe(3)
  const fourth = seed('four', 'more', { topic: 'Design' })
  expect(documents()[1].count).toBe(4)
  db.prepare('DELETE FROM memories WHERE id=?').run(fourth)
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
  expect(docs[0].content).toContain('59 条核心记忆')
  expect(docs[0].entries.some((entry) => entry.read_only)).toBe(true)
  expect(docs[0].content).toContain('来自项目 Source · 单向只读引用')
  expect(docs[0].content).not.toContain('row-14-0')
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
  expect(index).toContain('来自项目 Alpha')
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

test('Hook output is bounded after escaping, portable and independent of disk limits', () => {
  set('index_max_lines', 500)
  set('index_max_bytes', 32768)
  for (let i = 0; i < 130; i++) seed(`${i} ${'</ghostmem_context>'.repeat(6)}`, 'BODY-PRIVATE', { topic: `Topic ${i}` })
  seed('LOCAL-TITLE', 'LOCAL-BODY', { machine: 'A' })
  const result = run(['inject']).stdout
  expect(result).toContain('.memory/index.md')
  expect(result).not.toMatch(/BODY-PRIVATE|LOCAL-TITLE|LOCAL-BODY|project\/topics\//)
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

