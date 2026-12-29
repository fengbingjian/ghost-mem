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
    expect(existsSync(f.prompts()[0].cwd)).toBe(false)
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
  f.save('Tax A', 'A', { locality: 'machine' })
  f.save('Tax B', 'B')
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
    for (const path of ['status', 'runs', 'runs/' + id, 'proposals', 'run', 'runs/' + id + '/cancel', 'runs/' + id + '/ignore-all', 'proposals/' + id + '/resolve', 'proposals/batch-safe']) {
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
    const group = f.group(f.db, 'create', 'Scheduled only', {})
    f.updateConfig(f.db, { maintenance: { scope_mode: 'selected', project_ids: [], group_ids: [group.id] } }, f.snapshot().hash)
    f.save('Old')
    const projectRun = await call('maintenance/run', 'POST', {}, { projectId: f.projectId })
    expect(projectRun.status).toBe(200)
    const storedInput = JSON.parse(String(f.db.prepare('SELECT input_json FROM automation_runs WHERE id=?').get(projectRun.data.id)!.input_json))
    expect(storedInput.scopes).toEqual([{ scope_type: 'project', scope_id: f.projectId }])
    const base = 'maintenance/runs/' + projectRun.data.id
    await vi.waitFor(async () => expect((await call(base, 'GET')).data.status).toBe('awaiting_review'), wait)
    const current = (await call('maintenance/status', 'GET')).data.latest
    expect(current).toMatchObject({ pendingCount: 1, scopes: storedInput.scopes,
      coverage: { summary: expect.stringContaining('本组整理结果'), groupSummaries: [{ scope: storedInput.scopes[0] }] } })
    const query = 'maintenance/proposals?runId=' + current.id + '&kind=stale'
    const [item] = (await call(query, 'GET')).data.proposals
    expect(item).toMatchObject({ displayAction: 'archive', runSummary: current.coverage.summary, source: 'agent' })
    const body = { expectedRunVersion: current.version, expectedPendingCount: 1, expectedPendingDigest: current.pendingDigest }
    expect(current).toMatchObject({ stalePendingCount: 0, pendingDigest: expect.stringMatching(/^[a-f0-9]{64}$/) })
    f.db.prepare("UPDATE memories SET status='archived',version=version+1 WHERE title='Old'").run()
    expect((await call(query, 'GET')).data.proposals).toEqual([])
    expect((await call('maintenance/runs', 'GET')).data.runs[0]).toMatchObject({ stalePendingCount: 1, pendingDigest: current.pendingDigest })
    expect((await call('maintenance/status', 'GET')).data.latest).toMatchObject({ stalePendingCount: 1, pendingDigest: current.pendingDigest })
    expect((await call(base + '/ignore-all', 'POST', {}, { ...body, expectedPendingDigest: '0'.repeat(64) })).status).toBe(409)
    expect((await call(base + '/ignore-all', 'POST', {}, { ...body, expectedRunVersion: 1 })).status).toBe(409)
    expect((await call(base + '/ignore-all', 'POST', {}, body)).data.ignoredCount).toBe(1)
    expect((await call(query, 'GET')).data.proposals).toEqual([])
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM')
      await new Promise(resolve => child.once('close', resolve))
    }
  }
})

test('20-call limit defers a whole group and the next run prioritizes it', async () => {
  const f = await setup()
  for (let i = 0; i < 21; i++) {
    const group = f.group(f.db, 'create', 'Team ' + i, {})
    f.save('Note ' + i, 'Body ' + i, { scope_type: 'group', scope_id: group.id })
  }
  const first = await f.scan()
  const coverage = JSON.parse(String(first.coverage_json))
  expect(coverage).toMatchObject({ calls: 20, processed: 20, remaining: 1, partial: true })
  expect(coverage.groupSummaries[20].status).toBe('budget_deferred')
  const second = await f.scan()
  expect(JSON.parse(String(second.coverage_json)).groupSummaries[0].groupKey).toBe(coverage.groupSummaries[20].groupKey)
  expect(f.prompts()[20].rows[0].ref).toBe('M021')
})

test('local proposals share the 100-operation budget and prevent an excessive model response', async () => {
  const f = await setup()
  f.save('First', 'Duplicate')
  f.save('Second', 'Duplicate')
  f.save('Third', 'Other')
  f.db.prepare("UPDATE memories SET updated_at='2000-' || title").run()
  const ops = Array.from({ length: 100 }, () => ({ action: 'archive', targets: ['M003'], reason: '过期' }))
  writeFileSync(f.log + '.operations', JSON.stringify(ops))
  expect(await f.scan()).toMatchObject({ status: 'failed', error_code: 'invalid_output' })
  expect(f.proposals()).toEqual([])
  expect(f.prompts()[0].prompt).toContain('最多 99 个操作')
})

test('a snapshot_ready checkpoint can be rebuilt only while frozen versions still match', async () => {
  const f = await setup()
  const saved = f.save('Tax A')
  const run = await f.scan()
  const checkpoint = JSON.parse(String(run.checkpoint_json))
  const reset = () => {
    f.db.prepare('DELETE FROM maintenance_proposals WHERE run_id=?').run(run.id)
    f.db.prepare(`UPDATE automation_runs SET status='running',lease_owner='previous',lease_until='2000-01-01',checkpoint_json=? WHERE id=?`)
      .run(JSON.stringify({ groups: checkpoint.groups, preprocessed: true, batch: { number: 1, status: 'snapshot_ready' } }), run.id)
  }
  reset()
  await f.execute()
  expect(f.detail(String(run.id)).status).toBe('awaiting_review')
  expect(f.prompts()).toHaveLength(2)
  reset()
  f.db.prepare('UPDATE memories SET version=version+1 WHERE id=?').run(saved.id)
  await f.execute()
  expect(f.detail(String(run.id))).toMatchObject({ status: 'failed', error_code: 'invalid_target' })
  expect(f.prompts()).toHaveLength(2)
})

test('local duplicate budget resumes after the last keeper, then finishes semantic exploration', async () => {
  const f = await setup()
  const order = f.db.prepare('UPDATE memories SET updated_at=? WHERE id=?')
  for (let index = 0; index < 204; index++) {
    const row = f.save('Note ' + index, 'Group ' + Math.floor(index / 2))
    order.run(new Date(index * 1000).toISOString(), row.id)
  }
  const first = await f.scan()
  const report = JSON.parse(String(first.coverage_json))
  expect(report).toMatchObject({ proposals: 100, localDeferred: 2, calls: 0, partial: true })
  const cursor = f.db.prepare('SELECT * FROM maintenance_cursors').get()!
  expect(cursor).toMatchObject({ scope_id: f.projectId, after_id: f.proposals()[99].target_ids[0], after_updated_at: new Date(198000).toISOString() })
  expect(report.localCursors[0]).toMatchObject({ ...cursor, localDeferred: 2 })
  const summary = f.api('runs/' + first.id) as { pendingDigest: string }
  f.api('runs/' + first.id + '/ignore-all', { expectedRunVersion: first.version, expectedPendingCount: 100, expectedPendingDigest: summary.pendingDigest })
  const next = await f.scan()
  expect(JSON.parse(String(next.coverage_json))).toMatchObject({ proposals: 2, calls: 1, localDeferred: 0, partial: false })
  expect(f.proposals().map(item => item.refs)).toEqual([['M201','M202'],['M203','M204']])
  expect(f.prompts()[0].rows).toHaveLength(102)
  expect(f.db.prepare('SELECT * FROM maintenance_cursors').all()).toEqual([])
})

test('exact 100 local duplicates advance to semantic exploration and multi-scope rotation avoids starving later scopes', async () => {
  const f = await setup()
  const order = f.db.prepare('UPDATE memories SET updated_at=? WHERE id=?')
  for (let index = 0; index < 200; index++) {
    const row = f.save('Global dup ' + index, 'Global exact ' + Math.floor(index / 2), { scope_type: 'global', scope_id: 'global' })
    order.run(new Date(index * 1000).toISOString(), row.id)
  }
  const uniqueGlobal = f.save('Unique global', 'Distinct global decision', { scope_type: 'global', scope_id: 'global' })
  order.run(new Date(250_000).toISOString(), uniqueGlobal.id)
  const p1 = f.save('Proj A', 'Project exact body')
  const p2 = f.save('Proj B', 'Project exact body')
  const p3 = f.save('Proj semantic', 'Distinct project decision')
  order.run(new Date(260_000).toISOString(), p1.id)
  order.run(new Date(261_000).toISOString(), p2.id)
  order.run(new Date(262_000).toISOString(), p3.id)

  const r1 = await f.scan()
  expect(JSON.parse(String(r1.coverage_json))).toMatchObject({ proposals: 100, localDeferred: 1, calls: 0, partial: true })
  const d1 = f.api('runs/' + r1.id) as { pendingDigest: string }
  f.api('runs/' + r1.id + '/ignore-all', { expectedRunVersion: r1.version, expectedPendingCount: 100, expectedPendingDigest: d1.pendingDigest })

  const r2 = await f.scan()
  const c2 = JSON.parse(String(r2.coverage_json))
  expect(c2).toMatchObject({ proposals: 1, localDeferred: 0, calls: 2, partial: false })
  expect(f.prompts()).toHaveLength(2)
  expect(f.db.prepare('SELECT * FROM maintenance_cursors').all()).toEqual([])
})
