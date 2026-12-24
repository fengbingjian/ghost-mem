import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { coreCategory, categoryIds, diagnoseTopic, normalizeTopic } from '../src/taxonomy.js'

const cli = resolve('dist/cli.js')
let root: string
function run(...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, HOME: root, GHOSTMEM_HOME: join(root, 'state') },
  })
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout)
}

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ghostmem-operations-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

test('core categories accept exactly seven IDs and reject aliases, whitespace and unknown values', () => {
  expect(categoryIds).toEqual(['overview', 'architecture', 'conventions', 'operations', 'contracts', 'pitfalls', 'preferences'])
  for (const id of categoryIds) expect(coreCategory(id)).toBe(id)
  for (const raw of ['ops', 'playbook', 'general', 'note', 'local', 'adr', 'ADR', 'rules', ' operations', 'operations ', 'unknown', null])
    expect(() => coreCategory(raw)).toThrow('Invalid core category')
})

test('topic diagnostics match whole labels and leave the stored topic intact', () => {
  const cases = { architecture: ['decisions', 'adr', '架构决策'], overview: ['project-map', 'overview', '项目地图'],
    conventions: ['rules', 'conventions', '开发规范'], operations: ['playbooks', 'runbooks', 'SOP', 'toolchain', 'scripts', 'commands', '操作手册', '工具链'],
    pitfalls: ['pitfalls', 'gotchas'], preferences: ['preferences', '工作偏好'] }
  for (const [suggestedCategory, labels] of Object.entries(cases)) {
    for (const label of labels) {
      expect(diagnoseTopic(` ${label} `)).toMatchObject({ suggestedCategory, message: expect.any(String) })
      expect(normalizeTopic(label)).toBe(label)
    }
  }
  for (const label of ['notes', 'general', 'misc', '杂项']) expect(diagnoseTopic(label)).toMatchObject({ suggestedCategory: null })
  for (const label of [null, '', 'payment', 'auth', 'servers', 'user-backup', 'quickflows', 'payment-rules', 'Team Playbook', '工具链迁移'])
    expect(diagnoseTopic(label)).toBeNull()
})

test('warnings allow saves and revisions, and clearing a topic removes its search terms and file', () => {
  run('link', '.', '--mode', 'projection-only')
  run('config', 'set', 'projection.inline_doc_max_entries', '0')
  const saved = run('add', '--title', 'Deployment', '--content', 'Use the release task.', '--topic', 'decisions')
  expect(saved).toMatchObject({ status: 'active', topic: 'decisions', topic_warning: { suggestedCategory: 'architecture' } })
  const changed = run('update', saved.id, '--category', 'operations', '--topic', 'playbooks')
  expect(changed).toMatchObject({ status: 'active', topic: 'playbooks', topic_warning: { suggestedCategory: 'operations' } })
  const path = join(root, '.memory/project/topics/playbooks.md')
  expect(existsSync(path)).toBe(true)
  const cleared = run('update', changed.id, '--topic', '')
  expect(cleared.topic).toBeNull()
  expect(cleared).not.toHaveProperty('topic_warning')
  expect(existsSync(path)).toBe(false)
  expect(run('search', 'playbooks')).toEqual([])
  for (const term of ['operations', 'operation', 'runbook', 'playbook', 'SOP', '操作', '流程', '工具链', '环境', '脚本', '命令', '运维'])
    expect(run('search', term, '--category', 'operations')).toMatchObject([{ id: cleared.id }])
}, 30000)
