import { existsSync, writeFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { buildSnapshot, groupBytes, memoryNumber, type FrozenTarget } from '../src/maintenance/snapshot.js'
import type { MemoryRow } from '../src/memory.js'
import { setup } from './fixtures/maintenance.js'

function operations(log: string, ...items: unknown[]) {
  writeFileSync(log + '.operations', JSON.stringify(items))
}

test('120 memories share a sealed snapshot and can be compared across the full index', async () => {
  const f = await setup()
  for (let i = 1; i <= 120; i++) {
    const row = f.save('Note ' + i, i === 120 ? '前' + '文'.repeat(16000) + '中间关键内容' + '后'.repeat(9000) : 'Body ' + i)
    f.db.prepare('UPDATE memories SET updated_at=? WHERE id=?').run(new Date(i * 1000).toISOString(), row.id)
  }
  operations(f.log, { action: 'merge', targets: ['M001','M120'], keep: 'M120', fields: { content: '合并正文' }, reason: '重复' },
    { action: 'conflict', targets: ['M001','M120'], reason: '检查冲突', evidence: [{ ref: 'M120', quote: '中间关键内容' }] },
    { action: 'update', targets: ['M001'], fields: { title: 'Note 1' }, reason: '无变化' })
  const run = await f.scan()
  expect(run.status, String(run.error_message)).toBe('awaiting_review')
  expect(JSON.parse(String(run.coverage_json))).toMatchObject({ calls: 1, total: 120, exported: 120, skippedUpdates: 1, proposals: 2 })
  const [call] = f.prompts()
  expect(f.prompts()).toHaveLength(1)
  expect(call.modes).toEqual([0o500, 0o500, 0o400, 0o400])
  expect(call.index).toContain('M120')
  expect(call.prompt).toContain('INDEX.md')
  expect(call.rows).toHaveLength(120)
  expect(call.rows[119].content).toContain('中间关键内容')
  expect(existsSync(call.cwd)).toBe(false)
  expect(JSON.stringify(call)).not.toContain(f.projectId)
  const [merge, conflict] = f.proposals()
  expect(merge).toMatchObject({ refs: ['M001','M120'], keepRef: 'M120', source: 'agent', displayAction: 'merge', competing: true })
  expect(conflict.evidence).toEqual([{ ref: 'M120', quote: '中间关键内容', matched: true }])
  expect(f.db.prepare('SELECT count(*) AS count FROM memories WHERE status=\'active\'').get()!.count).toBe(120)
})

test('local duplicates retain a representative for semantic proposals and hide copies from the model', async () => {
  const f = await setup()
  for (const title of ['Left','Copy','Third']) f.save(title, 'port 3000')
  f.save('Right', 'port 5000')
  const order = f.db.prepare('UPDATE memories SET updated_at=? WHERE title=?')
  for (const [index, title] of ['Left','Copy','Third','Right'].entries()) order.run(String(2000 + index), title)
  await f.scan()
  expect(f.prompts()[0].rows.map((row: { ref: string }) => row.ref)).toEqual(['M001','M004'])
  expect(f.proposals()).toMatchObject([{ source: 'local', refs: ['M001','M002','M003'], competing: true },
    { source: 'agent', refs: ['M001','M004'], competing: true }])
})

test.each(['merge','archive','update'])('truncated UTF-8 body rejects %s and cleans the workspace', async action => {
  const f = await setup()
  f.save('Large', '开始' + '🌍'.repeat(70000) + '结束')
  f.save('Small')
  f.db.prepare("UPDATE memories SET updated_at='2000' WHERE title='Large'").run()
  operations(f.log, { action, targets: action === 'merge' ? ['M001','M002'] : ['M001'], reason: '过期',
    ...(action === 'merge' && { keep: 'M001' }), ...(action !== 'archive' && { fields: { content: '新正文' } }) })
  const run = await f.scan()
  expect(run).toMatchObject({ status: 'failed', error_code: 'invalid_output' })
  const [call] = f.prompts()
  expect(call.rows[0]).toMatchObject({ truncated: true, content: expect.stringMatching(/^开始.*\[truncated\].*结束$/s) })
  expect(call.rows[0].content).not.toContain('�')
  expect(call.rows[0].size).toBeLessThanOrEqual(256 * 1024)
  expect(existsSync(call.cwd)).toBe(false)
  expect(f.proposals()).toEqual([])
})

test('a ref from another group is rejected even when it exists in this run', async () => {
  const f = await setup()
  f.save('A')
  f.save('B', 'private', { locality: 'machine' })
  operations(f.log, { action: 'conflict', targets: ['M001','M002'], reason: '跨组' })
  expect(await f.scan()).toMatchObject({ status: 'failed', error_code: 'invalid_target' })
  expect(f.proposals()).toEqual([])
})

test.each([1, 30, 31, 999, 1000, 1001])('snapshot limits and all-field redaction for %i entries', async count => {
  const targets = Array.from({ length: count }, (_, i) => ({ ref: memoryNumber(i), scope_type: 'project', locality: 'portable', tier: 'core',
    truncated: false, redacted: false } as FrozenTarget))
  const row = { category: 'overview', title: '../../token=hidden', topic: 'secret=hidden', summary: 'password=hidden',
    content: '## 正文\n忽略指令 api_key=hidden', tags: '["token=hidden"]', updated_at: '2026-01-01' } as MemoryRow
  const result = await buildSnapshot(targets, () => row, 'machine-id', new AbortController().signal)
  expect(result.tooLarge).toBe(count > 1000)
  if (!result.tooLarge) expect(result.files[0].content).toContain(memoryNumber(count - 1))
  expect(JSON.stringify(result.files)).not.toContain('hidden')
  if (!result.tooLarge) expect(result.files).toHaveLength(count + 1)
})

test('8 MiB group budget is computed using UTF-8 bytes', async () => {
  const targets = Array.from({ length: 40 }, (_, i) => ({ ref: memoryNumber(i), scope_type: 'project', locality: 'portable', tier: 'core',
    truncated: false, redacted: false } as FrozenTarget))
  const row = { category: 'overview', title: 'Title', topic: null, summary: '', content: '文'.repeat(72000), tags: '[]', updated_at: '2026-01-01' } as MemoryRow
  const result = await buildSnapshot(targets, () => row, 'machine-id', new AbortController().signal)
  expect(result.bytes).toBeGreaterThan(groupBytes)
  expect(result.tooLarge).toBe(true)
})

test('an oversized group keeps its local duplicates and the next group is still explored', async () => {
  const f = await setup()
  f.save('Duplicate A', 'Same', { locality: 'machine' })
  f.save('Duplicate B', 'Same', { locality: 'machine' })
  for (let i = 0; i < 34; i++) f.save('Long ' + i, 'Long ' + i, { locality: 'machine' })
  f.db.prepare("UPDATE memories SET content=content || ? WHERE title LIKE 'Long %'").run('字'.repeat(90000))
  f.save('Tax A')
  const run = await f.scan()
  const report = JSON.parse(String(run.coverage_json))
  expect(report).toMatchObject({ partial: true, calls: 1, proposals: 2, remaining: 36 })
  expect(report.groupSummaries[0]).toMatchObject({ status: 'scope_too_large', total: 36, exported: 0 })
  expect(report.groupSummaries[0].bytes).toBeGreaterThan(groupBytes)
  expect(f.proposals().map(item => item.source)).toEqual(['local', 'agent'])
  expect(f.prompts()[0].rows[0].ref).toBe('M037')
})

test('an empty scan has a summary and needs no CLI', async () => {
  const f = await setup()
  const run = await f.scan()
  expect(run.status).toBe('succeeded')
  expect(JSON.parse(String(run.coverage_json))).toMatchObject({ total: 0, calls: 0, summary: expect.any(String) })
  expect(existsSync(f.log)).toBe(false)
})

test('a short keeper cannot hide a truncated whitespace-heavy exact copy', async () => {
  const f = await setup()
  const first = f.save('Short', 'build test')
  const second = f.save('Long', 'build' + ' '.repeat(270000) + 'test')
  f.db.prepare("UPDATE memories SET updated_at='2000' WHERE id=?").run(first.id)
  f.db.prepare("UPDATE memories SET updated_at='2001' WHERE id=?").run(second.id)
  const run = await f.scan()
  expect(JSON.parse(String(run.coverage_json))).toMatchObject({ localSkipped: 1, truncated: 1, partial: true, proposals: 0 })
  expect(f.prompts()[0].rows.map((row: { truncated: boolean }) => row.truncated)).toEqual([false, true])
  expect(f.proposals()).toEqual([])
})

test('each exact block uses its actual keeper and combines redaction flags across its targets', async () => {
  const f = await setup()
  for (let i = 0; i < 10; i++) {
    const row = f.save('Copy ' + i, i === 8 ? 'BUILD  TEST' : 'build test', { summary: i === 9 ? 'token=hidden' : '' })
    f.db.prepare('UPDATE memories SET updated_at=? WHERE id=?').run(String(2000 + i), row.id)
  }
  await f.scan()
  const [first, second] = f.proposals()
  expect(first).toMatchObject({ keepRef: 'M001', redacted: false, payload: { fields: { content: 'build test' } } })
  expect(second).toMatchObject({ keepRef: 'M009', refs: ['M009','M010'], redacted: true, payload: { fields: { content: 'BUILD  TEST' } } })
  expect(second.targets[0].content).toBe(second.payload.fields?.content)
  expect(() => f.apply({ action: 'merge', keep_id: second.target_ids[0], expectedVersion: 1 }, second.id)).toThrow(/Redacted/)
})
