import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, utimesSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect, test, vi } from 'vitest'
import { setup } from './fixtures/maintenance.js'
import { uuid } from '../src/util.js'
import { supportsMode } from '../src/agent/adapters.js'

const provider = supportsMode('pi', 'advisory-readonly') ? 'pi' : 'claude'

async function fixture(auth = false) {
  const f = await setup()
  for (const title of ['Tax A', 'Tax B', 'Tax C', 'Tax D', 'Tax E', 'Tax F', 'Tax G', 'Revise', 'Left', 'Right'])
    f.save(title, title === 'Left' ? 'port 3000' : title)
  const run = await f.scan()
  const items = f.proposals()
  const tax = items.filter(item => item.kind === 'taxonomy')
  const bindingId = f.snapshot().config.projects[0].bindings[0].id
  const file = join(f.project, 'code.ts')
  writeFileSync(file, 'const token=secret\nsecond\n')
  const log = join(f.root, 'advisory.log')
  vi.stubEnv('GHOSTMEM_AGENT_BIN_' + provider.toUpperCase(), resolve('test/fixtures/advisory-agent.mjs'))
  const settings = join(f.root, provider, 'settings.json')
  vi.stubEnv(provider === 'pi' ? 'PI_CODING_AGENT_DIR' : 'CLAUDE_CONFIG_DIR', join(f.root, provider))
  vi.stubEnv('ANTHROPIC_MODEL', undefined)
  mkdirSync(join(f.root, provider))
  const setModel = (name: string) => writeFileSync(settings, JSON.stringify(provider === 'pi'
    ? { defaultProvider: 'fixture', defaultModel: name } : { model: 'fixture/' + name }))
  setModel('default')
  const { startUi } = await import('../src/ui.js')
  const ui = await startUi({ port: 0, auth, open: false, allowRoots: [f.project] })
  const base = '/api/maintenance/'
  const headers: Record<string, string> = { origin: ui.url, 'content-type': 'application/json' }
  if (!auth) headers['x-ghostmem-csrf'] = (await (await fetch(ui.url + '/api/auth/session')).json()).csrf
  async function send(path: string, input?: unknown, status = 200, overrides: Record<string, string> = {}) {
    const res = await fetch(ui.url + base + path, { method: input === undefined ? 'GET' : 'POST', headers: { ...headers, ...overrides },
      body: typeof input === 'string' ? input : JSON.stringify(input) })
    const json = await res.json()
    expect(res.status, JSON.stringify(json)).toBe(status)
    return json
  }
  const api = (id: string, action = '', input?: unknown, status = 200) => send(`proposals/${id}/advisory${action}`, input, status)
  const start = (id: string, requestId = randomUUID()) => ({ bindingId, expectedVersion: 1, expectedConfigHash: f.snapshot().hash, requestId })
  const selection = (expectedTurn: number) => ({ bindingId, sessionGeneration: 1, expectedTurn })
  const wait = async (id: string, status = 'completed') => vi.waitFor(async () => {
    const data = await api(id)
    expect(data.job?.status).toBe(status)
    return data
  }, { timeout: 6000, interval: 40 })
  const sessions = join(f.home, 'agent-sessions', 'advisory')
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  return { ...f, settings, setModel, run, items, tax, bindingId, file, log, sessions, ui, headers, api, send, start, selection, wait, calls }
}

test('shared native session, isolated proposal history, safe prefill and zero SQLite writes', async () => {
  const f = await fixture()
  try {
    const [a, b] = f.tax
    const before = await f.send('runs/' + f.run.id)
    const changes = f.db.prepare('SELECT total_changes() AS count').get()
    const dataVersion = f.db.prepare('PRAGMA data_version').get()
    const options = await f.api(a.id, '/options')
    expect(options).toMatchObject({ provider, available: true, bindings: [{ bindingId: f.bindingId, session: { turns: 0 } }] })
    const start = f.start(a.id)
    const job = await f.api(a.id, '/start', start, 202)
    expect((await f.api(a.id, '/start', start, 202)).jobId).toBe(job.jobId)
    const first = await f.wait(a.id)
    expect(first).toMatchObject({ turns: 1, canPrefill: true, canFollowUp: true, stale: false })
    expect(first.latest.report.findings[0]).toMatchObject({ snippet: 'const token=[REDACTED]', verification: 'verified' })
    expect(JSON.stringify(first)).not.toContain('secret')
    await f.api(b.id, '/start', f.start(b.id), 202)
    await f.wait(b.id)
    await f.api(a.id, '/follow-up', { ...f.start(a.id), ...f.selection(2), question: 'Check token=secret' }, 202)
    const third = await f.wait(a.id)
    expect(third.history.map((turn: { turn: number }) => turn.turn)).toEqual([1, 3])
    expect((await f.api(b.id)).history).toHaveLength(1)
    expect((await f.api(a.id, `?bindingId=${f.bindingId}&jobId=${job.jobId}`)).job.jobId).toBe(job.jobId)
    const calls = f.calls()
    expect(calls.map(call => call.previous)).toEqual([0, 1, 2])
    expect(new Set(calls.map(call => call.id)).size).toBe(1)
    expect(calls[0].prompt).toContain('Tax A')
    expect(calls[1].prompt).toContain('Tax B')
    expect(calls[2].prompt).not.toContain('Tax A')
    expect(calls[2].prompt).toContain('token=[REDACTED]')
    expect(calls[0].prompt).not.toContain(a.target_ids[0])
    const dir = join(f.sessions, readdirSync(f.sessions)[0])
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(join(dir, 'manifest.json')).mode & 0o777).toBe(0o600)
    expect(readdirSync(join(dir, 'proposals')).sort()).toEqual([a.id + '.json', b.id + '.json'].sort())
    expect(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))).toMatchObject({ turns: 3, nativeState: 'ready', nativeSessionId: calls[0].id })
    expect(JSON.stringify(third)).not.toContain(calls[0].id)
    expect(await f.api(b.id, '/prefill', { ...f.selection(2), expectedVersion: 1 })).toMatchObject({ action: 'apply' })
    await f.api(b.id, '/prefill', { ...f.selection(3), expectedVersion: 1 }, 409)
    const prefill = { ...f.selection(3), expectedVersion: 1 }
    expect(await f.api(a.id, '/prefill', prefill)).toEqual({ action: 'apply', fields: { category: 'operations' }, warnings: [],
      advisoryRef: { bindingId: f.bindingId, sessionGeneration: 1, turn: 3, jobId: third.job.jobId, proposalVersion: 1, provider, model: 'fixture/default' } })
    writeFileSync(f.file, 'const token=secret\nchanged\n')
    expect(await f.api(a.id)).toMatchObject({ stale: true, canPrefill: false })
    await f.api(a.id, '/prefill', prefill, 409)
    expect(await f.send('runs/' + f.run.id)).toEqual(before)
    expect(f.db.prepare('SELECT total_changes() AS count').get()).toEqual(changes)
    expect(f.db.prepare('PRAGMA data_version').get()).toEqual(dataVersion)
    expect(f.proposals().map(item => item.version)).toEqual(f.items.map(item => item.version))
    expect(await f.api(a.id, '/reset', f.selection(3))).toEqual({ sessionGeneration: 2, turns: 0 })
    expect(await f.api(b.id)).toMatchObject({ latest: null, turns: 0, sessionGeneration: 2 })
  } finally { await f.ui.close() }
})

test('rejects traversal, links, sensitive evidence, incorrect excerpts and line ranges', async () => {
  const f = await fixture()
  try {
    const { report } = await import('../src/maintenance/advisory/protocol.js')
    const { parseAgentOutput } = await import('../src/agent/parse.js')
    symlinkSync(f.file, join(f.project, 'link'))
    symlinkSync(f.root, join(f.project, 'outside'))
    for (const path of ['.env', '.env.local', 'private.key', 'private.pem', 'private.p12', 'secret.keystore', 'cert.jks'])
      writeFileSync(join(f.project, path), 'secret')
    for (const name of ['.ssh', '.aws', '.gnupg', '.git', '.memory', 'node_modules']) {
      mkdirSync(join(f.project, name), { recursive: true })
      writeFileSync(join(f.project, name, 'code.ts'), 'secret')
    }
    const check = (finding: object) => report(f.project, parseAgentOutput('advisory', JSON.stringify({ schema: 'ghostmem.advisory.v1',
      verdict: 'partial', recommended_action: 'ignore', confidence: 'low', summary: 'test', findings: [{ note: 'test', ...finding }] })))
    for (const path of ['../repo/code.ts', f.file, 'link', 'outside/repo/code.ts', 'code.ts/../code.ts', 'a\\code.ts', '.env', '.env.local',
      'private.key', 'private.pem', 'private.p12', 'secret.keystore', 'cert.jks', '.ssh/code.ts', '.aws/code.ts', '.gnupg/code.ts', '.git/code.ts', '.memory/code.ts', 'node_modules/code.ts'])
      expect(() => check({ path })).toThrow(expect.objectContaining({ code: 'invalid_evidence' }))
    expect(() => check({ path: 'code.ts', lines: { start: 1, end: 3 } })).toThrow()
    expect(() => check({ path: 'code.ts', snippet: 'invented' })).toThrow()
  } finally { await f.ui.close() }
})

test('redaction, truncation, scope and action rules protect prefill, including external target edits', async () => {
  const f = await fixture()
  try {
    const item = f.items.find(item => item.action === 'revise')!
    const { draft } = await import('../src/maintenance/advisory/protocol.js')
    const { loadValidProposal } = await import('../src/maintenance/review.js')
    const proposal = loadValidProposal(f.db, item.id)!
    writeFileSync(f.log + '.response', JSON.stringify({ suggested_fields: { content: 'token=secret' } }))
    await f.api(item.id, '/start', f.start(item.id), 202)
    const state = await f.wait(item.id)
    expect(state.canPrefill).toBe(false)
    expect(state.latest.report.suggested_fields.content).toBe('token=[REDACTED]')
    const valid = { ...state.latest.report, suggested_fields: { content: 'Edited' } }
    expect(draft(proposal, valid)).toMatchObject({ action: 'revise' })
    const conflict = loadValidProposal(f.db, f.items.find(item => item.kind === 'conflict')!.id)!
    const keep = { ...valid, recommended_action: 'keep', suggested_keep_ref: conflict.refs[1], suggested_fields: undefined }
    expect(draft(conflict, keep)).toMatchObject({ action: 'keep', keep_id: conflict.target_ids[1] })
    expect(draft(conflict, { ...keep, recommended_action: 'merge' })).toBeUndefined()
    expect(draft(conflict, { ...keep, recommended_action: 'merge', suggested_fields: { content: 'Merged' } })).toMatchObject({ action: 'merge' })
    expect(draft({ ...proposal, truncated: true }, valid)).toBeUndefined()
    expect(draft({ ...proposal, redacted: true }, valid)).toBeUndefined()
    expect(draft(proposal, { ...valid, recommended_action: 'archive' })).toBeUndefined()
    expect(draft(proposal, { ...valid, suggested_keep_ref: 'M999' })).toBeUndefined()
    expect(draft({ ...proposal, targets: [{ ...proposal.targets[0], tier: 'episodic' }] }, { ...valid, suggested_fields: { topic: 'bad' } })).toBeUndefined()
    const tax = f.tax[0]
    rmSync(f.log + '.response')
    await f.api(tax.id, '/start', f.start(tax.id), 202)
    await f.wait(tax.id)
    f.transaction(f.db, () => f.updateMemoryInTx(f.db, { snap: f.snapshot() }, { id: tax.target_ids[0], expectedVersion: 1, title: 'Externally edited' }))
    await f.api(tax.id, '/prefill', { ...f.selection(2), expectedVersion: 1 }, 409)
    await f.api(tax.id, '', undefined, 404)
  } finally { await f.ui.close() }
})

test('running jobs serialize, reject reset, enforce queue capacity and cancel idempotently', async () => {
  const f = await fixture()
  try {
    writeFileSync(f.log + '.pause', '')
    const [a, ...others] = f.tax
    const job = await f.api(a.id, '/start', f.start(a.id), 202)
    await vi.waitFor(() => expect(existsSync(f.log)).toBe(true))
    await f.api(a.id, '/reset', f.selection(1), 409)
    for (const item of others.slice(0, 5)) await f.api(item.id, '/start', f.start(item.id), 202)
    await f.api(others[5].id, '/start', f.start(others[5].id), 429)
    const cancel = { jobId: job.jobId, sessionGeneration: 1 }
    expect((await f.api(a.id, '/cancel', cancel)).status).toBe('canceled')
    expect((await f.api(a.id, '/cancel', cancel)).status).toBe('canceled')
    await f.wait(a.id, 'canceled')
    expect(f.calls()).toHaveLength(1)
  } finally { await f.ui.close() }
})

test('ignore-all commits during an in-flight investigation and removes private session material', async () => {
  const f = await fixture()
  try {
    const a = f.tax[0]
    writeFileSync(f.log + '.pause', '')
    const run = await f.send('runs/' + f.run.id)
    await f.api(a.id, '/start', f.start(a.id), 202)
    await vi.waitFor(() => expect(existsSync(f.log)).toBe(true))
    const result = await f.send(`runs/${f.run.id}/ignore-all`, { expectedRunVersion: run.version, expectedPendingCount: run.pendingCount, expectedPendingDigest: run.pendingDigest })
    expect(result).toEqual({ committed: true, ignoredCount: run.pendingCount })
    await vi.waitFor(() => expect(readdirSync(f.sessions)).toEqual([]))
    expect(readdirSync(join(f.home, 'agent-runs'))).toEqual([])
    await f.api(a.id, '', undefined, 404)
  } finally { await f.ui.close() }
})

test('strict requests, origin, binding, stale version, body limits and unavailable provider', async () => {
  const f = await fixture()
  try {
    const id = f.tax[0].id
    const start = f.start(id)
    await f.api(uuid(), '/options', undefined, 404)
    await f.api(id, '/start', { ...start, bindingId: uuid() }, 403)
    await f.api(id, '/start', { ...start, expectedVersion: 2 }, 409)
    await f.api(id, '/start', { ...start, repoDir: f.project }, 400)
    await f.api(id, '?path=anything', undefined, 400)
    await f.send(`proposals/${id}/advisory/start`, start, 403, { origin: 'http://localhost' })
    const raw = JSON.stringify(start).padEnd(16384)
    await f.api(id, '/start', raw + ' ', 413)
    await f.api(id, '/start', raw, 202)
    await f.wait(id)
    f.updateConfig(f.db, { background_agent: { provider: 'codex' } }, f.snapshot().hash)
    await f.api(id, '/start', f.start(id), 503)
  } finally { await f.ui.close() }
})

test('a second UI cannot take over a live session, and resolve cancels just the affected job', async () => {
  const f = await fixture()
  const { startUi } = await import('../src/ui.js')
  const other = await startUi({ port: 0, auth: false, open: false, allowRoots: [f.project] })
  try {
    const [a, b] = f.tax
    writeFileSync(f.log + '.pause', '')
    await f.api(a.id, '/start', f.start(a.id), 202)
    await vi.waitFor(() => expect(existsSync(f.log)).toBe(true))
    const csrf = (await (await fetch(other.url + '/api/auth/session')).json()).csrf
    const res = await fetch(other.url + '/api/maintenance/proposals/' + b.id + '/advisory/start', {
      method: 'POST', headers: { ...f.headers, origin: other.url, 'x-ghostmem-csrf': csrf }, body: JSON.stringify(f.start(b.id)),
    })
    expect(res.status).toBe(409)
    await f.api(b.id, '/start', f.start(b.id), 202)
    rmSync(f.log + '.pause')
    await f.send('proposals/' + a.id + '/resolve', { action: 'ignore', expectedVersion: 1 })
    await f.api(a.id, '', undefined, 404)
    const state = await f.wait(b.id)
    expect(state.turns).toBe(2)
    expect(f.calls().map(call => call.previous)).toEqual([0, 0])
  } finally { await other.close(); await f.ui.close() }
})

test('limits shared turns, isolates model changes and recovers interrupted work on startup', async () => {
  const f = await fixture()
  try {
    const a = f.tax[0]
    await f.api(a.id, '/start', f.start(a.id), 202)
    await f.wait(a.id)
    const dir = join(f.sessions, readdirSync(f.sessions)[0])
    const path = join(dir, 'manifest.json')
    const m = JSON.parse(readFileSync(path, 'utf8'))
    m.turns = 12
    writeFileSync(path, JSON.stringify(m))
    await f.api(a.id, '/start', f.start(a.id), 409)
    expect(await f.api(a.id)).toMatchObject({ canFollowUp: false, canReset: true })
    f.updateConfig(f.db, { background_agent: { model: 'other/model' } }, f.snapshot().hash)
    expect(await f.api(a.id)).toMatchObject({ turns: 0, latest: null })
    await f.api(a.id, '/start', f.start(a.id), 202)
    await f.wait(a.id)
    expect(f.calls().map(call => call.previous)).toEqual([0, 0])
    expect(readdirSync(f.sessions)).toHaveLength(2)
    m.jobs[0].status = 'running'
    m.jobs[0].pid = 2147483647
    writeFileSync(path, JSON.stringify(m))
    const { AdvisoryManager } = await import('../src/maintenance/advisory/manager.js')
    const manager = new AdvisoryManager(f.db, [f.project])
    try {
      const recovered = JSON.parse(readFileSync(path, 'utf8'))
      expect(recovered.jobs[0].status).toBe('interrupted')
      expect(recovered.nativeState).toBe('invalid')
      recovered.lastUsedAt = Date.now() - 86400001
      writeFileSync(path, JSON.stringify(recovered))
      manager.reconcile()
      expect(existsSync(dir)).toBe(false)
    } finally { await manager.shutdown() }
  } finally { await f.ui.close() }
})

test('scope candidates require an explicit online binding inside allowRoots', async () => {
  const f = await fixture()
  try {
    const { bindings } = await import('../src/maintenance/advisory/context.js')
    const { loadValidProposal } = await import('../src/maintenance/review.js')
    const item = loadValidProposal(f.db, f.tax[0].id)!
    const snap = f.snapshot()
    const project = snap.config.projects[0]
    const groupId = uuid(), templateId = uuid(), otherId = uuid()
    const second = join(f.root, 'other')
    mkdirSync(second)
    project.groups = [groupId]
    snap.config.groups.push({ id: groupId, slug: 'team', name: 'Team', description: '', templates: [templateId] })
    snap.config.projects.push({ ...project, id: uuid(), groups: [], bindings: [{ ...project.bindings[0], path: second, id: otherId }] })
    const ids = (scope_type: 'global' | 'project' | 'group' | 'template', scope_id: string) =>
      bindings(snap, [f.root], { ...item, targets: [{ ...item.targets[0], scope_type, scope_id }] }).map(b => b.bindingId)
    expect(ids('project', project.id)).toEqual([f.bindingId])
    expect(ids('group', groupId)).toEqual([f.bindingId])
    expect(ids('template', templateId)).toEqual([f.bindingId])
    expect(ids('global', 'global')).toEqual([f.bindingId, otherId])
    expect(bindings(snap, [f.project]).map(b => b.bindingId)).toEqual([f.bindingId])
    rmSync(second, { recursive: true })
    expect(ids('global', 'global')).toEqual([f.bindingId])
  } finally { await f.ui.close() }
})

test('invalid evidence is discarded before native persistence and a safe retry can proceed', async () => {
  const f = await fixture()
  try {
    const id = f.tax[0].id
    writeFileSync(f.log + '.response', JSON.stringify({ findings: [{ path: '../secret', note: 'bad' }] }))
    await f.api(id, '/start', f.start(id), 202)
    const failed = await f.wait(id, 'failed')
    expect(failed.job.error).toBe('invalid_evidence')
    expect(failed.history).toEqual([])
    expect(readdirSync(join(f.sessions, readdirSync(f.sessions)[0], 'native'))).toEqual([])
    rmSync(f.log + '.response')
    await f.api(id, '/start', f.start(id), 202)
    await f.wait(id)
    expect(f.calls().map(call => call.previous)).toEqual([0, 0])
  } finally { await f.ui.close() }
})

test('no-auth advisory writes require the local CSRF token on every endpoint', async () => {
  const f = await fixture()
  try {
    const id = f.tax[0].id
    const csrf = f.headers['x-ghostmem-csrf']
    for (const token of [undefined, 'wrong']) {
      if (token) f.headers['x-ghostmem-csrf'] = token
      else delete f.headers['x-ghostmem-csrf']
      for (const action of ['start', 'follow-up', 'reset', 'cancel', 'prefill']) await f.api(id, '/' + action, {}, 403)
    }
    f.headers['x-ghostmem-csrf'] = csrf
    await f.api(id, '/start', f.start(id), 202)
    await f.wait(id)
  } finally { await f.ui.close() }
})

test.each(['missing', 'wrong', 'correct'])('no-auth resolve with a valid advisoryRef and %s CSRF', async mode => {
  const f = await fixture()
  try {
    const item = f.tax[0]
    await f.api(item.id, '/start', f.start(item.id), 202)
    await f.wait(item.id)
    const { action, fields, advisoryRef } = await f.api(item.id, '/prefill', { ...f.selection(1), expectedVersion: 1 })
    const rows = () => ({
      proposal: f.db.prepare('SELECT * FROM maintenance_proposals WHERE id=?').get(item.id),
      memories: f.db.prepare('SELECT * FROM memories ORDER BY id').all(),
      version: f.db.prepare('PRAGMA data_version').get(),
    })
    const before = rows()
    if (mode === 'missing') delete f.headers['x-ghostmem-csrf']
    if (mode === 'wrong') f.headers['x-ghostmem-csrf'] = 'wrong'
    await f.send('proposals/' + item.id + '/resolve', { action, fields, advisoryRef, expectedVersion: 1 }, mode === 'correct' ? 200 : 403)
    if (mode === 'correct') {
      expect(rows().proposal?.status).toBe('applied')
      expect(rows().memories).not.toEqual(before.memories)
    } else {
      expect(rows()).toEqual(before)
    }
  } finally { await f.ui.close() }
})

test('no-auth resolve checks CSRF before validating the advisory reference', async () => {
  const f = await fixture()
  try {
    delete f.headers['x-ghostmem-csrf']
    await f.send('proposals/' + f.tax[0].id + '/resolve', { expectedVersion: 1, action: 'ignore', advisoryRef: null }, 403)
  } finally { await f.ui.close() }
})

test('no-auth manual resolve remains compatible without CSRF or advisoryRef', async () => {
  const f = await fixture()
  try {
    delete f.headers['x-ghostmem-csrf']
    const id = f.tax[0].id
    await f.send('proposals/' + id + '/resolve', { expectedVersion: 1, action: 'ignore' })
    expect(f.db.prepare('SELECT status FROM maintenance_proposals WHERE id=?').get(id)?.status).toBe('ignored')
  } finally { await f.ui.close() }
})

test('confirmation rejects changes after prefill, even with unchanged file metadata, and after reset', async () => {
  const f = await fixture()
  try {
    const item = f.tax[0]
    utimesSync(f.file, 1700000000, 1700000000)
    await f.api(item.id, '/start', f.start(item.id), 202)
    await f.wait(item.id)
    const draft = await f.api(item.id, '/prefill', { ...f.selection(1), expectedVersion: 1 })
    expect(draft.fields).toEqual({ category: 'operations' })
    const resolve = 'proposals/' + item.id + '/resolve'
    const choice = { expectedVersion: 1, action: draft.action, fields: draft.fields, advisoryRef: draft.advisoryRef }
    const before = f.db.prepare('PRAGMA data_version').get()
    const stat = statSync(f.file)
    writeFileSync(f.file, 'const token=secret\nSECOND\n')
    utimesSync(f.file, stat.atime, stat.mtime)
    expect((await f.api(item.id)).stale).toBe(false)
    await f.api(item.id, '/prefill', { ...f.selection(1), expectedVersion: 1 }, 409)
    await f.send(resolve, choice, 409)
    writeFileSync(f.file, 'const token=secret\nsecond\n')
    await f.send(resolve, { ...choice, advisoryRef: { ...choice.advisoryRef, jobId: randomUUID() } }, 409)
    await f.api(item.id, '/reset', f.selection(1))
    await f.send(resolve, choice, 409)
    expect(f.db.prepare('PRAGMA data_version').get()).toEqual(before)
    expect(f.proposals().find(p => p.id === item.id)?.version).toBe(1)
    await f.send(resolve, { expectedVersion: 1, action: 'ignore' })
  } finally { await f.ui.close() }
})

test('CLI default model changes isolate native sessions while GhostMem model stays empty', async () => {
  const f = await fixture()
  try {
    const [a, b] = f.tax
    await f.api(a.id, '/start', f.start(a.id), 202)
    await f.wait(a.id)
    f.setModel('other')
    expect(f.snapshot().config.background_agent.model).toBe('')
    await f.api(a.id, '/follow-up', { ...f.start(a.id), ...f.selection(1), question: 'More' }, 409)
    await f.api(b.id, '/start', f.start(b.id), 202)
    await f.wait(b.id)
    expect(f.calls().map(call => call.previous)).toEqual([0, 0])
    expect(f.calls()[1].args).toContain('fixture/other')
    expect(readdirSync(f.sessions)).toHaveLength(2)
  } finally { await f.ui.close() }
})

test('an unknown default model never resumes a prior session', async () => {
  const f = await fixture()
  try {
    rmSync(f.settings)
    const [a, b] = f.tax
    await f.api(a.id, '/start', f.start(a.id), 202)
    expect(await f.wait(a.id)).toMatchObject({ reusable: false, canFollowUp: false })
    await f.api(b.id, '/start', f.start(b.id), 202)
    await f.wait(b.id)
    expect(f.calls().map(call => call.previous)).toEqual([0, 0])
    expect(readdirSync(join(f.sessions, readdirSync(f.sessions)[0], 'native'))).toEqual([])
  } finally { await f.ui.close() }
})

test('source names, custom projections, credential filenames and the unique-file budget', async () => {
  const f = await fixture()
  try {
    const { report, stale, prompt } = await import('../src/maintenance/advisory/protocol.js')
    const { loadValidProposal } = await import('../src/maintenance/review.js')
    const { parseAgentOutput } = await import('../src/agent/parse.js')
    const paths = ['src/settings.ts', 'src/settings.tsx', 'src/auth.ts', 'src/auth/index.ts', 'src/token.ts', 'src/settings.test.ts']
    const denied = ['.project-memory/index.md', '.claude/settings.json', 'auth.json', 'credentials.json', 'secrets.yaml', '.envrc', 'id_rsa.pub']
    for (const path of [...paths, ...denied]) {
      mkdirSync(join(f.project, path, '..'), { recursive: true })
      writeFileSync(join(f.project, path), 'ok')
    }
    const check = (names: string[], projection = '.project-memory') => report(f.project, parseAgentOutput('advisory', JSON.stringify({
      schema: 'ghostmem.advisory.v1', verdict: 'supported', recommended_action: 'ignore', confidence: 'low', summary: 'test',
      findings: names.map(path => ({ path, note: 'checked' })) })), projection)
    expect(check(paths).findings).toHaveLength(6)
    for (const path of denied) expect(() => check([path])).toThrow()
    const original = check([denied[0]], '.memory')
    expect(stale(f.project, original, '.project-memory', true)).toBe(true)
    expect(stale(f.project, original, '.project-memory')).toBe(true)
    expect(prompt(loadValidProposal(f.db, f.tax[0].id)!, '', false, '.project-memory')).toContain('.project-memory')
    for (const path of paths.slice(0, 3)) writeFileSync(join(f.project, path), Buffer.alloc(6 * 1024 * 1024, 65))
    expect(check([paths[0], paths[0], paths[1]]).findings).toHaveLength(3)
    expect(() => check(paths.slice(0, 3))).toThrow()
  } finally { await f.ui.close() }
})

test('merge inherited redactions are blocked and taxonomy uses replacement fields', async () => {
  const f = await fixture()
  try {
    const { draft } = await import('../src/maintenance/advisory/protocol.js')
    const { loadValidProposal } = await import('../src/maintenance/review.js')
    const item = loadValidProposal(f.db, f.tax[0].id)!
    await f.api(item.id, '/start', f.start(item.id), 202)
    const result = (await f.wait(item.id)).latest.report
    expect(draft(item, result)?.fields).toEqual({ category: 'operations' })
    const conflict = loadValidProposal(f.db, f.items.find(p => p.kind === 'conflict')!.id)!
    const merge = { ...result, recommended_action: 'merge', suggested_keep_ref: conflict.refs[0], suggested_fields: { content: 'merged' } }
    for (const fields of [{ title: '[REDACTED]' }, { summary: '[REDACTED]' }, { tags: ['[REDACTED]'] }])
      expect(draft({ ...conflict, payload: { ...conflict.payload, fields } }, merge)).toBeUndefined()
  } finally { await f.ui.close() }
})

test('store cleanup refuses replaced private ancestors before recursive removal', async () => {
  const f = await fixture()
  try {
    const { Store, directory } = await import('../src/maintenance/advisory/store.js')
    const store = new Store(f.db)
    const a = f.tax[0]
    await f.api(a.id, '/start', f.start(a.id), 202)
    await f.wait(a.id)
    const key = store.keys()[0]
    for (const path of [join(directory(key), 'native'), directory(key), f.sessions, join(f.home, 'agent-sessions')]) {
      renameSync(path, path + '.old')
      symlinkSync(f.project, path)
      expect(() => store.lock(key, 1, () => store.clear(key))).toThrow()
      expect(existsSync(f.file)).toBe(true)
      rmSync(path)
      renameSync(path + '.old', path)
    }
  } finally { await f.ui.close() }
})

test('two UIs contend during publication and cancellation without advancing native history or stalling the queue', async () => {
  const f = await fixture()
  const { startUi } = await import('../src/ui.js')
  const { Store } = await import('../src/maintenance/advisory/store.js')
  const other = await startUi({ port: 0, auth: false, open: false, allowRoots: [f.project] })
  const gc = new Store(f.db)
  try {
    const [a, b, c] = f.tax
    await f.api(a.id, '/start', f.start(a.id), 202)
    await f.wait(a.id)
    const key = gc.keys()[0]
    const lock = join(f.sessions, key + '.lock')
    const native = join(f.sessions, key, 'native')
    const history = join(native, readdirSync(native)[0])
    const original = readFileSync(history, 'utf8')
    writeFileSync(f.log + '.delay', '250')
    const job = await f.api(b.id, '/start', f.start(b.id), 202)
    await vi.waitFor(() => expect(f.calls()).toHaveLength(2))
    await f.api(c.id, '/start', f.start(c.id), 202)
    writeFileSync(lock, JSON.stringify({ pid: process.pid, owner: randomUUID(), generation: 1 }), { mode: 0o600 })
    gc.collect()
    await new Promise(resolve => setTimeout(resolve, 350))
    expect(readFileSync(history, 'utf8')).toBe(original)
    expect((await f.api(b.id)).job.status).toBe('running')
    const csrf = (await (await fetch(other.url + '/api/auth/session')).json()).csrf
    const cancel = () => fetch(other.url + '/api/maintenance/proposals/' + b.id + '/advisory/cancel', {
      method: 'POST', headers: { ...f.headers, origin: other.url, 'x-ghostmem-csrf': csrf },
      body: JSON.stringify({ jobId: job.jobId, sessionGeneration: 1 }),
    })
    expect((await cancel()).status).toBe(409)
    rmSync(lock)
    expect((await cancel()).status).toBe(200)
    await f.wait(b.id, 'canceled')
    await f.wait(c.id)
    expect(f.calls().map(call => call.previous)).toEqual([0, 1, 1])
    expect((await f.api(b.id)).history).toEqual([])
    expect(readFileSync(history, 'utf8').trim().split('\n')).toHaveLength(provider === 'pi' ? 3 : 2)
  } finally { await other.close(); await f.ui.close() }
})

test('failed manifest publication rolls back both files and the next job still runs', async () => {
  const f = await fixture()
  const { Store } = await import('../src/maintenance/advisory/store.js')
  const original = Store.prototype.save
  const failure = vi.spyOn(Store.prototype, 'save').mockImplementation(function (this: InstanceType<typeof Store>, key, manifest) {
    if (manifest.jobs.some(job => job.status === 'completed' && job.proposalId === f.tax[0].id)) throw Error('publication failed')
    original.call(this, key, manifest)
  })
  try {
    const [a, b] = f.tax
    await f.api(a.id, '/start', f.start(a.id), 202)
    await f.api(b.id, '/start', f.start(b.id), 202)
    await f.wait(a.id, 'failed')
    await f.wait(b.id)
    expect(f.calls().map(call => call.previous)).toEqual([0, 0])
    expect((await f.api(a.id)).history).toEqual([])
  } finally { failure.mockRestore(); await f.ui.close() }
})

test('authenticated requests still require CSRF proof', async () => {
  const f = await fixture(true)
  try {
    const id = f.tax[0].id
    await f.api(id, '/options', undefined, 401)
    const res = await fetch(f.ui.url + '/api/auth/bootstrap', { method: 'POST', headers: f.headers, body: JSON.stringify({ token: f.ui.launch.split('#token=')[1] }) })
    f.headers.cookie = res.headers.get('set-cookie')!.split(';')[0]
    const auth = await res.json()
    f.headers['x-ghostmem-session'] = auth.sessionProof
    await f.api(id, '/start', f.start(id), 403)
    f.headers['x-ghostmem-csrf'] = auth.csrfToken
    await f.api(id, '/start', f.start(id), 202)
    await f.wait(id)
  } finally { await f.ui.close() }
})
