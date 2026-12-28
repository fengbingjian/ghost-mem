import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { afterEach, expect, test, vi } from 'vitest'
import { hash, uuid } from '../src/util.js'

const cli = resolve('dist/cli.js')
let root: string
let close: (() => void) | undefined
afterEach(() => {
  close?.()
  close = undefined
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

async function setup(nestedState = false) {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ghostmem-import-')))
  const project = join(root, 'repo'), log = join(root, 'prompt.log')
  const home = join(nestedState ? project : root, 'state')
  mkdirSync(project)
  const env = { HOME: root, GHOSTMEM_HOME: home, GHOSTMEM_MACHINE_ID: 'one', NODE_ENV: 'test',
    PATH: dirname(process.execPath) + ':/usr/bin:/bin', GHOSTMEM_AGENT_BIN_PI: resolve('test/fixtures/import-agent.mjs'), TMPDIR: root }
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
  vi.resetModules()
  const { bootstrap, openDB } = await import('../src/db.js')
  const { linkDetailed, updateConfig } = await import('../src/projects.js')
  const { snapshot } = await import('../src/config.js')
  const { createSession, queueScan, detail, cancel } = await import('../src/import/sessions.js')
  const { upload, cleanup, expireStaging, openFolder } = await import('../src/import/staging.js')
  const { editProposal, apply } = await import('../src/import/review.js')
  const { work } = await import('../src/automation/executor.js')
  bootstrap()
  const db = openDB()
  close = () => db.close()
  linkDetailed(db, project, {})
  const projectId = snapshot().config.projects[0].id
  const target = { scope_type: 'project', scope_id: projectId, locality: 'portable' }
  const create = (directory?: string) => createSession(db, { target, sourceKind: directory === undefined ? 'staging' : 'directory', directory }, [project])
  const scan = async (id: string) => {
    await queueScan(db, id, { expectedVersion: detail(db, id).version }, [project])
    await work(true, new AbortController().signal)
    return detail(db, id)
  }
  const prompts = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  return { db, home, project, projectId, log, target, create, scan, prompts, detail, upload, cleanup, expireStaging, openFolder,
    editProposal, apply, work, cancel, queueScan, snapshot, updateConfig, env }
}

test('a directory scan excludes nested GhostMem state but the owning staging session can read its upload', async () => {
  const f = await setup(true)
  const upload = f.create()
  f.upload(f.db, upload.id, 'text', { text: 'private staging document' })
  writeFileSync(join(f.home, 'private.md'), 'private state')
  writeFileSync(join(f.project, 'README.md'), 'public document')
  const row = await f.scan(f.create(f.project).id)
  expect(row.coverage.skipped).toContainEqual({ path: 'state', reason: 'ghostmem_state_dir' })
  expect(row.manifest.filter((entry: { path: string }) => entry.path.startsWith('state/'))).toEqual([])
  expect(f.prompts().flatMap(prompt => prompt.docs)).toEqual(['public document'])
  await f.scan(upload.id)
  expect(f.prompts()[1].docs).toEqual(['private staging document'])
})

test('directory filtering, redaction, duplicate detection, review CAS, atomic apply and projection', async () => {
  const f = await setup()
  const text = '# Build\npassword=example-sensitive-value\n# Test\nRun checks'
  for (const name of ['README', 'copy.md', '.env.md', 'secret.txt', 'token.md', 'id_rsa.txt', 'x.pem', 'x.key', 'foo.js'])
    writeFileSync(join(f.project, name), text)
  for (const name of ['.hidden', 'node_modules', 'dist']) {
    mkdirSync(join(f.project, name))
    writeFileSync(join(f.project, name, 'README.md'), 'excluded')
  }
  writeFileSync(join(f.project, 'binary.md'), Buffer.from([1, 0, 1]))
  symlinkSync(join(root, 'outside.md'), join(f.project, 'link.md'))
  writeFileSync(join(root, 'outside.md'), 'outside')
  const { id } = f.create(f.project)
  const row = await f.scan(id)
  expect(row.status).toBe('review')
  expect(row.coverage.skipped.map((entry: {reason: string}) => entry.reason)).toEqual(expect.arrayContaining(['symlink','binary','duplicate','excluded','unsupported']))
  expect(f.prompts()[0].docs).toEqual(['# Build\npassword=[REDACTED]', '# Test\nRun checks'])
  const item = row.proposals[0]
  const edit = { expectedSessionVersion: row.version, expectedVersion: item.version, title: 'Reviewed title', locality: 'machine' }
  const updated = f.editProposal(f.db, id, String(item.id), edit)
  expect(() => f.editProposal(f.db, id, String(item.id), edit)).toThrow(/changed/)
  const proposals = [{ id: item.id, expectedVersion: updated.proposals[0].version }]
  const body = { expectedSessionVersion: updated.version, proposals }
  expect(() => f.apply(f.db, id, { ...body, proposals: [...proposals, { id: uuid(), expectedVersion: 1 }] })).toThrow(/changed/)
  expect(f.db.prepare("SELECT * FROM memories WHERE title='Reviewed title'").get()).toBeUndefined()
  const applied = f.apply(f.db, id, body)
  expect(applied.projectionConflicts).toEqual([])
  expect(applied.session.proposals[0].memory_id).toBe(applied.memoryIds[0])
  expect(f.db.prepare('SELECT * FROM memories WHERE id=?').get(applied.memoryIds[0])).toMatchObject({ approved_by: 'human', source: 'manual', machine_id: 'one' })
  expect(readFileSync(join(f.project, '.memory/index.md'), 'utf8')).toContain('Reviewed title')
  expect(() => f.apply(f.db, id, body)).toThrow(/changed/)
  expect((await f.scan(id)).proposals[0].similarity[0].id).toBe(applied.memoryIds[0])
  vi.stubEnv('GHOSTMEM_MACHINE_ID', 'two')
  expect(() => f.detail(f.db, id)).toThrow(/not found/)
  expect((await f.scan(f.create(f.project).id)).proposals[0].similarity).toEqual([])
})

test('staging boundaries, Finder, upload checksums, paste, rescan, cleanup and expiry', async () => {
  const f = await setup()
  for (const path of ['/', f.home, root, f.project + '/bad\0path']) expect(() => f.create(path)).toThrow()
  symlinkSync(root, join(f.project, 'escape'))
  expect(() => f.create(join(f.project, 'escape'))).toThrow()
  const { id, source_root: path } = f.create()
  expect(statSync(path).mode & 0o777).toBe(0o700)
  expect(await f.openFolder(f.detail(f.db, id))).toMatchObject({ intercepted: true, path })
  writeFileSync(join(path, 'finder.md'), 'Finder document')
  const bytes = Buffer.alloc(512 * 1024 + 1, 97)
  const request = { name: 'readme.txt', size: bytes.length, sha256: hash(bytes) }
  expect(() => f.upload(f.db, id, 'files', { ...request, name: '../bad' })).toThrow()
  expect(() => f.upload(f.db, id, 'files', { ...request, size: 5 * 1024 * 1024 + 1 })).toThrow()
  const { fileId, name } = f.upload(f.db, id, 'files', request) as { fileId: string; name: string }
  const chunk = (offset: number, data: Buffer) => f.upload(f.db, id, 'chunks', { fileId, offset, sha256: hash(data), data: data.toString('base64') })
  expect(() => chunk(0, bytes)).toThrow()
  expect(() => chunk(1, bytes.subarray(0, 1))).toThrow()
  chunk(0, bytes.subarray(0, -1))
  expect(existsSync(join(path, name))).toBe(false)
  expect(() => chunk(bytes.length - 1, Buffer.from('b'))).toThrow(/SHA-256/)
  chunk(bytes.length - 1, bytes.subarray(-1))
  expect(hash(readFileSync(join(path, name)))).toBe(hash(bytes))
  expect(f.upload(f.db, id, 'text', { text: 'Pasted' })).toEqual({ name: 'paste-1.md' })
  const first = await f.scan(id)
  expect([...first.coverage.processed, ...first.coverage.unprocessed].map((item: { path: string }) => item.path))
    .toEqual(expect.arrayContaining(['finder.md', name, 'paste-1.md']))
  expect(first.coverage.unprocessed.length).toBeGreaterThan(0)
  const second = await f.scan(id)
  expect(second.run_id).not.toBe(first.run_id)
  expect(f.db.prepare('SELECT status FROM import_proposals WHERE run_id=?').get(first.run_id)?.status).toBe('superseded')
  symlinkSync(f.project, join(path, 'escape'))
  f.cleanup(f.db, id)
  expect(existsSync(path)).toBe(false)
  expect(existsSync(f.project)).toBe(true)
  const expired = f.create()
  f.db.prepare("UPDATE import_sessions SET expires_at='2000-01-01' WHERE id=?").run(expired.id)
  f.expireStaging(f.db)
  expect(existsSync(expired.source_root)).toBe(false)
  const replaced = f.create()
  renameSync(replaced.source_root, replaced.source_root + '.old')
  symlinkSync(f.project, replaced.source_root)
  expect(() => f.cleanup(f.db, replaced.id)).toThrow(/Unsafe/)
  await expect(f.openFolder(f.detail(f.db, replaced.id))).rejects.toThrow(/Unsafe/)
})

test('staging caps count reservations and Finder files, and reject malformed chunks', async () => {
  const f = await setup()
  const { id, source_root } = f.create()
  const file = { name: 'notes.md', size: 5 * 1024 * 1024, sha256: hash('fixture') }
  const { fileId } = f.upload(f.db, id, 'files', file) as { fileId: string }
  const chunk = { fileId, offset: 0, data: Buffer.from('notes').toString('base64'), sha256: hash('wrong') }
  expect(() => f.upload(f.db, id, 'chunks', chunk)).toThrow(/SHA-256/)
  for (let i = 0; i < 3; i++) f.upload(f.db, id, 'files', file)
  expect(() => f.upload(f.db, id, 'text', { text: 'x' })).toThrow(/limit/)
  await expect(f.scan(id)).rejects.toThrow(/Incomplete/)
  f.cleanup(f.db, id)
  expect(existsSync(source_root)).toBe(false)
  const next = f.create()
  for (let i = 0; i < 200; i++) writeFileSync(join(next.source_root, i + '.md'), 'note')
  expect(() => f.upload(f.db, next.id, 'files', file)).toThrow(/limit/)
  writeFileSync(join(next.source_root, 'extra.md'), 'note')
  await expect(f.scan(next.id)).rejects.toThrow(/limit/)
})

test('default directory, proposal budget and bounded calls', async () => {
  const f = await setup()
  const docs = join(root, 'docs')
  mkdirSync(docs)
  f.updateConfig(f.db, { imports: { default_directory: docs } }, f.snapshot().hash)
  writeFileSync(join(docs, 'guide.md'), '# heading\n' + 'a'.repeat(600000))
  writeFileSync(f.log + '.count', '8')
  const row = await f.scan(f.create(docs).id)
  expect(row.progress).toMatchObject({ calls: 15, proposals: 120, processed: 120 })
  expect(row.coverage.unprocessed[0].chunks).toBeGreaterThan(0)
  for (const { docs } of f.prompts()) {
    expect(docs.length).toBeLessThanOrEqual(8)
    expect(docs.join('').length).toBeLessThanOrEqual(32000)
  }
  writeFileSync(f.log + '.count', '1')
  const limited = await f.scan(row.id)
  expect(limited.progress).toMatchObject({ calls: 16, proposals: 16, processed: 128 })
  expect(limited.coverage.unprocessed[0].chunks).toBe(limited.progress.total - 128)
})

test('executor fencing rejects late results, resumes from a durable checkpoint and cooperatively cancels', async () => {
  const f = await setup()
  writeFileSync(join(f.project, 'guide.md'), 'x'.repeat(40000))
  const { id, run_id } = f.create(f.project)
  writeFileSync(f.log + '.pause-second', '')
  await f.queueScan(f.db, id, { expectedVersion: 1 }, [f.project])
  const controller = new AbortController()
  const first = f.work(true, controller.signal)
  await vi.waitFor(() => expect(f.prompts()).toHaveLength(2), { timeout: 5000, interval: 10 })
  const checkpoint = () => JSON.parse(String(f.db.prepare('SELECT checkpoint_json FROM automation_runs WHERE id=?').get(run_id)!.checkpoint_json))
  expect(checkpoint()).toMatchObject({ calls: 2, processed: 8, batch: { number: 2, status: 'dispatched' } })
  f.db.prepare('UPDATE automation_runs SET lease_generation=lease_generation+1 WHERE id=?').run(run_id)
  await first
  expect(f.detail(f.db, id).proposals.length).toBe(1)
  f.db.prepare("UPDATE automation_runs SET lease_until='2000-01-01' WHERE id=?").run(run_id)
  await f.work(true, controller.signal)
  expect(checkpoint()).toMatchObject({ calls: 2, batch: { number: 2, status: 'interrupted' } })
  expect(f.detail(f.db, id)).toMatchObject({ status: 'failed', coverage: { interrupted: 2 } })
  expect(f.detail(f.db, id).proposals).toHaveLength(1)
  expect(f.prompts().map(item => item.docs.length)).toEqual([8, 3])
  writeFileSync(f.log + '.pause', '')
  await f.queueScan(f.db, id, { expectedVersion: f.detail(f.db, id).version }, [f.project])
  const running = f.work(true, controller.signal)
  await vi.waitFor(() => expect(f.prompts().length).toBe(3), { timeout: 5000 })
  await f.work(true, controller.signal)
  f.cancel(f.db, id)
  await running
  expect(f.detail(f.db, id).status).toBe('canceled')
  expect(f.detail(f.db, id).proposals).toHaveLength(0)
  expect(() => process.kill(f.prompts()[2].pid, 0)).toThrow()
})

test('losing the executor lease terminates the child before any proposal can be committed', async () => {
  const f = await setup()
  const { id } = f.create()
  f.upload(f.db, id, 'text', { text: 'Lease test' })
  writeFileSync(f.log + '.pause', '')
  await f.queueScan(f.db, id, { expectedVersion: 2 }, [f.project])
  const running = f.work(true, new AbortController().signal)
  await vi.waitFor(() => expect(existsSync(f.log)).toBe(true), { timeout: 5000 })
  f.db.prepare("DELETE FROM meta WHERE key='automation-executor'").run()
  await running
  expect(f.detail(f.db, id).proposals).toHaveLength(0)
  expect(() => process.kill(f.prompts()[0].pid, 0)).toThrow()
})

test('daemon worker executes a queued import while the daemon lease stays live', async () => {
  const f = await setup()
  const { id } = f.create()
  f.upload(f.db, id, 'text', { text: 'Daemon import' })
  const run = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], { env: f.env, cwd: root, encoding: 'utf8' })
  run('daemon', 'start')
  try {
    await f.queueScan(f.db, id, { expectedVersion: 2 }, [f.project])
    await vi.waitFor(() => expect(f.detail(f.db, id).status).toBe('review'), { timeout: 8000 })
    expect(JSON.parse(run('daemon', 'status')).running).toBe(true)
  } finally {
    run('daemon', 'stop')
    for (let i = 0; i < 100 && existsSync(join(f.home, 'daemon.pid')); i++) await wait(50)
  }
})
