import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { parse, stringify } from 'yaml'
import type { Config } from '../src/config.js'
import { CLI_BUNDLE_LIMIT, WorkspaceBundle, type PortableMemory } from '../src/bundle/schema.js'
import { hash, uuid } from '../src/util.js'

const cli = resolve('dist/cli.js')
const harness = await import(new URL('../scripts/verify-opencode-workspace.mjs', import.meta.url).href)
const date = '2025-12-01T09:00:00.000Z'
let root: string, env: Record<string, string>
const cleanups: (() => Promise<void>)[] = []
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ghostmem-workspace-test-')))
  env = harness.isolatedEnv(root)
})
afterEach(async () => {
  try { for (const close of cleanups.splice(0)) await close() } finally { rmSync(root, { recursive: true, force: true }) }
})
const cwdFile = () => join(env.GHOSTMEM_HOME, 'config.yaml')
const write = (bundle: unknown, file = join(root, 'bundle.json')) => { writeFileSync(file, JSON.stringify(bundle)); return file }
const run = (args: string[], extra: Record<string, string> = {}) => spawnSync(process.execPath, [cli, ...args], {
  cwd: root, env: { ...env, ...extra }, encoding: 'utf8', timeout: 20_000,
})
function ok<T = any>(...args: string[]): T {
  const result = run(args)
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout)
}
function failed(...args: string[]) {
  const result = run(args)
  expect(result.status).toBe(1)
  return result
}
function db<T>(fn: (connection: DatabaseSync) => T): T {
  const connection = new DatabaseSync(join(env.GHOSTMEM_HOME, 'memory.db'))
  try { return fn(connection) } finally { connection.close() }
}
function reviseConfig(change: (config: Config) => void) {
  const data = parse(readFileSync(cwdFile(), 'utf8')) as Config
  change(data)
  writeFileSync(cwdFile(), stringify(data))
}
function makeRepo(name: string, url?: string) {
  const cwd = join(root, name)
  mkdirSync(cwd)
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { env, cwd, encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
  }
  git('init', '-b', 'main', '--quiet')
  if (url) git('remote', 'add', 'origin', url)
  return cwd
}
function memory(scope_type: PortableMemory['scope_type'], scope_id: string, content: string, extra: Partial<PortableMemory> = {}): PortableMemory {
  return { id: uuid(), scope_type, scope_id, tier: 'core', locality: 'portable', status: 'active',
    category: 'conventions', topic: null, memory_kind: 'note', title: content, summary: 'summary', content,
    tags: ['workspace', 'test'], created_at: date, updated_at: date, ...extra }
}
function workspace(): WorkspaceBundle {
  const template = { id: uuid(), slug: 'standard', name: 'Standard', description: 'Shared guidelines' }
  const group = { id: uuid(), slug: 'platform', name: 'Platform', description: 'Service architecture', templates: [template.id] }
  const project = { id: uuid(), name: 'Product', description: 'Client engineering', groups: [group.id], templates: [template.id], linked_projects: [], repo_identity: 'example.invalid/team/product' }
  return { bundle_version: 1, export_mode: 'portable', exported_at: date, workspace: { id: 'default', name: 'default' },
    global: { templates: [template.id] }, templates: [template], groups: [group], projects: [project], memories: [
      memory('global', 'global', 'Global practice', { category: 'preferences', topic: 'Team Playbook' }),
      memory('template', template.id, 'Reusable procedure', { memory_kind: 'rule' }),
      memory('group', group.id, 'Group contract', { category: 'contracts', topic: 'HTTP Contract' }),
      memory('project', project.id, 'Import baseline'),
      memory('project', project.id, 'Project history', { tier: 'episodic', category: 'milestone' }),
    ] }
}
test('workspace round-trip preserves operations and reports advisory topic suggestions', () => {
  const bundle = workspace()
  const row = bundle.memories[0]
  row.category = 'operations'
  row.topic = 'playbooks'
  expect(preview(bundle)).toMatchObject({ canApply: true, topicWarnings: [{ memoryId: row.id, suggestedCategory: 'operations' }] })
  expect(importFile(bundle).committed).toBe(true)
  expect(ok('export', '--all').memories).toContainEqual(expect.objectContaining(row))
})

function rows() {
  return db((connection) => ({ memories: connection.prepare('SELECT * FROM memories ORDER BY id').all(),
    revision: connection.prepare("SELECT value FROM meta WHERE key='memory_revision'").get()?.value }))
}
function insertRow(connection: DatabaseSync, item: PortableMemory, status = 'active', locality = 'portable', supersedes: string | null = null) {
  const machineId = connection.prepare('SELECT id FROM machine_identities').get()?.id ?? null
  connection.prepare(`INSERT INTO memories(id,scope_type,scope_id,tier,category,topic,memory_kind,title,summary,content,tags,
    content_hash,fingerprint,search_text,created_at,updated_at,status,locality,machine_id,supersedes_id)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(item.id, item.scope_type, item.scope_id, item.tier, item.category,
    item.topic, item.memory_kind, item.title, item.summary, item.content, JSON.stringify(item.tags), hash(item.content),
    hash(item.content.trim().replace(/\s+/g, ' ').toLowerCase()), item.content, date, date, status, locality,
    locality === 'machine' ? machineId : null, supersedes)
}
const importFile = (bundle: WorkspaceBundle, ...args: string[]) => ok('import', write(bundle), ...args)
const preview = (bundle: WorkspaceBundle, ...args: string[]) => importFile(bundle, '--dry-run', ...args)
const blank = (source: WorkspaceBundle) => ({ ...source, memories: [] })

function beginUi() {
  const child = spawn(process.execPath, [cli, 'ui', '--port', '0', '--no-open'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const closed = once(child, 'close')
  child.stderr.resume()
  cleanups.push(async () => { child.kill('SIGTERM'); await closed })
  return new Promise<URL>((resolve, reject) => {
    const lines = createInterface({ input: child.stdout })
    const timeout = setTimeout(() => reject(Error('UI did not start')), 12_000)
    lines.on('line', (line) => {
      const match = /^GhostMem UI: (http:\/\/127\.0\.0\.1:\d+\/#token=\S+)/.exec(line)
      if (match) { clearTimeout(timeout); resolve(new URL(match[1])) }
    })
    child.once('exit', (code) => { clearTimeout(timeout); reject(Error(`UI exited ${code}`)) })
  })
}

function http(base: URL, path: string, options: { method?: string; body?: string; headers?: Record<string, string>; stream?: boolean } = {}) {
  return new Promise<{ status: number; headers: Record<string, any>; body: any }>((resolve, reject) => {
    const req = request(new URL(path, base), { method: options.method, headers: options.headers }, (res) => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { raw += chunk })
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: JSON.parse(raw) }))
    })
    req.setTimeout(12_000, () => req.destroy(Error('HTTP request timed out')))
    req.on('error', reject)
    if (options.stream && options.body) req.write(options.body)
    req.end(options.stream ? undefined : options.body)
  })
}

test('A57 workspace export uses the strict allowlist and fails closed on sensitive fields', () => {
  const bundle = workspace(), project = bundle.projects[0]
  importFile(bundle)
  const path = makeRepo('product', 'git@example.invalid:TEAM/Product.git')
  ok('link', path, '--project', project.id, '--mode', 'mcp-only')
  const tokens = ['machineOnly', 'candidateOnly', 'supersededOnly', 'archivedOnly', 'rejectedOnly', 'sessionOnly', 'orphanOnly']
  db((connection) => {
    insertRow(connection, memory('project', project.id, tokens[0]), 'active', 'machine')
    for (const [i, status] of ['candidate', 'superseded', 'archived', 'rejected'].entries())
      insertRow(connection, memory('project', project.id, tokens[i + 1]), status)
    insertRow(connection, memory('project', project.id, tokens[5], { tier: 'episodic', category: 'session_summary' }))
    insertRow(connection, memory('project', uuid(), tokens[6]))
  })
  const dest = join(root, 'export.json')
  ok('export', dest, '--all')
  expect(statSync(dest).mode & 0o777).toBe(0o600)
  expect(failed('export', dest, '--all').stderr).toContain('EEXIST')
  const text = readFileSync(dest, 'utf8'), exported = WorkspaceBundle.parse(JSON.parse(text))
  expect({ ...exported, memories: exported.memories.slice().sort((a, b) => a.content.localeCompare(b.content)), exported_at: date })
    .toEqual({ ...bundle, memories: bundle.memories.slice().sort((a, b) => a.content.localeCompare(b.content)) })
  for (const key of [...tokens, path, 'bindings', 'auto_registered', 'source_session_id', 'evidence_json', 'superseded_by', 'supersedes_id', 'machine_id'])
    expect(text).not.toContain(key)
  expect(failed('export').stderr).toContain('--all')
  for (const args of [['--all', '--project', project.id], ['--all', '--cwd', path], ['--all', '--include-machine'], ['--all', '--portable']])
    expect(failed('export', ...args).stderr).toContain('unknown option')
  const missingLinks = structuredClone(bundle)
  Reflect.deleteProperty(missingLinks.projects[0], 'linked_projects')
  for (const wrong of [missingLinks, { ...bundle, bundle_version: 2 }, { export_version: 2 }, { backup_kind: 'full' }, { ...bundle, machine_id: 'private' }])
    expect(failed('import', write(wrong), '--dry-run').stderr).toMatch(/WorkspaceBundle/)
  for (const content of ['api_key=fake-secret-for-testing', '/Users/synthetic/private', 'C:\\Synthetic\\Profiles', `/registered-data/hidden`, path]) {
    const useKnown = content.startsWith('/registered-data')
    if (useKnown) db((connection) => connection.prepare(`INSERT INTO binding_history(binding_id,project_id,canonical_root_path,projection_dir,updated_at)
      VALUES(?,?,?,?,?)`).run(uuid(), project.id, '/registered-data', '.memory', date))
    const sensitive = structuredClone(bundle)
    sensitive.memories[0].content = content
    const rejected = failed('import', write(sensitive), '--dry-run')
    expect(rejected.stderr).toContain(`Non-portable text in ${sensitive.memories[0].id} field content`)
    expect(rejected.stderr).not.toContain(content)
    db((connection) => connection.prepare('UPDATE memories SET content=? WHERE id=?').run(content, bundle.memories[0].id))
    const refused = failed('export', '--all')
    expect(refused.stderr).toContain(`Non-portable text in ${bundle.memories[0].id} field content`)
    expect(refused.stdout + refused.stderr).not.toContain(content)
  }
  const oversized = write(bundle)
  truncateSync(oversized, CLI_BUNDLE_LIMIT + 1)
  expect(failed('import', oversized, '--dry-run').stderr).toContain('16 MiB')
})

test('A58 dry run leaves a missing or empty home untouched, and identical apply is a no-op', () => {
  const bundle = workspace(), file = write(bundle)
  const first = ok('import', file, '--dry-run')
  expect(first).toMatchObject({ canApply: true, dryRun: true, memories: { created: 5 }, membershipsAdded: 1, referencesAdded: 3 })
  expect(existsSync(env.GHOSTMEM_HOME)).toBe(false)
  mkdirSync(env.GHOSTMEM_HOME)
  expect(ok('import', file, '--dry-run').planHash).toBe(first.planHash)
  expect(readdirSync(env.GHOSTMEM_HOME)).toEqual([])
  expect(ok('import', file)).toMatchObject({ committed: true, memories: { created: 5 }, projection: { status: 'synced' } })
  const config = ok<Config>('config', 'show')
  expect(config.projects[0]).toMatchObject({ id: bundle.projects[0].id, bindings: [] })
  expect(ok('doctor')).toMatchObject({ fts5: 'ok', integrity: 'ok', workspace: bundle.workspace })
  const before = rows(), path = cwdFile(), yaml = readFileSync(path, 'utf8'), mtime = statSync(path).mtimeMs
  expect(ok('import', file)).toMatchObject({ committed: false, memories: { unchanged: 5 } })
  expect(rows()).toEqual(before)
  expect(readFileSync(path, 'utf8')).toBe(yaml)
  expect(statSync(path).mtimeMs).toBe(mtime)
  expect(db((connection) => connection.prepare('PRAGMA foreign_key_check').all())).toEqual([])
  expect(config.workspace.id).toBe('default')
  const setVersion = (value: number) => db((connection) => connection.exec('PRAGMA user_version=' + value))
  setVersion(4)
  expect(failed('import', file, '--dry-run').stderr).toContain('unsupported memory schema')
  setVersion(1)
  const other = { ...bundle, workspace: { id: 'another', name: 'Other Workspace' } }
  expect(preview(other)).toMatchObject({ canApply: false, conflicts: [{ code: 'workspace_mismatch', blocking: true }] })
  expect(failed('import', write(other)).stderr).toContain('blocking conflicts')
  expect(importFile(other, '--allow-cross-workspace')).toMatchObject({ workspace: { matches: false, allowed: true }, committed: false })
  expect(ok('config', 'show').workspace).toEqual(bundle.workspace)
})

test('A59 identity matching keeps bindings and local settings, and blocks ambiguous or archived identities', () => {
  const bundle = workspace(), project = bundle.projects[0], cfg = join(root, 'product-repo')
  makeRepo('product-repo', 'ssh://git@example.invalid:22/Team/Product.git')
  const target = ok('link', cfg, '--mode', 'mcp-only', '--description', 'Local existing project')
  expect(target.repo_identity).toBe(project.repo_identity)
  const existing = ok('template', 'create', 'Target template').result
  ok('template', 'attach', existing.id, '--project', target.id)
  const localGroup = ok('group', 'create', 'Local team')
  ok('group', 'add', localGroup.id, '--project', target.id)
  reviseConfig((current) => {
    current.projects[0].auto_registered = true
    current.scopes.allow_global_read = false
    current.scopes.core_approval = 'none'
    current.integration.auto_register = false
    current.hooks.enabled = false
    current.ui.auth = false
    current.extraction.enabled = false
    current.daemon.retention_days = 90
    current.projection.index_max_bytes = 8192
  })
  const before = ok<Config>('config', 'show')
  expect(importFile(bundle)).toMatchObject({ committed: true, membershipsAdded: 1, referencesAdded: 3 })
  const after = ok<Config>('config', 'show')
  expect(after.projects).toEqual([{ ...before.projects[0], groups: [localGroup.id, bundle.groups[0].id], templates: [existing.id, bundle.templates[0].id] }])
  for (const key of ['hooks', 'ui', 'integration', 'extraction', 'daemon', 'projection'] as const) expect(after[key]).toEqual(before[key])
  expect(after.scopes).toEqual({ ...before.scopes, templates: [bundle.templates[0].id] })
  expect(rows().memories.find(({ id }) => id === bundle.memories[3].id)?.scope_id).toBe(target.id)
  expect(importFile(bundle).committed).toBe(false)
  const metadata = blank(structuredClone(bundle))
  metadata.groups[0].description = 'Updated description'
  metadata.templates[0].name = 'Revised standard'
  expect(preview(metadata)).toMatchObject({ groups: { skipped: 1 }, templates: { skipped: 1 }, canApply: true })
  expect(importFile(metadata, '--on-conflict', 'update')).toMatchObject({ groups: { updated: 1 }, templates: { updated: 1 } })
  expect(ok('config', 'show').groups.find(({ id }: { id: string }) => id === metadata.groups[0].id).description).toBe('Updated description')
  const collision = blank(structuredClone(metadata))
  collision.groups = [{ ...collision.groups[0], id: uuid() }]
  collision.projects[0].groups = [collision.groups[0].id]
  expect(preview(collision).conflicts).toContainEqual(expect.objectContaining({ code: 'name_or_slug_collision', blocking: true }))
  const duplicateSlug = blank(structuredClone(metadata))
  duplicateSlug.templates.push({ ...duplicateSlug.templates[0], id: uuid(), name: 'Different name' })
  expect(preview(duplicateSlug).conflicts).toContainEqual(expect.objectContaining({ entity: 'template', code: 'name_or_slug_collision', blocking: true }))
  const byId = blank(structuredClone(metadata))
  byId.projects[0].id = target.id
  expect(preview(byId)).toMatchObject({ canApply: true, projects: { unchanged: 1 } })
  byId.projects[0].repo_identity = 'example.invalid/team/contradiction'
  expect(preview(byId).conflicts).toContainEqual(expect.objectContaining({ code: 'contradictory_repo_identity', blocking: true }))
  const arch = blank(structuredClone(bundle))
  db((connection) => {
    connection.prepare('UPDATE template_identities SET archived_at=? WHERE id=?').run(date, arch.templates[0].id)
    connection.prepare('UPDATE group_identities SET archived_at=? WHERE id=?').run(date, arch.groups[0].id)
    connection.prepare('INSERT INTO project_identities(id,name,created_at,archived_at) VALUES(?,?,?,?)').run(project.id, project.name, date, date)
  })
  expect(preview(arch).conflicts.filter(({ code }: { code: string }) => code === 'archived_identity').map(({ entity }: { entity: string }) => entity).sort())
    .toEqual(['group', 'project', 'template'])
  reviseConfig((current) => current.projects.push({ ...current.projects[0], id: uuid(), name: 'Ambiguous second project', bindings: [] }))
  const ambiguous = blank(structuredClone(metadata))
  ambiguous.projects[0].id = uuid()
  expect(preview(ambiguous).conflicts).toContainEqual(expect.objectContaining({ code: 'ambiguous_repo_identity', blocking: true }))
})

test('A60 memory reconciliation protects lifecycle and review state and maintains FTS', () => {
  const base = workspace(), project = base.projects[0], original = base.memories[3]
  importFile(base)
  const predecessor = memory('project', project.id, 'Earlier local version')
  db((connection) => {
    insertRow(connection, predecessor, 'superseded')
    connection.prepare('UPDATE memories SET supersedes_id=? WHERE id=?').run(predecessor.id, original.id)
  })
  const withMemories = (...memories: PortableMemory[]) => ({ ...base, memories })
  const changed = { ...original, title: 'Updated title', content: 'Synchronized index check', tags: ['updated'], updated_at: '2025-12-02T09:00:00Z' }
  const first = rows()
  expect(importFile(withMemories(changed))).toMatchObject({ committed: false, memories: { skipped: 1 }, conflicts: [{ code: 'memory_payload_changed', blocking: false }] })
  expect(rows()).toEqual(first)
  expect(importFile(withMemories(changed), '--on-conflict', 'update')).toMatchObject({ memories: { updated: 1 }, committed: true })
  const row = rows().memories.find(({ id }) => id === original.id)
  expect(row).toMatchObject({ id: original.id, created_at: date, version: 2, supersedes_id: predecessor.id, content: changed.content })
  expect(Number(rows().revision)).toBe(Number(first.revision) + 1)
  expect(ok('doctor').fts5).toBe('ok')
  expect(ok('search', 'Synchronized', '--project', project.id)[0].id).toBe(changed.id)
  const before = rows()
  expect(importFile(withMemories(changed), '--on-conflict', 'update').committed).toBe(false)
  expect(rows()).toEqual(before)
  const duplicate = { ...changed, id: uuid() }
  expect(importFile(withMemories(duplicate))).toMatchObject({ committed: false, memories: { deduplicated: 1 } })
  expect(importFile(withMemories({ ...duplicate, title: 'Different metadata' }))).toMatchObject({ memories: { skipped: 1 }, conflicts: [{ code: 'duplicate_content_metadata', blocking: false }] })
  const similar = { ...duplicate, content: changed.content.toUpperCase() }
  expect(importFile(withMemories(similar))).toMatchObject({ memories: { created: 1 }, conflicts: [{ code: 'similar_fingerprint', blocking: false }] })
  expect(rows().memories.find(({ id }) => id === original.id)?.content).toBe(changed.content)
  const proposed = memory('project', project.id, 'Pending review fingerprint')
  const rejected = memory('project', project.id, 'Rejected review fingerprint')
  const local = memory('project', project.id, 'Private local memory')
  db((connection) => {
    insertRow(connection, proposed, 'candidate', 'portable', original.id)
    insertRow(connection, local, 'active', 'machine')
    connection.prepare("INSERT INTO rejected_fingerprints VALUES('project',?,'portable','',?,?)")
      .run(project.id, hash(rejected.content.toLowerCase()), date)
  })
  const guarded = importFile(withMemories({ ...changed, content: 'Cannot override pending revision' },
    { ...proposed, id: uuid() }, rejected), '--on-conflict', 'update')
  expect(guarded.committed).toBe(false)
  expect(guarded.conflicts.map(({ code }: { code: string }) => code).sort()).toEqual(['pending_candidate', 'pending_revision', 'rejected_fingerprint'])
  for (const collision of [local, proposed, predecessor, { ...changed, tier: 'episodic' as const }, { ...changed, scope_type: 'global' as const, scope_id: 'global' }]) {
    expect(preview(withMemories(collision))).toMatchObject({ canApply: false, conflicts: [{ code: 'memory_id_collision', blocking: true }] })
  }
  const invalid = [{ ...original, scope_id: uuid() }, { ...original, scope_type: 'group', scope_id: base.groups[0].id, tier: 'episodic' },
    { ...original, scope_type: 'template', scope_id: base.templates[0].id, tier: 'episodic' },
    { ...original, tier: 'episodic', topic: 'Invalid topic' }, { ...original, topic: '../file' },
    { ...original, category: 'session_summary' }, { ...original, category: 'arch' }, { ...original, memory_kind: 'session_summary' },
    { ...original, updated_at: '2020-01-01T00:00:00Z' }, { ...original, content: '界'.repeat(90_000) }, { ...original, tags: ['t'.repeat(129)] }]
  for (const item of invalid) expect(failed('import', write({ ...base, memories: [item] }), '--dry-run').stderr).toContain('Invalid WorkspaceBundle')
})

test('A61 crash recovery blocks inject until publication and refuses external divergence', () => {
  const cwd = makeRepo('crash-repo', 'https://example.invalid/team/product.git')
  const local = ok('link', cwd)
  expect(run(['inject', '--cwd', cwd]).stdout).toContain('GhostMem')
  const bundle = workspace(), file = write(bundle), yaml = readFileSync(cwdFile(), 'utf8')
  const pending = () => db((connection) => connection.prepare("SELECT value FROM meta WHERE key='pending_workspace_import'").get()?.value)
  const crash = () => expect(run(['import', file], { GHOSTMEM_FAULT: 'import-before-rename' }).signal).toBe('SIGKILL')
  crash()
  expect(readFileSync(cwdFile(), 'utf8')).toBe(yaml)
  expect(pending()).toEqual(expect.any(String))
  expect(rows().memories).toHaveLength(bundle.memories.length)
  expect(run(['inject', '--cwd', cwd]).stdout).toBe('')
  const recovered = ok<Config>('config', 'show')
  expect(recovered.projects[0]).toMatchObject({ id: local.id, groups: [bundle.groups[0].id] })
  expect(pending()).toBeUndefined()
  expect(ok('import', file).committed).toBe(false)
  expect(run(['inject', '--cwd', cwd]).stdout).toContain('GhostMem')
  bundle.groups.push({ id: uuid(), name: 'Another scope', slug: 'another', description: '', templates: [] })
  write(bundle)
  const previous = readFileSync(cwdFile(), 'utf8')
  crash()
  const marker = JSON.parse(String(pending()))
  writeFileSync(cwdFile(), `${previous}\n# external edit\n`)
  expect(failed('doctor').stderr).toMatch(/recovery blocked.*diverged/i)
  expect(pending()).toEqual(expect.any(String))
  expect(run(['inject', '--cwd', cwd]).stdout).toBe('')
  writeFileSync(cwdFile(), marker.nextConfigYaml)
  expect(ok('doctor').integrity).toBe('ok')
  expect(pending()).toBeUndefined()
})

test('A62 Web export and import enforce preview hashes, body limits, and session security', async () => {
  const bundle = workspace(), base = await beginUi()
  const send = (path: string, body: unknown, headers: Record<string, string> = {}, stream = false) => {
    const raw = JSON.stringify(body)
    return http(base, path, { method: 'POST', body: raw, stream, headers: { Origin: base.origin, 'Content-Type': 'application/json',
      ...(stream ? {} : { 'Content-Length': String(Buffer.byteLength(raw)) }), ...headers } })
  }
  const path = '/api/import'
  expect((await send(path, {})).status).toBe(401)
  const token = new URLSearchParams(base.hash.slice(1)).get('token')
  const login = await send('/api/auth/bootstrap', { token })
  expect(login.status).toBe(200)
  const proof = { Cookie: login.headers['set-cookie'][0].split(';')[0], 'X-GhostMem-Session': login.body.sessionProof }
  const auth = { ...proof, 'X-GhostMem-CSRF': login.body.csrfToken }
  const get = (path: string) => http(base, path, { headers: proof })
  expect((await get('/api/session')).body.workspace).toEqual(bundle.workspace)
  const initial = await get('/api/overview')
  expect(initial.body.workspace).toEqual(bundle.workspace)
  const data = { bundle, dryRun: true, onConflict: 'skip', expectedConfigHash: initial.body.configHash }
  expect((await send(path, data, proof)).status).toBe(403)
  expect((await send(path, data, { ...auth, Origin: 'http://example.invalid' })).status).toBe(403)
  expect((await send(path, data, { ...auth, Host: 'example.invalid' })).status).toBe(403)
  expect((await send(path, data, { ...auth, 'Content-Type': 'text/plain' })).status).toBe(415)
  const large = { ...data, padding: 'x'.repeat(1024 * 1024) }
  expect((await send(path, large, auth)).status).toBe(413)
  expect((await send(path, large, auth, true)).status).toBe(413)
  expect((await send(path, { ...data, dryRun: false }, auth)).status).toBe(400)
  const first = await send(path, data, auth)
  expect(first.status).toBe(200)
  expect(first.body).toMatchObject({ canApply: true, memories: { created: 5 }, configHash: data.expectedConfigHash })
  const submit = { ...data, dryRun: false, expectedPlanHash: first.body.planHash }
  const other = { ...bundle, workspace: { id: 'other', name: 'Other' } }
  const blocked = await send(path, { ...data, bundle: other }, auth)
  expect(blocked.body).toMatchObject({ canApply: false, conflicts: [{ code: 'workspace_mismatch', blocking: true }] })
  expect((await send(path, { ...submit, bundle: other, expectedPlanHash: blocked.body.planHash }, auth)).status).toBe(409)
  const existing = bundle.memories[0]
  db((connection) => insertRow(connection, existing))
  expect((await send(path, submit, auth)).status).toBe(409)
  const second = await send(path, data, auth)
  expect(second.body.memories.unchanged).toBe(1)
  expect(second.body.planHash).not.toBe(first.body.planHash)
  writeFileSync(cwdFile(), `${readFileSync(cwdFile(), 'utf8')}\n# External comment\n`)
  expect((await send(path, { ...submit, expectedPlanHash: second.body.planHash }, auth)).status).toBe(409)
  data.expectedConfigHash = (await get('/api/config')).body.configHash
  const third = await send(path, data, auth)
  const applied = await send(path, { ...data, dryRun: false, expectedPlanHash: third.body.planHash }, auth)
  expect(applied.status).toBe(200)
  expect(applied.body).toMatchObject({ committed: true, memories: { created: 4 } })
  const downloaded = await get('/api/export?scope=workspace')
  expect(downloaded.headers['content-disposition']).toBe('attachment; filename="ghostmem-workspace-v1.json"')
  expect(WorkspaceBundle.parse(downloaded.body).memories).toHaveLength(5)
  const projectId = bundle.projects[0].id
  expect((await get('/api/export?scope=workspace&mode=include-machine')).status).toBe(400)
  expect((await get(`/api/export?scope=workspace&projectId=${projectId}`)).status).toBe(400)
  for (const mode of ['portable', 'include-machine'])
    expect((await get(`/api/export?projectId=${projectId}&mode=${mode}`)).status).toBe(400)
})

test('A63 two-project portable round-trip preserves stdio MCP and projection isolation', async () => {
  const stages: string[] = []
  await harness.verifyWorkspaceRoundTrip(root, (stage: string) => stages.push(stage))
  expect(stages).toEqual(['portableRoundTrip', 'repositoryBindings', 'stdioMcpIsolation', 'projectionIsolation', 'localPolicyAndExplicitLink'])
})
