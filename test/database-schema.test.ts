import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'
import { automationSettings, importDirectory } from '../src/config.js'

const cli = resolve('dist/cli.js')
const requiredTables = ['automation_runs', 'import_sessions', 'import_proposals', 'maintenance_proposals', 'automation_schedule', 'maintenance_cursors']
const projectId = '01989a00-0000-7000-8000-000000000001'

function workspace(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const state = join(root, 'state')
  const env = { ...process.env, HOME: root, GHOSTMEM_HOME: state, NODE_ENV: 'test' }
  const run = (args: string[], cwd = root) => spawnSync(process.execPath, [cli, ...args], {
    cwd, env, encoding: 'utf8', timeout: 20_000,
  })
  const ok = (args: string[], cwd = root) => {
    const result = run(args, cwd)
    expect(result.status, result.stderr).toBe(0)
    return result.stdout
  }
  const json = (...args: string[]) => JSON.parse(ok(args))
  return { root, state, env, run, ok, json }
}

test('a fresh workspace initializes the current schema and rejects unsupported schema versions', () => {
  const f = workspace('ghostmem-schema-')
  const { root, state, run } = f
  try {
    expect(run(['doctor']).status).toBe(0)
    const db = new DatabaseSync(join(state, 'memory.db'))
    try {
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(1)
      expect(db.prepare('SELECT key FROM meta ORDER BY key').all()).toEqual([{ key: 'memory_revision' }, { key: 'renderer_version' }])
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='idx_jobs_poll'").get()).toBeUndefined()
      const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").all() as { name: string }[]).map((row) => row.name)
      for (const table of requiredTables) expect(tables).toContain(table)
      const insert = db.prepare(`INSERT INTO memories(id,scope_type,scope_id,tier,category,title,content,content_hash,fingerprint,search_text,created_at,updated_at)
        VALUES('fixture','project','fixture',?,'ops','Title','Body','hash','fingerprint','text','now','now')`)
      expect(() => insert.run('core')).toThrow('CHECK constraint failed')
      expect(insert.run('episodic').changes).toBe(1)
      expect(() => db.exec("UPDATE memories SET memory_kind='session_summary'")).toThrow('CHECK constraint failed')
      expect(db.prepare("SELECT value FROM meta WHERE key='renderer_version'").get()?.value).toBe('1')
      expectAutomationConstraints(db)
      for (const version of [4, 5, 0]) {
        db.exec('PRAGMA user_version=' + version)
        expect(run(['doctor']).stderr).toContain('unsupported memory schema')
        expect(run(['inject']).stdout).toBe('')
        expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(version)
      }
      db.exec('PRAGMA user_version=1')
      for (const value of ['0', '17', '01', 'invalid']) {
        db.prepare("UPDATE meta SET value=? WHERE key='renderer_version'").run(value)
        expect(run(['doctor']).stderr).toContain('Unsupported renderer version')
        expect(run(['inject']).stdout).toBe('')
      }
      db.exec("DELETE FROM meta WHERE key='renderer_version'")
      expect(run(['doctor']).stderr).toContain('Unsupported renderer version')
      expect(run(['inject']).stdout).toBe('')
    } finally { db.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

function expectAutomationConstraints(db: DatabaseSync) {
  const machine = 'fixture-machine'
  db.prepare('INSERT INTO machine_identities(id,label,created_at,last_seen_at) VALUES(?,?,?,?)').run(machine, 'fixture', 'now', 'now')
  const insertRun = db.prepare(`INSERT INTO automation_runs(id,kind,trigger,status,machine_id,provider,model,timeout_seconds,config_hash,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`)
  expect(() => insertRun.run('run-bad-kind', 'other', 'manual', 'queued', machine, 'pi', '', 600, 'hash', 'now')).toThrow('CHECK constraint failed')
  expect(() => insertRun.run('run-bad-provider', 'import', 'manual', 'queued', machine, 'other', '', 600, 'hash', 'now')).toThrow('CHECK constraint failed')
  expect(() => insertRun.run('run-bad-timeout', 'import', 'manual', 'queued', machine, 'pi', '', 29, 'hash', 'now')).toThrow('CHECK constraint failed')
  expect(() => insertRun.run('run-bad-model', 'import', 'manual', 'queued', machine, 'pi', '-bad', 600, 'hash', 'now')).toThrow('CHECK constraint failed')
  expect(() => insertRun.run('run-bad-char', 'import', 'manual', 'queued', machine, 'pi', 'bad!model', 600, 'hash', 'now')).toThrow('CHECK constraint failed')
  expect(() => insertRun.run('run-bad-fk', 'import', 'manual', 'queued', 'missing-machine', 'pi', '', 600, 'hash', 'now')).toThrow('FOREIGN KEY constraint failed')
  expect(insertRun.run('run-1', 'import', 'manual', 'queued', machine, 'pi', 'gpt-5:test@v1', 600, 'hash', 'now').changes).toBe(1)

  const insertSession = db.prepare(`INSERT INTO import_sessions(id,run_id,machine_id,target_scope_type,target_scope_id,target_locality,source_kind,source_root,staging_id,status,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
  expect(() => insertSession.run('session-bad-fk', 'no-run', machine, 'project', 'fixture', 'portable', 'directory', '/fixture', null, 'draft', 'now')).toThrow('FOREIGN KEY constraint failed')
  expect(() => insertSession.run('session-bad-check', 'run-1', machine, 'project', 'fixture', 'machine', 'staging', '/fixture', null, 'draft', 'now')).toThrow('CHECK constraint failed')
  expect(insertSession.run('session-1', 'run-1', machine, 'project', 'fixture', 'portable', 'directory', '/fixture', null, 'draft', 'now').changes).toBe(1)
  expect(() => insertSession.run('session-duplicate', 'run-1', machine, 'project', 'fixture', 'portable', 'directory', '/fixture', null, 'draft', 'now')).toThrow('UNIQUE constraint failed')

  const insertImport = db.prepare(`INSERT INTO import_proposals(id,session_id,run_id,batch_key,ordinal,target_scope_type,target_scope_id,locality,category,topic,title,content,confidence,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  const proposal = ['batch', 0, 'project', 'fixture', 'portable', 'architecture', null, 'Title', 'Body', 0.9] as const
  expect(() => insertImport.run('proposal-bad-category', 'session-1', 'run-1', 'batch', 1, 'project', 'fixture', 'portable', 'ops', null, 'Title', 'Body', 0.9, 'now', 'now')).toThrow('CHECK constraint failed')
  expect(() => insertImport.run('proposal-bad-confidence', 'session-1', 'run-1', 'batch', 1, 'project', 'fixture', 'portable', 'architecture', null, 'Title', 'Body', 1.1, 'now', 'now')).toThrow('CHECK constraint failed')
  expect(insertImport.run('proposal-1', 'session-1', 'run-1', ...proposal, 'now', 'now').changes).toBe(1)
  expect(() => insertImport.run('proposal-duplicate', 'session-1', 'run-1', ...proposal, 'now', 'now')).toThrow('UNIQUE constraint failed')

  const insertMaintenance = db.prepare(`INSERT INTO maintenance_proposals(id,run_id,kind,dedupe_key,target_ids_json,expected_versions_json,action,payload_json,rationale,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
  expect(() => insertMaintenance.run('maint-bad-json', 'run-1', 'taxonomy', 'bad-json', 'not-json', '[1]', 'reclassify', '{}', 'why', 'now', 'now')).toThrow('CHECK constraint failed')
  expect(() => insertMaintenance.run('maint-bad-kind', 'run-1', 'other', 'bad-kind', '["m1"]', '[1]', 'reclassify', '{}', 'why', 'now', 'now')).toThrow('CHECK constraint failed')
  expect(insertMaintenance.run('maint-1', 'run-1', 'taxonomy', 'key-1', '["m1"]', '[1]', 'reclassify', '{}', 'why', 'now', 'now').changes).toBe(1)
  expect(() => insertMaintenance.run('maint-duplicate', 'run-1', 'taxonomy', 'key-1', '["m1"]', '[1]', 'reclassify', '{}', 'why', 'now', 'now')).toThrow('UNIQUE constraint failed')

  const insertSchedule = db.prepare('INSERT INTO automation_schedule(id,config_hash) VALUES(?,?)')
  expect(() => insertSchedule.run(2, 'hash')).toThrow('CHECK constraint failed')
  expect(insertSchedule.run(1, 'hash').changes).toBe(1)
  const insertCursor = db.prepare('INSERT INTO maintenance_cursors(scope_type,scope_id,after_updated_at,after_id,swept_at) VALUES(?,?,?,?,?)')
  expect(insertCursor.run('project', 'fixture', 'now', 'memory-1', 'now').changes).toBe(1)
  expect(() => insertCursor.run('project', 'fixture', 'now', 'memory-2', 'now')).toThrow('UNIQUE constraint failed')
  expect(() => insertCursor.run('other', 'fixture', 'now', 'memory-2', 'now')).toThrow('CHECK constraint failed')
}

test.each(requiredTables)('a version 1 database missing %s is rejected by CLI and silently skipped by inject', (missing) => {
  const f = workspace('ghostmem-schema-missing-')
  try {
    expect(f.run(['doctor']).status).toBe(0)
    const db = new DatabaseSync(join(f.state, 'memory.db'))
    try {
      expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(1)
      db.exec('DROP TABLE ' + missing)
    } finally { db.close() }
    expect(f.run(['doctor']).stderr).toContain('unsupported memory schema')
    expect(f.run(['inject']).stdout).toBe('')
    expect(f.run(['config', 'validate']).stderr).toContain('unsupported memory schema')
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('background_agent, imports and maintenance configuration support validated reads, writes and atomic scope selection', () => {
  const f = workspace('ghostmem-settings-')
  const repo = join(f.root, 'repo')
  try {
    mkdirSync(repo)
    expect(f.json('config', 'get', 'background_agent')).toEqual({ provider: 'auto', model: '', timeout_seconds: 600 })
    expect(f.json('config', 'get', 'background_agent.provider')).toBe('auto')
    expect(f.json('config', 'get', 'background_agent.model')).toBe('')
    expect(f.json('config', 'get', 'background_agent.timeout_seconds')).toBe(600)
    expect(f.json('config', 'get', 'imports')).toEqual({ default_directory: '' })
    expect(f.json('config', 'get', 'imports.default_directory')).toBe('')
    expect(f.json('config', 'get', 'maintenance')).toEqual({
      enabled: false, interval_hours: 168, scope_mode: 'all', project_ids: [], group_ids: [],
    })

    for (const provider of ['pi', 'claude', 'codex', 'opencode', 'gemini', 'auto']) {
      f.ok(['config', 'set', 'background_agent.provider', provider])
      expect(f.json('config', 'get', 'background_agent.provider')).toBe(provider)
    }
    expect(f.run(['config', 'set', 'background_agent.provider', 'unknown']).status).not.toBe(0)
    const model = 'gpt-5.1_high@lab:tag#1'
    f.ok(['config', 'set', 'background_agent.model', model])
    expect(f.json('config', 'get', 'background_agent.model')).toBe(model)
    f.ok(['config', 'set', 'background_agent.model', ''])
    for (const invalid of ['-bad', 'has space', 'bad$model', 'a'.repeat(201)]) {
      expect(f.run(['config', 'set', 'background_agent.model', '--', invalid]).status, invalid).not.toBe(0)
    }
    for (const timeout of [30, 3600]) {
      f.ok(['config', 'set', 'background_agent.timeout_seconds', String(timeout)])
      expect(f.json('config', 'get', 'background_agent.timeout_seconds')).toBe(timeout)
    }
    for (const timeout of ['29', '3601', '30.5', 'true']) {
      expect(f.run(['config', 'set', 'background_agent.timeout_seconds', timeout]).status, timeout).not.toBe(0)
    }

    const directory = join(f.root, 'documents')
    const alias = join(f.root, 'documents-alias')
    mkdirSync(directory)
    symlinkSync(directory, alias)
    f.ok(['config', 'set', 'imports.default_directory', alias])
    expect(f.json('config', 'get', 'imports.default_directory')).toBe(realpathSync(directory))
    const file = join(f.root, 'not-directory.txt')
    writeFileSync(file, 'fixture')
    for (const invalid of [join(f.root, 'missing'), file, '/', f.state, 'new\nline']) {
      expect(f.run(['config', 'set', 'imports.default_directory', invalid]).status, invalid).not.toBe(0)
    }
    expect(f.json('config', 'get', 'imports.default_directory')).toBe(realpathSync(directory))
    for (const invalid of ['relative/path', '/', 'a\0b', 'line\nbreak', 'tab\there'])
      expect(automationSettings.imports.shape.default_directory.safeParse(invalid).success, JSON.stringify(invalid)).toBe(false)
    expect(automationSettings.imports.shape.default_directory.safeParse('').success).toBe(true)
    expect(() => importDirectory('/')).toThrow('Invalid imports.default_directory')
    expect(() => importDirectory(file)).toThrow()
    f.ok(['config', 'set', 'imports.default_directory', '""'])
    expect(f.json('config', 'get', 'imports.default_directory')).toBe('')

    f.ok(['config', 'set', 'maintenance.enabled', 'true'])
    f.ok(['config', 'set', 'maintenance.interval_hours', '1'])
    f.ok(['config', 'set', 'maintenance.interval_hours', '720'])
    expect(f.json('config', 'get', 'maintenance.enabled')).toBe(true)
    for (const interval of ['0', '721', '1.5', 'false'])
      expect(f.run(['config', 'set', 'maintenance.interval_hours', interval]).status, interval).not.toBe(0)
    const project = f.json('link', '.', '--mode', 'projection-only')
    expect(project.id).toMatch(/^[0-9a-f-]{36}$/)
    const group = f.json('group', 'create', 'Shared', '--slug', 'shared')
    expect(f.json('config', 'get', 'maintenance.scope_mode')).toBe('all')
    expect(f.run(['config', 'set', 'maintenance.scope_mode', 'selected']).status).not.toBe(0)
    expect(f.run(['config', 'set', 'maintenance.project_ids', JSON.stringify([project.id])]).status).not.toBe(0)
    expect(f.run(['config', 'set', 'maintenance', JSON.stringify({
      enabled: true, interval_hours: 12, scope_mode: 'selected', project_ids: [project.id], group_ids: [],
    })]).status).toBe(0)
    expect(f.json('config', 'get', 'maintenance')).toEqual({
      enabled: true, interval_hours: 12, scope_mode: 'selected', project_ids: [project.id], group_ids: [],
    })
    expect(f.json('config', 'get', 'maintenance.project_ids')).toEqual([project.id])
    const all = { enabled: false, interval_hours: 168, scope_mode: 'all', project_ids: [], group_ids: [] }
    expect(f.run(['config', 'set', 'maintenance', JSON.stringify({ ...all, project_ids: [project.id] })]).status).not.toBe(0)
    expect(f.run(['config', 'set', 'maintenance', JSON.stringify({ ...all, scope_mode: 'selected' })]).status).not.toBe(0)
    expect(f.run(['config', 'set', 'maintenance', JSON.stringify({ ...all, scope_mode: 'selected', project_ids: [project.id, project.id], group_ids: [] })]).status).not.toBe(0)
    expect(f.run(['config', 'set', 'maintenance', JSON.stringify({ ...all, scope_mode: 'selected', project_ids: [], group_ids: [group.id, project.id] })]).status).not.toBe(0)
    expect(f.run(['config', 'set', 'maintenance', JSON.stringify({ ...all, scope_mode: 'selected', project_ids: [projectId], group_ids: [] })]).status).not.toBe(0)
    expect(f.run(['config', 'set', 'maintenance', JSON.stringify({ ...all, scope_mode: 'selected', project_ids: [group.id], group_ids: [] })]).status).not.toBe(0)
    expect(f.run(['config', 'set', 'maintenance', JSON.stringify({ ...all, scope_mode: 'selected', project_ids: [], group_ids: [project.id] })]).status).not.toBe(0)
    expect(f.run(['config', 'set', 'maintenance', JSON.stringify({ ...all, scope_mode: 'all', project_ids: [], group_ids: [] })]).status).toBe(0)
    expect(f.run(['config', 'set', 'maintenance', JSON.stringify({
      ...all, enabled: true, scope_mode: 'selected', project_ids: [project.id], group_ids: [group.id],
    })]).status).toBe(0)
    expect(f.json('config', 'get', 'maintenance.group_ids')).toEqual([group.id])
    expect(f.run(['config', 'set', 'maintenance.scope_mode', 'all']).status).not.toBe(0)
    expect(f.json('config', 'get', 'maintenance.scope_mode')).toBe('selected')
    expect(f.run(['config', 'get', 'maintenance.unknown']).status).not.toBe(0)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})
