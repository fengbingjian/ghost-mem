import { spawn } from 'node:child_process'
import { existsSync, unlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test, vi } from 'vitest'
import { uuid } from '../src/util.js'
import { setup } from './fixtures/maintenance.js'

const wait = { timeout: 10000, interval: 50 }

test('configuration changes reset due time and scheduled and manual requests atomically share one run', async () => {
  const f = await setup()
  const configure = (interval_hours: number) => f.updateConfig(f.db, { maintenance: { enabled: true, interval_hours } }, f.snapshot().hash)
  configure(24)
  expect(f.tick(false)).toBeUndefined()
  const schedule = () => f.db.prepare('SELECT * FROM automation_schedule').get()!
  const previous = schedule()
  configure(168)
  expect(f.tick(false)).toBeUndefined()
  expect(schedule().config_hash).not.toBe(previous.config_hash)
  expect(String(schedule().next_due_at) > String(previous.next_due_at)).toBe(true)
  f.db.exec("UPDATE automation_schedule SET next_due_at='2000-01-01'")
  const id = f.tick(false)
  expect(f.tick()).toBe(id)
  expect(f.tick(false)).toBeUndefined()
  expect(f.detail(id).trigger).toBe('scheduled')
  expect(schedule().last_run_id).toBe(id)
  expect(f.db.prepare('SELECT count(*) AS count FROM automation_runs').get()!.count).toBe(1)
  await f.execute()
  expect(f.detail(id).status).toBe('succeeded')
  expect(f.tick(false)).toBeUndefined()
  const queued = f.tick()
  f.api('runs/' + queued + '/cancel', {})
  expect(f.detail(queued).status).toBe('canceled')
  await f.execute()
  expect(f.detail(queued).lease_generation).toBe(0)
})

test('daemon queues once, renews its lease while the CLI blocks, and cancellation kills the child', async () => {
  const f = await setup()
  f.save('Tax A')
  f.updateConfig(f.db, { maintenance: { enabled: true, interval_hours: 1 } }, f.snapshot().hash)
  f.tick(false)
  f.db.exec("UPDATE automation_schedule SET next_due_at='2000-01-01'")
  writeFileSync(f.log + '.pause', '')
  f.run('daemon', 'start')
  try {
    await vi.waitFor(() => expect(existsSync(f.log)).toBe(true), wait)
    const id = f.tick()
    const lease = () => {
      const db = new DatabaseSync(join(f.home, 'coordination.db'), { readOnly: true })
      try { return Number(db.prepare('SELECT lease_until FROM daemon_leases').get()!.lease_until) } finally { db.close() }
    }
    const first = lease()
    await vi.waitFor(() => expect(lease()).toBeGreaterThan(first), wait)
    expect(f.detail(id).trigger).toBe('scheduled')
    await f.execute()
    expect(f.prompts()).toHaveLength(1)
    expect(f.detail(id).lease_generation).toBe(1)
    f.api('runs/' + id + '/cancel', {})
    await vi.waitFor(() => expect(f.detail(id).status).toBe('canceled'), wait)
    expect(() => process.kill(f.prompts()[0].pid, 0)).toThrow()
    expect(f.proposals()).toEqual([])
  } finally {
    f.run('daemon','stop')
    await vi.waitFor(() => expect(existsSync(join(f.home, 'daemon.pid'))).toBe(false), wait)
  }
})

test('a due schedule under a memory write lock does not delay daemon lease renewals', async () => {
  const f = await setup()
  f.updateConfig(f.db, { maintenance: { enabled: true, interval_hours: 1 } }, f.snapshot().hash)
  f.tick(false)
  f.run('daemon', 'start')
  const coordination = new DatabaseSync(join(f.home, 'coordination.db'), { readOnly: true })
  const lease = () => Number(coordination.prepare('SELECT lease_until FROM daemon_leases').get()!.lease_until)
  try {
    const initial = lease()
    await vi.waitFor(() => expect(lease()).toBeGreaterThan(initial), wait)
    f.db.exec('BEGIN IMMEDIATE')
    f.db.exec("UPDATE automation_schedule SET next_due_at='2000-01-01'")
    f.db.exec('COMMIT')
    f.db.exec('BEGIN IMMEDIATE')
    // Hold the lock across a full projection poll, checking each renewal separately.
    const deadline = Date.now() + 5500
    while (Date.now() < deadline) {
      const previous = lease()
      await vi.waitFor(() => expect(lease()).toBeGreaterThan(previous), { timeout: 1200, interval: 40 })
    }
    f.db.exec('ROLLBACK')
    await vi.waitFor(() => expect(f.db.prepare('SELECT trigger FROM automation_runs').get()?.trigger).toBe('scheduled'), wait)
  } finally {
    if (f.db.isTransaction) f.db.exec('ROLLBACK')
    coordination.close()
    f.run('daemon', 'stop')
    await vi.waitFor(() => expect(existsSync(join(f.home, 'daemon.pid'))).toBe(false), wait)
  }
})

test('a late generation cannot commit and a replacement executor never replays the dispatched batch', async () => {
  const f = await setup()
  const first = f.save('Tax A')
  f.db.prepare("UPDATE memories SET updated_at='2000-01-01' WHERE id=?").run(first.id)
  f.save('Tax B', 'B', { locality: 'machine' })
  const id = f.tick()
  writeFileSync(f.log + '.pause-second', '')
  const task = f.execute()
  try {
    await vi.waitFor(() => expect(JSON.parse(String(f.detail(id).progress_json)).processed).toBe(1), wait)
    await vi.waitFor(() => expect(f.prompts()).toHaveLength(2), wait)
    expect(JSON.parse(String(f.detail(id).checkpoint_json))).toMatchObject({ calls: 2, batch: { number: 2, status: 'dispatched' } })
    f.db.prepare("UPDATE automation_runs SET lease_generation=lease_generation+1, lease_until='2000-01-01' WHERE id=?").run(id)
    await task
    expect(f.db.prepare('SELECT count(*) AS count FROM maintenance_proposals').get()!.count).toBe(1)
    unlinkSync(f.log + '.pause-second')
    await f.execute()
    expect(f.detail(id).lease_generation).toBe(3)
    expect(f.detail(id).status).toBe('failed')
    expect(JSON.parse(String(f.detail(id).coverage_json))).toMatchObject({ calls: 2, processed: 1, interrupted: 2 })
    expect(f.proposals()).toHaveLength(0)
    expect(f.prompts().map(prompt => prompt.rows[0].title)).toEqual(['Tax A','Tax B'])
  } finally { await task }
})

test('all maintenance API routes inherit authenticated session, Host, Origin, CSRF and JSON limits', async () => {
  const f = await setup()
  const child = spawn(process.execPath, [f.cli, 'ui', '--port', '0', '--no-open'], { cwd: f.root, env: f.env, stdio: ['ignore','pipe','pipe'] })
  try {
    const url = await new Promise<URL>((resolve, reject) => {
      child.once('exit', reject)
      child.stdout!.on('data', data => {
        const link = String(data).match(/http:\/\/127\.0\.0\.1:\d+\/#token=\S+/)
        if (link) resolve(new URL(link[0]))
      })
    })
    const headers: Record<string,string> = { Origin: url.origin, 'Content-Type': 'application/json' }
    const call = (path: string, method: string, override: Record<string,string> = {}, body: unknown = {}) =>
      new Promise<{ status: number; data: any; cookie: string }>((resolve, reject) => {
        const req = request(new URL('/api/' + path, url), { method, headers: { ...headers, ...override } }, res => {
          let text = ''
          res.setEncoding('utf8')
          res.on('data', chunk => { text += chunk })
          res.on('end', () => resolve({ status: res.statusCode!, data: JSON.parse(text), cookie: res.headers['set-cookie']?.[0].split(';')[0] ?? '' }))
        })
        req.on('error', reject)
        req.end(method === 'POST' ? JSON.stringify(body) : undefined)
      })
    const auth = await call('auth/bootstrap', 'POST', {}, { token: url.hash.slice(7) })
    headers.Cookie = auth.cookie
    headers['X-GhostMem-Session'] = auth.data.sessionProof
    headers['X-GhostMem-CSRF'] = auth.data.csrfToken
    const id = uuid()
    for (const path of ['status', 'runs', 'runs/' + id, 'proposals', 'run', 'runs/' + id + '/cancel', 'proposals/' + id + '/resolve', 'proposals/batch-safe']) {
      const method = ['status','runs','runs/' + id,'proposals'].includes(path) ? 'GET' : 'POST'
      const endpoint = 'maintenance/' + path
      for (const [override, status] of [[{ Cookie: '' },401],[{ 'X-GhostMem-Session': '' },401],[{ Host: 'invalid.example' },403],[{ Origin: 'https://invalid.example' },403]] as const)
        expect((await call(endpoint, method, override)).status).toBe(status)
      if (method === 'POST') {
        expect((await call(endpoint, method, { 'X-GhostMem-CSRF': '' })).status).toBe(403)
        expect((await call(endpoint, method, { 'Content-Type': 'text/plain' })).status).toBe(415)
        expect((await call(endpoint, method, {}, { text: 'x'.repeat(1024 * 1024) })).status).toBe(413)
      }
    }
    f.save('Tax A')
    const started = await call('maintenance/run', 'POST')
    expect(started.status).toBe(200)
    await vi.waitFor(async () => expect((await call('maintenance/runs/' + started.data.id, 'GET')).data.status).toBe('awaiting_review'), wait)
    const items = (await call('maintenance/proposals', 'GET')).data.proposals
    expect(items).toHaveLength(1)
    expect((await call('maintenance/proposals/batch-safe', 'POST', {}, { proposals: [{ id: items[0].id, expectedVersion: 1 }] })).status).toBe(200)
    expect((await call('maintenance/run', 'POST', {}, { projectId: uuid() })).status).toBe(400)
    const projectRun = await call('maintenance/run', 'POST', {}, { projectId: f.projectId })
    expect(projectRun.status).toBe(200)
    const storedInput = JSON.parse(String(f.db.prepare('SELECT input_json FROM automation_runs WHERE id=?').get(projectRun.data.id)!.input_json))
    expect(storedInput.scopes).toEqual([{ scope_type: 'project', scope_id: f.projectId }])
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM')
      await new Promise(resolve => child.once('close', resolve))
    }
  }
})
