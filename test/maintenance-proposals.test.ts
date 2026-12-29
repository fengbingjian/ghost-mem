import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { setup } from './fixtures/maintenance.js'
import { hash, uuid } from '../src/util.js'

const request = (item: { id: string; version: number }) => ({ id: item.id, expectedVersion: item.version })

test('normalized duplicates are local, honor locality and preserve history without calling the CLI', async () => {
  const f = await setup()
  f.save('Earlier', '  Build  TEST ')
  f.save('Later', 'build test')
  const result = await f.scan()
  expect(result.status).toBe('awaiting_review')
  expect(existsSync(f.log)).toBe(false)
  const [item] = f.proposals()
  expect(item.kind).toBe('duplicate')
  const keep = item.target_ids[0]
  f.apply({ action: 'merge', expectedVersion: 1, keep_id: keep, content: 'Run tests first' }, item.id)
  const rows = f.db.prepare('SELECT id,status,content,supersedes_id FROM memories').all()
  expect(rows).toHaveLength(3)
  expect(rows).toContainEqual(expect.objectContaining({ status: 'archived', id: item.target_ids[1] }))
  expect(rows).toContainEqual(expect.objectContaining({ status: 'active', supersedes_id: keep, content: 'Run tests first' }))
  expect(readFileSync(join(f.project, '.memory/index.md'), 'utf8')).toContain('Run tests first')
})

test('four semantic kinds, explicit decisions, quote verification, safe metadata only and projection sync', async () => {
  const f = await setup()
  for (const [title, body] of [['Left','port 3000'],['Right','port 5000'],['Keep','Keep this'],['Copy','Copy that'],['Tax A','A'],['Tax B','B'],['Old','Old'],['Revise','Revise']]) f.save(title, body)
  const run = await f.scan()
  expect(run.status, String(run.error_message)).toBe('awaiting_review')
  const items = f.proposals()
  const conflict = items.find(item => item.kind === 'conflict')!
  const duplicate = items.find(item => item.kind === 'duplicate')!
  const taxonomy = items.filter(item => item.kind === 'taxonomy')
  const stale = items.filter(item => item.kind === 'stale')
  expect(items).toHaveLength(6)
  expect(conflict.evidence?.map(entry => entry.matched)).toEqual([true,false])
  expect(conflict.safe).toBe(false)
  expect(() => f.apply({ expectedVersion: 1 }, conflict.id)).toThrow()
  expect(() => f.apply({ action: 'keep', expectedVersion: 1 }, conflict.id)).toThrow()
  expect(() => f.apply({ action: 'archive', expectedVersion: 1 }, conflict.id)).toThrow()
  expect(() => f.apply({ action: 'apply', fields: { content: 'Injected' }, expectedVersion: 1 }, taxonomy[0].id)).toThrow()
  for (const invalid of [conflict, duplicate, stale[0], taxonomy[0]]) {
    expect(() => f.apply({ proposals: [taxonomy[0], invalid].map(request) })).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
  }
  const overlap = uuid()
  f.db.prepare(`INSERT INTO maintenance_proposals(id,run_id,kind,dedupe_key,target_ids_json,expected_versions_json,action,payload_json,rationale,created_at,updated_at)
    SELECT ?,run_id,kind,?,target_ids_json,expected_versions_json,action,payload_json,rationale,created_at,updated_at
    FROM maintenance_proposals WHERE id=?`).run(overlap, overlap, taxonomy[0].id)
  const competing = f.proposals().filter(item => item.target_ids.includes(taxonomy[0].target_ids[0]))
  expect(competing).toHaveLength(2)
  for (const item of competing) {
    expect(item.safeBatchEligible).toBe(false)
    expect(() => f.api('proposals/batch-safe', { proposals: [request(item)] })).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
  }
  expect(() => f.apply({ proposals: [request(taxonomy[0]), { id: overlap, expectedVersion: 1 }] })).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
  f.apply({ action: 'ignore', expectedVersion: 1 }, overlap)
  expect(f.db.prepare("SELECT count(*) AS count FROM memories WHERE status='active'").get()!.count).toBe(8)
  expect(f.apply({ proposals: taxonomy.map(request) }).projectionConflicts).toEqual([])
  expect(f.db.prepare("SELECT content FROM memories WHERE category='operations' AND status='active' ORDER BY content").all()).toEqual([{ content: 'A' }, { content: 'B' }])
  f.apply({ action: 'keep', expectedVersion: 1, keep_id: conflict.target_ids[1] }, conflict.id)
  f.apply({ action: 'merge', expectedVersion: 1, keep_id: duplicate.target_ids[0], content: 'Manual merge' }, duplicate.id)
  for (const item of stale) f.apply(item.action === 'archive' ? { action: 'archive', expectedVersion: 1 }
    : { action: 'revise', expectedVersion: 1, content: 'Human revision' }, item.id)
  expect(f.db.prepare("SELECT count(*) AS count FROM memories WHERE status='archived'").get()!.count).toBe(3)
  expect(f.db.prepare('SELECT count(*) AS count FROM memories').get()!.count).toBe(12)
  expect(f.detail(String(run.id)).status).toBe('succeeded')
})

test('stale versions mark the proposal with no partial batch writes, and new coverage supersedes pending items', async () => {
  const f = await setup()
  f.save('Tax A')
  f.save('Tax B')
  await f.scan()
  const first = f.proposals()
  await f.scan()
  const items = f.proposals()
  expect(items).toHaveLength(2)
  expect(f.db.prepare('SELECT status FROM maintenance_proposals WHERE id=?').get(first[0].id)!.status).toBe('superseded')
  f.transaction(f.db, () => f.updateMemoryInTx(f.db, { snap: f.snapshot() }, { id: items[0].target_ids[0], content: 'Updated' }))
  expect(() => f.apply({ proposals: items.map(request) })).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
  expect(f.db.prepare('SELECT status FROM maintenance_proposals WHERE id=?').get(items[0].id)!.status).toBe('stale')
  expect(f.proposals()).toHaveLength(1)
  expect(f.db.prepare("SELECT count(*) AS count FROM memories WHERE category='operations'").get()!.count).toBe(0)
})

test('a scan that omits a conflict preserves it, while a matching conflict replaces it once', async () => {
  const f = await setup()
  f.save('Left', 'port 3000')
  f.save('Right', 'port 5000')
  f.save('Tax A')
  await f.scan()
  const original = f.proposals().find(item => item.kind === 'conflict')!
  writeFileSync(f.log + '.omit-conflict', '')
  expect((await f.scan()).status).toBe('awaiting_review')
  expect(f.proposals().filter(item => item.kind === 'conflict')).toEqual([original])
  f.db.prepare('UPDATE maintenance_proposals SET dedupe_key=? WHERE id=?').run('different-key', original.id)
  unlinkSync(f.log + '.omit-conflict')
  await f.scan()
  const previous = f.proposals().filter(item => item.kind === 'conflict')
  expect(previous).toHaveLength(2)
  const replacement = previous.find(item => item.id !== original.id)!
  f.db.prepare('UPDATE maintenance_proposals SET target_ids_json=? WHERE id=?')
    .run(JSON.stringify([...replacement.target_ids].reverse()), replacement.id)
  await f.scan()
  const conflicts = f.proposals().filter(item => item.kind === 'conflict')
  expect(conflicts).toHaveLength(2)
  expect(conflicts.map(item => item.id)).toContain(original.id)
  expect(conflicts.every(item => item.competing)).toBe(true)
  expect(conflicts.map(item => item.id)).not.toContain(replacement.id)
})

test('a failed second group preserves all earlier pending decisions and ignores its own competing rows', async () => {
  const f = await setup()
  f.save('Left', 'port 3000')
  f.save('Right', 'port 5000')
  f.save('Tax A')
  f.db.prepare("UPDATE memories SET locality='machine',machine_id='one'").run()
  f.save('Tax B', 'B')
  await f.scan()
  const before = f.proposals()
  writeFileSync(f.log + '.fail-second', '')
  const failed = await f.scan()
  expect(failed.status).toBe('failed')
  expect(JSON.parse(String(failed.progress_json)).processed).toBe(3)
  expect(f.proposals()).toEqual(before)
  expect(f.apply({ proposals: before.filter(item => item.kind === 'taxonomy').map(request) }).committed).toBe(true)
})

test('a pending conflict blocks a competing classification even in a filtered list', async () => {
  const f = await setup()
  f.save('Left', 'port 3000')
  f.save('Right', 'port 5000')
  writeFileSync(f.log + '.classify-left', '')
  await f.scan()
  const [item] = f.proposals('taxonomy')
  expect(item.safeBatchEligible).toBe(false)
  expect(() => f.api('proposals/batch-safe', { proposals: [request(item)] })).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
})

test.each(['failed', 'canceled'])('pending conflicts from a %s run do not block a valid batch', async status => {
  const f = await setup()
  f.save('Left', 'port 3000')
  f.save('Right', 'port 5000')
  const old = await f.scan()
  f.db.prepare('UPDATE automation_runs SET status=? WHERE id=?').run(status, old.id)
  writeFileSync(f.log + '.omit-conflict', '')
  writeFileSync(f.log + '.classify-left', '')
  await f.scan()
  const [item] = f.proposals()
  expect(f.proposals()[0].safeBatchEligible).toBe(true)
  expect(f.api('proposals/batch-safe', { proposals: [request(item)] })).toMatchObject({ committed: true })
})

test('selected scopes, private machine visibility, redaction and complete snapshot bodies', async () => {
  const f = await setup()
  const group = f.group(f.db, 'create', 'Team', {})
  f.createTemplate(f.db, { name: 'Shared' })
  expect(f.expandScopes(f.snapshot().config).map(scope => scope.scope_type)).toEqual(['global','project','group','template'])
  f.updateConfig(f.db, { maintenance: { scope_mode: 'selected', project_ids: [f.projectId], group_ids: [group.id] } }, f.snapshot().hash)
  f.save('Global', 'Global', { scope_type: 'global', scope_id: 'global' })
  f.save('Group', 'Group', { scope_type: 'group', scope_id: group.id })
  vi.stubEnv('GHOSTMEM_MACHINE_ID', 'two')
  const other = f.save('Tax Other', 'Private machine', { locality: 'machine' })
  vi.stubEnv('GHOSTMEM_MACHINE_ID', 'one')
  f.save('Tax Local', 'Local machine', { locality: 'machine' })
  f.save('Large', 'password=hidden ' + 'x'.repeat(6000) + 'middle' + 'y'.repeat(3000))
  for (let n = 0; n < 35; n++) f.save('Note ' + n, 'x'.repeat(1800) + n)
  await f.scan()
  const prompts = f.prompts()
  expect(prompts.map(prompt => prompt.rows.length)).toEqual([1,1,36])
  const rows = prompts.flatMap(prompt => prompt.rows)
  expect(rows).toHaveLength(38)
  expect(JSON.stringify(rows)).not.toMatch(/Global|Private machine|hidden/)
  expect(rows.find(row => row.title === 'Large')).toMatchObject({ truncated: false, content: expect.stringContaining('middle') })
  expect(JSON.stringify(f.proposals())).not.toContain(other.id)
  vi.stubEnv('GHOSTMEM_MACHINE_ID', 'two')
  expect(f.proposals()).toEqual([])
  expect(f.api('runs')).toEqual({ runs: [] })
})

test('a hidden machine target is excluded from reviews and any previously opened decision becomes stale', async () => {
  const f = await setup()
  const memory = f.save('Tax Local', 'Local', { locality: 'machine' })
  await f.scan()
  const [item] = f.proposals()
  vi.stubEnv('GHOSTMEM_MACHINE_ID', 'two')
  f.save('Other', 'Other', { locality: 'machine' })
  vi.stubEnv('GHOSTMEM_MACHINE_ID', 'one')
  f.db.prepare("UPDATE memories SET machine_id='two' WHERE id=?").run(memory.id)
  expect(f.proposals()).toEqual([])
  expect(() => f.apply({ action: 'apply', expectedVersion: 1 }, item.id)).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
  expect(f.db.prepare('SELECT status FROM maintenance_proposals WHERE id=?').get(item.id)!.status).toBe('stale')
})

test('exact copies are merged in groups of at most eight without model calls', async () => {
  const f = await setup()
  for (let i = 0; i < 16; i++) f.save('Copy ' + i, 'Same text')
  const first = await f.scan()
  expect(JSON.parse(String(first.coverage_json))).toMatchObject({ calls: 0, proposals: 2, duplicates: 14, remaining: 0 })
  expect(f.proposals().map(item => item.refs.length)).toEqual([8,8])
  expect(existsSync(f.log)).toBe(false)
})

test('interleaved locality produces one call per group and globally unique refs', async () => {
  const f = await setup()
  for (let i = 0; i < 22; i++) {
    const item = f.save('Note ' + i, 'note ' + i, { locality: i % 2 ? 'machine' : 'portable' })
    f.db.prepare('UPDATE memories SET updated_at=? WHERE id=?').run(new Date(1000 * i).toISOString(), item.id)
  }
  const first = await f.scan()
  expect(JSON.parse(String(first.coverage_json))).toMatchObject({ calls: 2, processed: 22, remaining: 0 })
  expect(f.prompts().map(prompt => prompt.rows[0].ref)).toEqual(['M001','M012'])
})

test('conflict merge needs a valid keeper and edited body, and ignoring a stale suggestion leaves memory active', async () => {
  const f = await setup()
  f.save('Left', 'port 3000')
  f.save('Right', 'port 5000')
  f.save('Old')
  await f.scan()
  const conflict = f.proposals().find(item => item.kind === 'conflict')!
  const old = f.proposals().find(item => item.kind === 'stale')!
  const choice = { action: 'merge', expectedVersion: 1, keep_id: conflict.target_ids[0] }
  expect(() => f.apply(choice, conflict.id)).toThrow()
  expect(() => f.apply({ ...choice, keep_id: old.target_ids[0], content: 'Neither' }, conflict.id)).toThrow()
  f.apply({ ...choice, content: 'port 4000' }, conflict.id)
  f.apply({ action: 'ignore', expectedVersion: 1 }, old.id)
  expect(f.db.prepare("SELECT content FROM memories WHERE status='active' ORDER BY content").all()).toEqual([{ content: 'Old' }, { content: 'port 4000' }])
  expect(f.db.prepare("SELECT status FROM memories WHERE title='Right'").get()!.status).toBe('archived')
})

test('an expired run cannot send a prompt even after executor takeover', async () => {
  const f = await setup()
  f.save('Tax A')
  const id = f.tick()
  f.db.prepare("UPDATE automation_runs SET started_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(id)
  await f.execute()
  expect(f.detail(id)).toMatchObject({ status: 'failed', error_code: 'timeout' })
  expect(existsSync(f.log)).toBe(false)
})

test('three-way merge and update apply every proposed field after human confirmation', async () => {
  const f = await setup()
  for (const title of ['A', 'B', 'C', 'D']) f.save(title)
  f.db.prepare("UPDATE memories SET updated_at='2000-' || title").run()
  const fields = { title: '新标题', summary: '新摘要', content: '新正文', category: 'architecture', topic: 'storage', tags: ['db'] }
  writeFileSync(f.log + '.operations', JSON.stringify([
    { action: 'merge', targets: ['M001','M002','M003'], keep: 'M002', fields, reason: '合并三条' },
    { action: 'update', targets: ['M004'], fields: { ...fields, title: '更新', topic: '' }, reason: '全面修订' },
  ]))
  await f.scan()
  const [merge, update] = f.proposals()
  expect(merge.keepRef).toBe('M002')
  expect(update.payload.fields?.topic).toBeNull()
  f.apply({ action: 'merge', keep_id: merge.target_ids[1], expectedVersion: 1 }, merge.id)
  f.apply({ action: 'revise', expectedVersion: 1 }, update.id)
  const rows = f.db.prepare("SELECT title,summary,content,category,topic,tags FROM memories WHERE status='active' ORDER BY topic DESC").all()
  expect(rows).toEqual([{ ...fields, tags: '["db"]' }, { ...fields, title: '更新', topic: null, tags: '["db"]' }])
  expect(f.db.prepare("SELECT count(*) AS count FROM memories WHERE status='archived'").get()!.count).toBe(2)
})

test('single ignore and ignore-all leave pending projection work and other runs untouched', async () => {
  const f = await setup()
  f.save('Left', 'port 3000')
  f.save('Right', 'port 5000')
  const previous = await f.scan()
  writeFileSync(f.log + '.omit-conflict', '')
  for (const title of ['Old','Tax A','Tax B']) f.save(title)
  const run = await f.scan()
  const id = String(run.id)
  const items = f.proposals().filter(item => item.run_id === id)
  const before = f.db.prepare('SELECT * FROM memories').all()
  const projection = f.db.prepare('SELECT * FROM projection_state').all()
  const ignore = f.apply({ action: 'ignore', expectedVersion: 1 }, items[0].id)
  expect(ignore).toEqual({ committed: true, memoryIds: [] })
  const path = 'runs/' + id + '/ignore-all'
  const pending = items.slice(1).map(item => [item.id, item.version]).sort()
  const body = { expectedRunVersion: run.version, expectedPendingCount: 2, expectedPendingDigest: hash(JSON.stringify(pending)) }
  for (const patch of [{ expectedRunVersion: 1 }, { expectedPendingCount: 3 }, { expectedPendingDigest: hash('wrong') }]) {
    expect(() => f.api(path, { ...body, ...patch })).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
    expect(f.api('runs/' + id)).toMatchObject({ pendingCount: 2, status: 'awaiting_review' })
  }
  vi.stubEnv('GHOSTMEM_MACHINE_ID', 'two')
  expect(() => f.api(path, body)).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
  vi.stubEnv('GHOSTMEM_MACHINE_ID', 'one')
  expect(f.api(path, body)).toEqual({ committed: true, ignoredCount: 2 })
  expect(() => f.api(path, body)).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
  expect(f.api('runs/' + id)).toMatchObject({ pendingCount: 0, status: 'succeeded', version: Number(run.version) + 1 })
  expect(f.proposals().map(item => item.run_id)).toEqual([previous.id])
  expect(f.db.prepare('SELECT * FROM memories').all()).toEqual(before)
  expect(f.db.prepare('SELECT * FROM projection_state').all()).toEqual(projection)
})

test('approval invalidates an open ignore-all confirmation and the remaining pending list can be ignored', async () => {
  const f = await setup()
  f.save('Tax A')
  f.save('Old')
  const run = await f.scan()
  const items = f.proposals()
  const tax = items.find(item => item.kind === 'taxonomy')!
  f.apply({ action: 'apply', expectedVersion: 1 }, tax.id)
  const path = 'runs/' + run.id + '/ignore-all'
  const body = { expectedRunVersion: run.version, expectedPendingCount: 2,
    expectedPendingDigest: hash(JSON.stringify(items.map(item => [item.id, item.version]).sort())) }
  expect(() => f.api(path, body)).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
  const remaining = f.proposals()[0]
  expect(f.api(path, { ...body, expectedPendingCount: 1, expectedPendingDigest: hash(JSON.stringify([[remaining.id, remaining.version]])) }))
    .toMatchObject({ ignoredCount: 1 })
  expect(f.db.prepare('SELECT status FROM maintenance_proposals WHERE id=?').get(tax.id)!.status).toBe('applied')
})

test('ignore-all detects mutations to the pending set and closes a fully stale run without memory or projection changes', async () => {
  const f = await setup()
  const edited = f.save('Tax A')
  const hidden = f.save('Old', 'private body', { locality: 'machine' })
  const run = await f.scan()
  const path = 'runs/' + run.id
  const items = f.proposals()
  const digest = () => hash(JSON.stringify(f.db.prepare("SELECT id,version FROM maintenance_proposals WHERE status='pending' ORDER BY id,version")
    .all().map(row => [row.id, row.version])))
  const body = { expectedRunVersion: run.version, expectedPendingCount: 2, expectedPendingDigest: digest() }
  f.transaction(f.db, () => f.updateMemoryInTx(f.db, { snap: f.snapshot() }, { id: edited.id, content: 'Revised externally' }))
  f.db.prepare("UPDATE memories SET machine_id='two' WHERE id=?").run(hidden.id)
  expect(f.proposals()).toEqual([])
  expect(f.api(path)).toMatchObject({ pendingCount: 2, stalePendingCount: 2, pendingDigest: body.expectedPendingDigest })
  expect(JSON.stringify(f.api(path))).not.toContain('private body')
  const memories = f.db.prepare('SELECT * FROM memories').all()
  const projections = f.db.prepare('SELECT * FROM projection_state').all()
  f.db.prepare('UPDATE maintenance_proposals SET version=version+1 WHERE id=?').run(items[0].id)
  expect(() => f.api(path + '/ignore-all', body)).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
  body.expectedPendingDigest = digest()
  f.db.prepare('UPDATE maintenance_proposals SET id=? WHERE id=?').run(uuid(), items[1].id)
  expect(() => f.api(path + '/ignore-all', body)).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
  expect(f.api(path + '/ignore-all', { ...body, expectedPendingDigest: digest() })).toMatchObject({ ignoredCount: 2 })
  expect(f.api(path)).toMatchObject({ status: 'succeeded', stalePendingCount: 0, pendingCount: 0 })
  expect(f.db.prepare('SELECT * FROM memories').all()).toEqual(memories)
  expect(f.db.prepare('SELECT * FROM projection_state').all()).toEqual(projections)
})

test('batch approval rejects a cross-run selection even when all entries are individually safe', async () => {
  const f = await setup()
  f.save('Tax A')
  await f.scan()
  f.save('Tax B')
  writeFileSync(f.log + '.operations', JSON.stringify([{ action: 'update', targets: ['M002'], fields: { category: 'operations' }, reason: '调整' }]))
  f.db.prepare("UPDATE memories SET updated_at='2000-' || title").run()
  await f.scan()
  const items = f.proposals()
  expect(items).toHaveLength(2)
  expect(items.every(item => item.safeBatchEligible)).toBe(true)
  expect(() => f.apply({ proposals: items.map(request) })).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
  expect(f.db.prepare("SELECT count(*) AS count FROM memories WHERE category='operations'").get()!.count).toBe(0)
  for (const item of items) expect(f.apply({ proposals: [request(item)] }).committed).toBe(true)
})

test('episodic topics are rejected during scanning and review without blocking valid metadata changes', async () => {
  const f = await setup()
  for (const title of ['A', 'B', 'C']) f.save(title)
  f.db.prepare("UPDATE memories SET tier='episodic',updated_at='2000-' || title").run()
  writeFileSync(f.log + '.operations', JSON.stringify([
    { action: 'update', targets: ['M001'], fields: { topic: 'illegal' }, reason: '专题' },
    { action: 'merge', targets: ['M001','M002'], keep: 'M001', fields: { content: '合并', topic: 'illegal' }, reason: '合并' },
    { action: 'update', targets: ['M002'], fields: { category: 'operations', topic: null }, reason: '分类' },
    { action: 'update', targets: ['M003'], fields: { tags: ['valid'] }, reason: '标签' },
  ]))
  const run = await f.scan()
  expect(JSON.parse(String(run.coverage_json))).toMatchObject({ skippedTopics: 2, proposals: 2 })
  expect(f.prompts()[0].prompt).toContain('episodic 记忆的 topic 必须为 null')
  const [first, second] = f.proposals()
  expect(() => f.apply({ action: 'apply', fields: { topic: 'illegal' }, expectedVersion: 1 }, first.id)).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
  f.db.prepare("UPDATE maintenance_proposals SET payload_json=json_set(payload_json,'$.fields.topic','illegal') WHERE id=?").run(first.id)
  expect(f.proposals()).toHaveLength(1)
  expect(() => f.apply({ proposals: [request(first)] })).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
  expect(f.apply({ proposals: [request(second)] }).committed).toBe(true)
  expect(f.db.prepare('SELECT count(*) AS count FROM memories WHERE topic IS NOT NULL').get()!.count).toBe(0)
})
